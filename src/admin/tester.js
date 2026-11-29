const sourceRuntime = require('../provider/lx/source-runtime')
const runtimeHealth = require('../provider/lx/runtime-health')
const platformHealth = require('../provider/lx/platform-health')
const cellHealth = require('../provider/lx/cell-health')
const declarations = require('../provider/lx/declarations')
const { searchers, pickForKeyword, musicInfoFor, resolveQuality, toStandardQuality } = require('../provider/lx/index')
const request = require('../request')
const sources = require('./sources')

const PLATFORM_NAMES = {
	kg: '酷狗音乐',
	kw: '酷我音乐',
	tx: 'QQ音乐',
	mg: '咪咕音乐',
	wy: '网易云音乐',
}

const PLATFORMS = ['kg', 'kw', 'tx', 'mg', 'wy']
const DEFAULT_KEYWORD = '晴天'
const DEFAULT_WY_KEYWORD = '十年'

// Netease has no copyright for Jay Chou's "晴天", so it uses a separate
// default sample. The other platforms keep "晴天".
const keywordFor = (code, options = {}) =>
	code === 'wy' ? (options.keywordWy || DEFAULT_WY_KEYWORD) : (options.keyword || DEFAULT_KEYWORD)

// Official LX custom-source qualities. Sources may declare extra aliases for
// their own compatibility; "全部音质" still expands from the source declaration,
// while the explicit dropdown stays on the documented set.
const QUALITIES = ['128k', '320k', 'flac', 'flac24bit']

// 每个音质的合理码率区间（kbps）。判定只防“明显偏低”（疑似试听、
// 截断或降码率）；实测码率高于区间不再判失败，避免把更高质量误判为
// 音质不符。'24bit' 会经 toStandardQuality 映射到 flac24bit。
const BITRATE_RANGE = {
	'32k': [24, 64],
	'64k': [48, 96],
	'128k': [96, 192],
	'192k': [150, 300],
	'256k': [200, 400],
	'320k': [250, 480],
	flac: [400, 5000],
	flac24bit: [700, 4500],
	hires: [1000, 9000],
	atmos: [250, 1600],
	atmos_plus: [250, 1200],
	master: [1200, 12000],
}
const RANGE_SLACK = 0.1
// toStandardQuality maps client alias 'master' → 'jymaster', but BITRATE_RANGE
// keyed by internal display names. Check both so 'master' keeps its range.
const rangeOf = quality => {
	const name = String(quality || '')
	return BITRATE_RANGE[name] || BITRATE_RANGE[toStandardQuality(name)] || null
}
const rangeLabel = quality => {
	const range = rangeOf(quality)
	return range ? `${range[0]}–${range[1]} kbps` : null
}
const LOSSLESS = new Set(['flac', 'flac24bit', '24bit', 'hires', 'atmos', 'atmos_plus', 'master'])
const LOSSLESS_FORMATS = new Set(['FLAC', 'WAV', 'ALAC', 'APE', 'WAVPACK'])
const LOSSY_FORMATS = new Set(['MP3', 'AAC/M4A', 'OGG/OPUS'])

const kbpsOf = (result, duration) =>
	duration > 0 && result && result.size
		? Math.round(result.size * 8 / duration / 1000)
		: 0

const formatOf = result => {
	// Real container sniffed from the first bytes always wins; headers lie.
	if (result && result.container) return result.container
	const type = String((result && result.type) || '').toLowerCase()
	const url = String((result && result.url) || '')
	if (/mpeg|mp3/.test(type) || /\.mp3(?:[?#]|$)/i.test(url)) return 'MP3'
	if (/flac/.test(type) || /\.flac(?:[?#]|$)/i.test(url)) return 'FLAC'
	if (/wav|wave/.test(type) || /\.wav(?:[?#]|$)/i.test(url)) return 'WAV'
	if (/mp4|m4a|aac/.test(type) || /\.(?:m4a|mp4|aac)(?:[?#]|$)/i.test(url)) return 'AAC/M4A'
	if (/ogg|opus/.test(type) || /\.(?:ogg|opus)(?:[?#]|$)/i.test(url)) return 'OGG/OPUS'
	return type ? type.split(';')[0] : '未知'
}

const DEFAULT_CONCURRENCY = 6

const mapLimit = async (items, limit, worker) => {
	const results = new Array(items.length)
	let cursor = 0
	const size = Math.max(1, Math.min(Number(limit) || DEFAULT_CONCURRENCY, items.length || 1))
	const workers = Array.from({ length: size }, async () => {
		while (true) {
			const index = cursor++
			if (index >= items.length) return
			results[index] = await worker(items[index], index)
		}
	})
	// Reject fast on a broken worker without abandoning the others: detached
	// workers keep running to completion, so their rejections are observed and
	// cannot surface as unhandledRejection later on.
	let firstError = null
	try {
		await Promise.all(workers)
	}
	catch (error) {
		firstError = error || new Error('worker failed')
		await Promise.allSettled(workers)
	}
	if (firstError) throw firstError
	return results
}

const isAudioType = type => {
	const value = String(type || '').toLowerCase()
	if (!value) return true // some CDNs omit the header; don't reject blindly
	return /^(audio|video)\//.test(value) || /octet-stream/.test(value)
}

// One request attempt. HEAD is cheap and does not need a Range; some CDNs reject it,
// so probeUrl falls back to a ranged GET (the same strategy used by lx-music).
const probeOnce = (method, url, headers, timeoutMs) => {
	const started = Date.now()
	return new Promise(resolve => {
		let settled = false
		let pending = null
		const finish = result => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(Object.assign({ ms: Date.now() - started }, result))
		}
		const timer = setTimeout(() => {
			finish({ ok: false, status: 0, size: 0, type: '', error: '探测超时' })
			if (pending && typeof pending.cancel === 'function') pending.cancel(new Error('探测超时'))
		}, timeoutMs)
		pending = request(method, url, headers || {})
		pending.then(response => {
			const status = response.statusCode
			const responseHeaders = response.headers || {}
			let size = 0
			const range = String(responseHeaders['content-range'] || '')
			const match = range.match(/\/(\d+)$/)
			if (match) size = parseInt(match[1], 10) || 0
			if (!size) size = parseInt(responseHeaders['content-length'], 10) || 0
			const type = String(responseHeaders['content-type'] || '')
			const audio = isAudioType(type)
			// A 200 with an empty/zero-length body is not a playable track. Treat
			// it as a failed probe even when the Content-Type looks like audio.
			const ok = status >= 200 && status < 400 && audio && size > 0
			let error = null
			if (!ok) {
				if (status >= 300 && status < 400) error = `上游返回无效重定向（HTTP ${status}，无 Location）`
				else if (!size) error = '上游未返回有效文件大小（可能为空响应）'
				else if (!audio && type) error = `上游返回 ${type.split(';')[0]}（HTTP ${status}）`
				else error = `上游返回 HTTP ${status}`
			}
			finish({ ok, status, size, type, error, method })
			if (typeof response.destroy === 'function') response.destroy()
		})
		.catch(error => finish({ ok: false, status: 0, size: 0, type: '', error: (error && error.message) || '请求失败', method }))
	})
}

// Netease's CDN happily returns "audio/mpeg" for real FLAC files, and anti-bot
// wrappers return HTML behind an audio-looking 200. Sniff the first bytes so the
// format, and the bitrate derived from the size, are judged on facts.
const containerOf = buffer => {
	if (!buffer || buffer.length < 4) return null
	const ascii = buffer.slice(0, 12).toString('latin1')
	if (ascii.slice(0, 4) === 'fLaC') return 'FLAC'
	if (ascii.slice(0, 4) === 'RIFF' && ascii.slice(8, 12) === 'WAVE') return 'WAV'
	if (ascii.slice(0, 4) === 'OggS') return 'OGG/OPUS'
	if (ascii.slice(0, 3) === 'ID3') return 'MP3'
	if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'MP3'
	if (ascii.slice(4, 8) === 'ftyp') return 'AAC/M4A'
	if (ascii.trim().slice(0, 1) === '<') return 'HTML'
	return null
}

const sniffContainer = (url, timeoutMs = 5000) => new Promise(resolve => {
	const started = Date.now()
	let settled = false
	let timer = null
	let pending = null
	const finish = value => {
		if (settled) return
		settled = true
		clearTimeout(timer)
		resolve(Object.assign({ container: null, status: 0, error: null }, value, { ms: Date.now() - started }))
	}
	timer = setTimeout(() => {
		finish({ error: '嗅探超时' })
		if (pending && typeof pending.cancel === 'function') pending.cancel(new Error('探测超时'))
	}, timeoutMs)
	pending = request('GET', url, { range: 'bytes=0-2047' })
	pending.then(response => {
		const status = response.statusCode
		const chunks = []
		let length = 0
		let done = false
		const settle = () => {
			if (done) return
			done = true
			finish({ status, container: containerOf(Buffer.concat(chunks, length)) })
		}
		response.on('data', chunk => {
			chunks.push(chunk)
			length += chunk.length
			if (length >= 16) {
				if (typeof response.destroy === 'function') response.destroy()
				settle()
			}
		})
		response.on('end', settle)
		response.on('aborted', () => finish({ status, error: '音频响应被中断' }))
		response.on('error', () => finish({ status, error: '读取响应失败' }))
	})
	.catch(error => finish({ error: (error && error.message) || '嗅探失败' }))
})

// Verify a playable URL end to end: HEAD for status/size, a tiny ranged GET to
// sniff the real container, and a ranged GET as the HEAD fallback.
const ENCRYPTED_MEDIA = /\.(mflac|mflac0|mgg|mgg0|mgg1|kgm|kgm0|kwm)(?:$|[?#])/i
const isEncryptedMediaUrl = url => {
	try { return ENCRYPTED_MEDIA.test(new URL(String(url)).pathname) }
	catch (error) { return ENCRYPTED_MEDIA.test(String(url || '')) }
}

const probeUrl = async (url, options = {}) => {
	const deadline = Number(options.deadline) || 0
	const timeoutFor = fallback => {
		const remaining = deadline - Date.now()
		return remaining > 0 ? Math.max(1, Math.min(Number(fallback) || 5000, remaining)) : 1
	}
	if (isEncryptedMediaUrl(url)) {
		return {
			ok: false, status: 0, size: 0, type: '', method: 'SKIP', container: null,
			url, error: '上游返回的是加密容器（mflac/mgg/kgm），客户端无法解码',
		}
	}
	const [sniff, head] = await Promise.all([
		sniffContainer(url, timeoutFor(options.sniffTimeout)),
		probeOnce('HEAD', url, {}, timeoutFor(options.headTimeout)),
	])
	let base = head
	if (!head.ok && deadline > Date.now()) {
		const get = await probeOnce('GET', url, { range: 'bytes=0-1023' }, timeoutFor(options.getTimeout))
		base = get.ok
			? Object.assign({}, get, { fallback: head.error || 'HEAD 不可用' })
			: Object.assign({}, get, { error: get.error || head.error || '无法访问' })
	}
	// The container sniff is the only proof that the bytes are actually audio.
	// HEAD metadata alone can be a CDN/anti-bot page with a fake Content-Type.
	const sniffedAudio = sniff.status >= 200 && sniff.status < 400
		&& sniff.container && sniff.container !== 'HTML'
	const result = Object.assign({}, base, {
		container: sniff.container || null,
		sniffStatus: sniff.status || 0,
		sniffError: sniff.error || null,
	})
	if (!sniffedAudio) {
		result.ok = false
		result.error = sniff.container === 'HTML'
			? '上游返回的是网页/反爬校验页，不是音频文件'
			: base.error || (sniff.error
				? `音频内容嗅探失败：${sniff.error}`
				: `无法识别音频容器（HTTP ${sniff.status || 0}），不能确认返回的是音频`)
	}
	return result
}

// Catch obviously wrong output, but distinguish "lower quality but playable"
// from a real failure. A 320 kbps MP3 served for a FLAC claim still sounds
// fine; it is a downgrade, not a broken source. Otherwise only the low side of
// the per-quality bitrate range is enforced; a higher measured bitrate is not
// a failure.
const validateQuality = (result, quality, duration) => {
	const standard = toStandardQuality(quality)
	const kbps = kbpsOf(result, duration)
	const format = formatOf(result)
	const range = BITRATE_RANGE[standard]

	// A lossless claim answered with a lossy codec never passes; it is just a
	// downgrade. AAC/M4A can be lossless (ALAC), but our container sniffer only
	// sees the MP4 family, so do not silently accept it as lossless.
	if (LOSSLESS.has(standard) && LOSSY_FORMATS.has(format)) {
		if (kbps >= 240) return { degraded: true, reason: `降级可用：声明 ${quality}，实际是约 ${kbps} kbps ${format}`, kbps, format }
		return {
			degraded: false,
			reason: kbps ? `音质不符：声明 ${quality}，实际只有约 ${kbps} kbps ${format}` : `音质不符：声明 ${quality}，实际返回 ${format}`,
			kbps,
			format,
		}
	}

	// A lossy request answered with a lossless container.
	if (!LOSSLESS.has(standard) && LOSSLESS_FORMATS.has(format)) {
		return { degraded: false, reason: `格式不符：请求 ${quality} MP3，实际返回 ${format}${kbps ? `（约 ${kbps} kbps）` : ''}`, kbps, format }
	}

	// Lossless file smaller than 2MB: most likely a 30s preview or a truncation.
	if (LOSSLESS.has(standard) && result.size && result.size < 2 * 1024 * 1024) {
		return { degraded: false, reason: `音质不符：无损文件小于 2MB${kbps ? `（约 ${kbps} kbps）` : ''}`, kbps, format }
	}

	// Only the low side is checked. A bitrate above the expected range is not
	// treated as a quality failure: it may be a better encode or an unreliable
	// Content-Length, but it is not a broken delivery.
	if (kbps && range) {
		const low = range[0] * (1 - RANGE_SLACK)
		const window = `${range[0]}–${range[1]} kbps`
		if (kbps < low) {
			return { degraded: false, reason: `音质不符：实测约 ${kbps} kbps，低于 ${quality} 的合理区间（${window}）`, kbps, format }
		}
	}
	return { degraded: false, reason: null, kbps, format }
}

const withTimeout = (promise, ms, message) => {
	let timer
	return Promise.race([
		promise,
		new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
	]).finally(() => clearTimeout(timer))
}

// Healthy calls are not artificially slowed down. Only an actual rate-limit
// response pushes the next call out, so fast sources finish quickly while
// throttled sources still back off instead of hammering their API.
const RATE_LIMIT_PATTERN = /请求过于频繁|请求频繁|操作频繁|rate limit|too many requests|429/i
const isRateLimited = message => RATE_LIMIT_PATTERN.test(String(message || ''))

const callSource = (context, runtime, platform, info, quality, timeoutMs, deadline = 0) => {
	const invoke = () => {
		const remaining = deadline - Date.now()
		if (deadline && remaining <= 0) return Promise.reject(new Error('测试总预算已用尽'))
		return withTimeout(
			Promise.resolve().then(() => runtime.getMusicUrl(platform, info, quality)),
			deadline ? Math.max(1, Math.min(timeoutMs, remaining)) : timeoutMs,
			`音源取链超时（${Math.round(timeoutMs / 1000)}s）`,
		)
	}
	if (!context || !context.queue) return invoke()
	const task = context.queue.then(async () => {
		const wait = Math.max(0, Number(context.nextCallAt || 0) - Date.now())
		if (wait) await new Promise(resolve => setTimeout(resolve, wait))
		context.lastCall = Date.now()
		return invoke()
	})
	context.queue = task.then(() => {}, () => {})
	return deadline ? withTimeout(task, Math.max(1, deadline - Date.now()), '测试总预算已用尽') : task
}

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000
const searchCache = new Map()
const searchMusicInfo = async (platform, keyword, deadline = 0) => {
	const searcher = searchers[platform]
	if (!searcher) return null
	const key = `${platform}\u0000${keyword}`
	const cached = searchCache.get(key)
	if (cached && cached.expiresAt > Date.now()) {
		searchCache.delete(key)
		searchCache.set(key, cached)
		return cached.value
	}
	const remaining = deadline ? deadline - Date.now() : 8000
	if (remaining <= 0) throw new Error('测试总预算已用尽')
	const list = await withTimeout(Promise.resolve().then(() => searcher(keyword)), Math.min(8000, remaining), '搜索超时（8s）')
	const value = pickForKeyword(list, keyword)
	if (value) {
		searchCache.set(key, { value, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS })
		while (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value)
	}
	return value
}

const resolveTargets = scope => {
	if (scope === 'active') {
		const entry = sources.activeEntry()
		if (!entry) throw new Error('没有可用音源，请先在“音源管理”中导入或激活')
		return [entry]
	}
	if (scope === 'all') {
		const list = sources.sortedEntries()
		if (!list.length) throw new Error('没有可用音源')
		return list
	}
	const entry = sources.resolveEntry(scope)
	if (!entry) throw new Error('音源不存在: ' + scope)
	return [entry]
}

const combo = async (context, runtime, platform, musicInfo, quality, duration, probeOptions = {}) => {
	const started = Date.now()
	const deadline = Number(probeOptions.deadline) || 0
	if (deadline && deadline <= started) throw new Error('测试总预算已用尽')
	const info = musicInfoFor(platform, musicInfo, quality)
	const sourceTimeout = Number(probeOptions.sourceTimeout) || 12000
	let url = null
	let sourceError = null
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			url = await callSource(context, runtime, platform, info, quality, sourceTimeout, deadline)
		}
		catch (error) {
			sourceError = error
			if (!isRateLimited(error && error.message) || attempt === 2) break
			if (context) context.nextCallAt = Date.now() + 1000
			if (deadline && Date.now() + 1000 >= deadline) break
			await new Promise(resolve => setTimeout(resolve, 1000))
		}
	}
	try {
		if (!url || typeof url !== 'string') {
			throw sourceError || new Error('音源未返回链接')
		}
		const probe = await probeUrl(url, probeOptions)
		const validation = probe.ok ? validateQuality(Object.assign({ url }, probe), quality, duration) : null
		const degraded = Boolean(validation && validation.degraded)
		return Object.assign({}, probe, {
			url,
			kbps: validation ? validation.kbps : kbpsOf(probe, duration),
			format: validation ? validation.format : formatOf(Object.assign({ url }, probe)),
			ok: probe.ok && !(validation && validation.reason),
			degraded,
			error: probe.error || (validation && validation.reason) || null,
			range: rangeLabel(quality),
		})
	}
	catch (error) {
		const message = error && (error.message || (error.errors && '上游音源内部请求失败') || '取链失败')
		return { ok: false, status: 0, size: 0, type: '', url: null, error: message, ms: Date.now() - started }
	}
}

const createContext = entry => ({
	entry,
	runtime: null,
	ready: null,
	error: null,
	errorEmitted: false,
	capabilitiesRecorded: false,
	lastCall: 0,
	queue: Promise.resolve(),
})

const rememberCapabilities = context => {
	if (!context || !context.runtime || context.capabilitiesRecorded) return null
	context.capabilitiesRecorded = true
	return sources.recordCapabilities(context.entry.name, declarations.snapshot(context.runtime))
}

const ensureReady = async (context, timeoutMs = 21000, deadline = 0) => {
	if (context.ready) return context.ready
	const budget = deadline ? Math.max(1, Math.min(timeoutMs, deadline - Date.now())) : timeoutMs
	context.ready = (async () => {
		context.runtime = sourceRuntime.getRuntime(context.entry.path)
		await withTimeout(
			sourceRuntime.waitReady(context.runtime, budget),
			budget,
			`音源初始化超时（${Math.round(budget / 1000)}s 内未就绪）`,
		)
		return context.runtime
	})().catch(error => {
		context.error = error
		sourceRuntime.forgetRuntime(context.entry.path)
		throw error
	})
	return context.ready
}

const qualitiesFor = (runtime, platform, requested) => {
	const declared = (runtime.sources && runtime.sources[platform] && runtime.sources[platform].qualitys) || []
	if (!runtime.sources || !runtime.sources[platform]) return { declared: [], qualities: [], supported: false }
	if (Array.isArray(runtime.sources[platform].actions)
		&& runtime.sources[platform].actions.length
		&& !runtime.sources[platform].actions.includes('musicUrl')) {
		return { declared, qualities: [], supported: false }
	}
	if (requested === 'all') return { declared, qualities: declared, supported: true }
	const mapped = resolveQuality(declared, requested)
	return { declared, qualities: mapped ? [mapped] : [], supported: true }
}

const coolingSkip = (sourceName, platform, quality) => {
	const source = runtimeHealth.snapshotOne(sourceName)
	if (source.circuit === 'open') {
		return { skipped: true, skipReason: 'circuit', error: `音源熔断冷却中（约 ${Math.ceil(source.remainingMs / 1000)}s），已跳过`, remainingMs: source.remainingMs }
	}
	if (source.circuit === 'half-open') {
		return { skipped: true, skipReason: 'half-open', error: '音源正在半开探测，已跳过主动测试', remainingMs: 0 }
	}
	const state = platformHealth.snapshotOne(platform)
	if (state.remainingMs > 0) {
		return { skipped: true, skipReason: 'platform', error: `平台冷却中（约 ${Math.ceil(state.remainingMs / 1000)}s），已跳过`, remainingMs: state.remainingMs }
	}
	if (quality) {
		const cell = cellHealth.snapshotOne(sourceName, platform, quality)
		if (cell.cooling) {
			return { skipped: true, skipReason: 'cell', error: `该音源/平台/音质格子冷却中（约 ${Math.ceil(cell.remainingMs / 1000)}s），已跳过`, remainingMs: cell.remainingMs }
		}
	}
	return null
}

// Runs a scoped test and streams progress through `emit(event, payload)`.
const run = async (options, emit, control = {}) => {
	const { scope, platform, quality } = options
	const keyword = options.keyword || DEFAULT_KEYWORD
	const resolve = options.__resolveTargets || resolveTargets
	const targets = resolve(scope)
	const platforms = platform === 'all' ? PLATFORMS : [platform]
	const concurrency = Math.max(1, Math.min(16, Number(options.concurrency) || DEFAULT_CONCURRENCY))
	const skipCooling = options.skipCooling !== false && options.force !== true
	const startedAt = Date.now()
	// Allow 0 explicitly (tests / immediate abort), falling back only for
	// missing or invalid values.
	const timeoutValue = Number(options.totalTimeout)
	const deadline = startedAt + (Number.isFinite(timeoutValue) ? Math.max(0, timeoutValue) : 180000)
	const statBySource = new Map()
	const notify = (event, payload) => {
		// `done` is terminal: always emit it, even after an abort, so the SSE
		// consumer and test-results can close cleanly.
		if (event === 'done' || !control || !control.aborted) emit(event, payload)
	}
	const expired = () => Boolean((control && control.aborted) || Date.now() > deadline)

	notify('plan', { sources: targets.map(item => item.name), platforms, quality, concurrency, skipCooling })

	// Search lazily: a cooling source must not waste the shared search budget.
	const musicInfoByPlatform = {}
	const musicInfoPromises = new Map()
	const getMusicInfo = code => {
		if (!musicInfoPromises.has(code)) {
			musicInfoPromises.set(code, (async () => {
				const searchKeyword = keywordFor(code, options)
				try {
					const info = await (options.__searchMusicInfo || searchMusicInfo)(code, searchKeyword, deadline)
					musicInfoByPlatform[code] = info
					notify('search', {
						platform: code,
						platformName: PLATFORM_NAMES[code] || code,
						keyword: searchKeyword,
						found: Boolean(info),
						item: info && { name: info.name, singer: info.singer },
					})
					return info
				}
				catch (error) {
					musicInfoByPlatform[code] = null
					notify('search', {
						platform: code,
						platformName: PLATFORM_NAMES[code] || code,
						keyword: searchKeyword,
						found: false,
						error: error && error.message,
					})
					return null
				}
			})())
		}
		return musicInfoPromises.get(code)
	}

	const summary = { total: 0, passed: 0, degraded: 0, failed: 0, skipped: 0 }
	const contexts = targets.map(createContext)

	const bump = (source, result) => {
		const stat = statBySource.get(source) || { total: 0, passed: 0, degraded: 0, skipped: 0 }
		if (result && result.skipped) {
			// Unsupported platform / unsupported quality / search miss is a test
			// coverage gap, not a failure of the source itself.
			stat.skipped += 1
			statBySource.set(source, stat)
			summary.skipped += 1
			return
		}
		stat.total += 1
		if (result && result.ok) stat.passed += 1
		else if (result && result.degraded) stat.degraded += 1
		statBySource.set(source, stat)
		summary.total += 1
		if (result && result.ok) summary.passed += 1
		else if (result && result.degraded) summary.degraded += 1
		else summary.failed += 1
	}

	// One job per source × platform. Qualities are expanded after the source is ready,
	// because only the script itself knows what it can produce.
	const jobs = []
	for (const context of contexts) {
		for (const code of platforms) jobs.push({ context, code })
	}

	await mapLimit(jobs, concurrency, async job => {
		const { context, code } = job
		const sourceName = context.entry.name
		const platformName = PLATFORM_NAMES[code] || code
		if (expired()) return
		const emitSkip = skip => {
			notify('result', Object.assign({ source: sourceName, platform: code, platformName }, skip))
			bump(sourceName, { skipped: true })
		}
		if (skipCooling) {
			const skip = coolingSkip(sourceName, code)
			if (skip) return emitSkip(skip)
		}
		let runtime
		try {
			runtime = await ensureReady(context, 21000, deadline)
		}
		catch (error) {
			notify('result', {
				source: sourceName, platform: code, platformName, quality: null, ok: false,
				error: '音源加载失败: ' + ((context.error && context.error.message) || 'unknown'),
				ms: 0,
			})
			bump(sourceName, { ok: false })
			return
		}
		if (expired()) return

		rememberCapabilities(context)

		// Only test platforms the source actually declares. Reporting an unsupported
		// platform as a failure pollutes the health score and hides real regressions.
		const platformInfo = runtime.sources && runtime.sources[code]
		if (!platformInfo) {
			notify('result', {
				source: sourceName, platform: code, platformName, quality: null, ok: false,
				skipped: true, error: '该音源未声明此平台，已跳过',
			})
			bump(sourceName, { skipped: true })
			return
		}
		if (Array.isArray(platformInfo.actions) && platformInfo.actions.length && !platformInfo.actions.includes('musicUrl')) {
			notify('result', {
				source: sourceName, platform: code, platformName, quality: null, ok: false,
				skipped: true, error: '该音源未声明 musicUrl 动作，已跳过',
			})
			bump(sourceName, { skipped: true })
			return
		}

		const { declared, qualities, supported } = qualitiesFor(runtime, code, quality)
		if (!supported || !qualities.length) {
			notify('result', {
				source: sourceName, platform: code, platformName,
				quality, ok: false, skipped: true,
				error: !supported
					? '该音源未声明此平台，已跳过'
					: quality === 'all'
						? '音源未声明任何音质，已跳过'
						: `音源未声明该音质（可用：${declared.join('、') || '无'}），已跳过`,
			})
			bump(sourceName, { skipped: true })
			return
		}

		const coolingQualities = new Set()
		if (skipCooling) {
			let skippedQualities = 0
			for (const q of qualities) {
				const skip = coolingSkip(sourceName, code, q)
				if (!skip) continue
				skippedQualities += 1
				coolingQualities.add(q)
				emitSkip(Object.assign({ quality: q }, skip))
			}
			if (skippedQualities === qualities.length) return
		}

		const musicInfo = await getMusicInfo(code)
		if (!musicInfo) {
			notify('result', {
				source: sourceName, platform: code, platformName, quality: null, ok: false,
				skipped: true, error: '搜索无匹配结果，已跳过',
			})
			bump(sourceName, { skipped: true })
			return
		}

		const duration = (musicInfo.interval || 0) > 0 ? musicInfo.interval : 0
		const probeOptions = {
			headTimeout: Number(options.headTimeout) || 5000,
			getTimeout: Number(options.getTimeout) || 8000,
			sniffTimeout: Number(options.sniffTimeout) || 5000,
			sourceTimeout: Number(options.sourceTimeout) || 12000,
			deadline,
		}
		await mapLimit(qualities, Math.min(concurrency, 4), async q => {
			if (expired() || coolingQualities.has(q)) return
			const result = await combo(context, runtime, code, musicInfo, q, duration, probeOptions)
			if (expired()) return
			bump(sourceName, result)
			notify('result', Object.assign({ source: sourceName, platform: code, platformName, quality: q }, result))
		})
	})

	if (expired()) {
		// Always close the SSE stream with a terminal event, even on abort or
		// deadline. Without this the UI keeps waiting for a `done` that never
		// arrives and test-results.state.running stays true until the next run.
		notify('done', Object.assign({}, summary, {
			ms: Date.now() - startedAt,
			concurrency,
			aborted: true,
			sources: Array.from(statBySource).map(([name, stat]) => ({
				name, passed: stat.passed, degraded: stat.degraded,
				total: stat.total, skipped: stat.skipped,
			})),
		}))
		return summary
	}

	// Persist health so the runtime can rank fallback sources.
	const report = []
	for (const [name, stat] of statBySource) {
		if (!stat.total) {
			report.push({ name, passed: 0, degraded: 0, total: 0, skipped: stat.skipped, rate: null })
			continue
		}
		const health = sources.recordHealth(name, Object.assign({ keyword }, stat))
		report.push({ name, passed: stat.passed, degraded: stat.degraded, total: stat.total, skipped: stat.skipped, rate: health && health.rate })
	}

	notify('done', Object.assign({}, summary, {
		ms: Date.now() - startedAt,
		concurrency,
		sources: report,
	}))
	return summary
}

// Fast health check used before switching the active source: a handful of platforms
// in parallel, one quality each, bounded so activation never hangs.
const quickTest = async (name, options = {}) => {
	const context = createContext(resolveTargets(name)[0])
	const platforms = options.platforms || PLATFORMS
	const keyword = options.keyword || DEFAULT_KEYWORD
	const wyKeyword = options.keywordWy || DEFAULT_WY_KEYWORD
	const requested = options.quality || '320k'
	const startedAt = Date.now()
	const timeoutValue = Number(options.totalTimeout)
	const deadline = startedAt + (Number.isFinite(timeoutValue) ? Math.max(0, timeoutValue) : 15000)
	const skipCooling = options.skipCooling !== false && options.force !== true
	if (skipCooling) {
		const skip = coolingSkip(name, platforms[0])
		if (skip && skip.skipReason !== 'platform') {
			return { source: name, ok: false, skipped: true, passed: 0, degraded: 0, total: 0, error: skip.error, results: [skip], ms: Date.now() - startedAt }
		}
	}

	let runtime
	try {
		runtime = await ensureReady(context, Number(options.loadTimeout) || 7000, deadline)
	}
	catch (error) {
		const result = { source: context.entry.name, ok: false, passed: 0, degraded: 0, total: 0, error: '音源加载失败: ' + (error && error.message), results: [], ms: Date.now() - startedAt }
		sources.recordHealth(name, { passed: 0, degraded: 0, total: 0 })
		return result
	}

	rememberCapabilities(context)

	const jobs = []
	const searchable = []
	for (const code of platforms) {
		if (Date.now() >= deadline) break
		if (skipCooling) {
			const skip = coolingSkip(name, code)
			if (skip) {
				jobs.push({ code, skip })
				continue
			}
		}
		searchable.push(code)
	}
	const infos = {}
	await Promise.all(searchable.map(async code => {
		try { infos[code] = await searchMusicInfo(code, code === 'wy' ? wyKeyword : keyword, deadline) }
		catch (error) { infos[code] = null }
	}))
	for (const code of searchable) {
		const musicInfo = infos[code]
		if (!musicInfo) continue
		const { declared, qualities: declaredQualities, supported } = qualitiesFor(runtime, code, requested)
		if (!supported) continue
		let qualities = declaredQualities
		if (!qualities.length) {
			// The source may only declare lossless qualities; use its first one.
			const fallback = declared.find(q => q === '320k') || declared.find(q => q === 'flac') || declared[0]
			if (fallback) qualities = [fallback]
		}
		if (qualities.length) jobs.push({ code, musicInfo, quality: qualities[0] })
	}

	const results = await mapLimit(jobs, Math.min(platforms.length || 3, 5), async job => {
		if (job.skip) return Object.assign({ platform: job.code, platformName: PLATFORM_NAMES[job.code] || job.code, quality: null, ok: false }, job.skip)
		if (skipCooling) {
			const skip = coolingSkip(name, job.code, job.quality)
			if (skip) return Object.assign({ platform: job.code, platformName: PLATFORM_NAMES[job.code] || job.code, quality: job.quality, ok: false }, skip)
		}
		const duration = (job.musicInfo.interval || 0) > 0 ? job.musicInfo.interval : 0
		const result = await combo(context, runtime, job.code, job.musicInfo, job.quality, duration, {
			headTimeout: 2000,
			getTimeout: 3000,
			sniffTimeout: 3000,
			sourceTimeout: Number(options.sourceTimeout) || 9000,
			deadline,
		})
		return Object.assign({ platform: job.code, platformName: PLATFORM_NAMES[job.code] || job.code, quality: job.quality }, result)
	})

	const tested = results.filter(item => !item.skipped)
	const passed = tested.filter(item => item.ok).length
	const degraded = tested.filter(item => item.degraded).length
	const total = tested.length
	const report = { source: context.entry.name, ok: passed + degraded > 0, passed, degraded, total, skipped: results.length - total, results, ms: Date.now() - startedAt }
	if (total) sources.recordHealth(name, { passed, degraded, total, keyword })
	return report
}

// Load one source just far enough to read its official `inited` declarations
// and `updateAlert` events. This is intentionally on-demand: loading every
// imported script during `/api/state` would execute untrusted code and can be
// slow when a source performs network calls during initialization.
const inspectSource = async (name, options = {}) => {
	const context = createContext(resolveTargets(name)[0])
	const timeout = Number(options.loadTimeout) || 12000
	const startedAt = Date.now()
	try {
		const runtime = await ensureReady(context, timeout)
		const capabilities = rememberCapabilities(context)
		return {
			ok: true,
			name: context.entry.name,
			capabilities,
			error: null,
			ms: Date.now() - startedAt,
		}
	}
	catch (error) {
		return {
			ok: false,
			name: context.entry.name,
			capabilities: null,
			error: (error && error.message) || '音源加载失败',
			ms: Date.now() - startedAt,
		}
	}
}

// Exposed for unit tests only — these are pure helpers with no I/O side effects.
const __testing = {
	mapLimit, withTimeout, isRateLimited, callSource, qualitiesFor,
	containerOf, formatOf, kbpsOf, isAudioType, isEncryptedMediaUrl,
	keywordFor, rangeOf, combo, resolveTargets, coolingSkip, ensureReady,
}

module.exports = {
	PLATFORMS, PLATFORM_NAMES, QUALITIES,
	run, quickTest, inspectSource, probeUrl, validateQuality,
	__testing,
}
