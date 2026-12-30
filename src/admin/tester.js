const { swallow } = require('../util/swallow')
const fs = require('fs')
const os = require('os')
const path = require('path')
const sourceRuntime = require('../provider/lx/source-runtime')
const scheduler = require('../provider/lx/scheduler')
const activity = require('../provider/lx/activity')
const qualityHealth = require('../provider/lx/quality-health')
const declarations = require('../provider/lx/declarations')
const { searchers, pickForKeyword, musicInfoFor, resolveQuality, toStandardQuality } = require('../provider/lx/index')
const { probeFlacDetails } = require('../provider/lx/probe')
const { deliveredTier, CLIENT_QUALITIES, CLIENT_STAGE, QUALITY_TIERS, normalizeSourceQualities } = require('../provider/lx/quality')
const request = require('../request')
const sources = require('./sources')
const qualityAudit = require('./quality-audit')

const PLATFORM_NAMES = {
	kg: '酷狗音乐',
	kw: '酷我音乐',
	tx: 'QQ音乐',
	mg: '咪咕音乐',
	wy: '网易云音乐',
}

const PLATFORMS = ['kg', 'kw', 'tx', 'mg', 'wy']
const DEFAULT_KEYWORD = '晴天'
// 与参考项目的默认关键词一致（网易云没有周杰伦版权，单独取样）。
const DEFAULT_WY_KEYWORD = '再也没有'

// Netease has no copyright for Jay Chou's "晴天", so it uses a separate
// default sample. The other platforms keep "晴天".
const keywordFor = (code, options = {}) =>
	code === 'wy' ? (options.keywordWy || DEFAULT_WY_KEYWORD) : (options.keyword || DEFAULT_KEYWORD)

// Official LX custom-source qualities. Sources may declare extra aliases for
// their own compatibility; "全部音质" still expands from the source declaration,
// while the explicit dropdown uses the reference project's full tier set
// (master / atmos_plus / atmos / hires / flac24bit / flac / 320k / 128k).
// 测试下拉与客户端音质菜单同口径：桌面客户端 3.1.43 实测 5 档（高→低：
// Master / Hi-Res / 无损 / 极高 / 标准）。
// 音源侧的 atmos/atmos_plus/24bit 仍由 quality-audit 的后台审计覆盖，
// 不在界面上单独出现，否则管理台档位数量和客户端对不上。
const QUALITIES = CLIENT_QUALITIES.slice().reverse()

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
	sky: [250, 1600],
	vivid: [250, 1600],
	master: [1200, 12000],
	jymaster: [1200, 12000],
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
const LOSSLESS = new Set(['flac', 'flac24bit', '24bit', 'hires', 'atmos', 'atmos_plus', 'master', 'jymaster', 'sky', 'vivid'])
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
// 全量矩阵每个源内部仍然串行（context.queue，同一时刻只允许 1 个取链在途），
// 但请求起始间隔从 1.3s 收紧到 300ms：实测通过格耗时 p99 仅 ~1.1s，1.3s 间隔
// 只是人为拖慢失败格的清扫；真正的限流仍由 429 冷却（context.nextCallAt）兜底。
const DEFAULT_SOURCE_INTERVAL_MS = 300
// 单格取链超时：实测通过格最大耗时 ~3.3s（p99 ~1.1s），12s 超时让每个超时格
// 白等两倍时长（同平台两档排队就是 2×timeout），收敛到 6s 仍有约 2 倍余量。
const DEFAULT_SOURCE_TIMEOUT_MS = 6000
const MAX_PLATFORM_QUALITY_CONCURRENCY = 2

// Batch testing is a maintenance job. Whenever the client has just asked for a
// song/list, give the proxy a quiet window before continuing. Script loading
// (ensureReady) is the expensive part that is not covered by the source-call
// scheduler, so pause here as well.
const yieldLoop = () => new Promise(resolve => setImmediate(resolve))
const cooperativePause = async (control, maxWaitMs = 15000) => {
	if (control && control.aborted) return false
	if (activity.recent(1500)) await activity.waitIdle(maxWaitMs, 750)
	await yieldLoop()
	return !(control && control.aborted)
}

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
		// Settle first, then destroy the socket. Destroying an unfinished
		// response makes Node emit `aborted` on it, so destroying before settling
		// used to overwrite the sniffed container with "音频响应被中断" and made
		// every healthy track fail its probe.
		const settle = () => {
			if (done) return
			done = true
			finish({ status, container: containerOf(Buffer.concat(chunks, length)) })
			if (typeof response.destroy === 'function') response.destroy()
		}
		response.on('data', chunk => {
			if (done) return
			chunks.push(chunk)
			length += chunk.length
			if (length >= 16) settle()
		})
		response.on('end', settle)
		response.on('aborted', () => {
			// Only a genuinely truncated response without a usable header sample
			// is an interrupted read; a probe that already sniffed its bytes is
			// complete regardless of the early socket teardown.
			if (done) return
			finish({ status, error: length >= 12 ? null : '音频响应被中断', container: containerOf(Buffer.concat(chunks, length)) })
		})
		response.on('error', () => { if (!done) finish({ status, error: '读取响应失败' }) })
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
		const budget = Math.max(1, Number(fallback) || 5000)
		// No deadline means no shared budget: use the per-step timeout instead of
		// collapsing every step to 1ms.
		if (!deadline) return budget
		const remaining = deadline - Date.now()
		return remaining > 0 ? Math.max(1, Math.min(budget, remaining)) : 1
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
const validateQuality = (result, quality, duration, sizes, platform) => {
	const standard = toStandardQuality(quality)
	const kbps = kbpsOf(result, duration)
	const format = formatOf(result)
	const range = rangeOf(quality)
	const actualSize = result && result.size ? qualityAudit.roundMB(Number(result.size) / 1024 / 1024) : null
	const sizeMap = sizes || {}
	const sizeMeta = {
		verified: false,
		actualSize,
		expectedSize: sizeMap[quality] ? qualityAudit.roundMB(sizeMap[quality].mb) : null,
	}

	// 参考项目的两条硬判定：小于 0.01MB 视为“不是音频”，酷我小于 0.2MB
	// 视为“防盗打击链”。放在格式/大小比对之前，避免被当成正常音频。
	if (result.size && Number(result.size) / 1024 / 1024 <= qualityAudit.NON_AUDIO_MAX_SIZE_MB) {
		return Object.assign(sizeMeta, {
			ok: false, degraded: false, bucket: 'error', kbps, format,
			reason: `接口返回的不是音频（实测 ${actualSize}MB）`,
		})
	}
	if (platform === 'kw' && result.size && Number(result.size) / 1024 / 1024 < qualityAudit.KW_ANTI_THEFT_MAX_SIZE_MB) {
		return Object.assign(sizeMeta, {
			ok: false, degraded: false, bucket: 'error', kbps, format,
			reason: `防盗打击链（实测 ${actualSize}MB）`,
		})
	}

	// A lossless claim answered with a lossy codec never passes; it is just a
	// downgrade. AAC/M4A can be lossless (ALAC), but our container sniffer only
	// sees the MP4 family, so do not silently accept it as lossless.
	if (LOSSLESS.has(standard) && LOSSY_FORMATS.has(format)) {
		const audited = qualityAudit.auditBySize(result, quality, sizeMap)
		if (audited && audited.actualQuality) {
			// 有声明大小时顺带给出实际档位，避免详情只写“降级”却不知道降到了哪档。
			return Object.assign({ kbps, format }, audited, {
				ok: true,
				degraded: true,
				bucket: 'downgrade',
				reason: audited.reason || `降级可用：声明 ${quality}，实际是约 ${kbps} kbps ${format}`,
			})
		}
		if (kbps >= 240) {
			return Object.assign(sizeMeta, {
				ok: true, degraded: true, bucket: 'downgrade',
				reason: `降级可用：声明 ${quality}，实际是约 ${kbps} kbps ${format}`, kbps, format,
			})
		}
		return Object.assign(sizeMeta, {
			ok: false, degraded: false, bucket: 'error',
			reason: kbps ? `音质不符：声明 ${quality}，实际只有约 ${kbps} kbps ${format}` : `音质不符：声明 ${quality}，实际返回 ${format}`,
			kbps, format,
		})
	}

	// A lossy request answered with a lossless container. Treat it as playable
	// (client gets better audio than asked); if sizes exist, report the actual
	// tier so the detail panel is not blank.
	if (!LOSSLESS.has(standard) && LOSSLESS_FORMATS.has(format)) {
		const audited = qualityAudit.auditBySize(result, quality, sizeMap)
		if (audited) {
			return Object.assign({ kbps, format }, audited, {
				note: audited.note || `格式升级：请求 ${quality} MP3，实际返回 ${format}${kbps ? `（约 ${kbps} kbps）` : ''}`,
			})
		}
		return Object.assign(sizeMeta, {
			ok: true, degraded: false, bucket: 'pass',
			reason: null, note: `格式升级：请求 ${quality} MP3，实际返回 ${format}${kbps ? `（约 ${kbps} kbps）` : ''}`,
			kbps, format,
		})
	}

	// Lossless file smaller than 2MB: most likely a 30s preview or a truncation.
	if (LOSSLESS.has(standard) && result.size && result.size < 2 * 1024 * 1024) {
		return Object.assign(sizeMeta, {
			ok: false, degraded: false, bucket: 'error',
			reason: `音质不符：无损文件小于 2MB${kbps ? `（约 ${kbps} kbps）` : ''}`, kbps, format,
		})
	}

	// 有声明大小时，按参考项目的规则精确核对实际档位；这是区分
	// flac / flac24bit / hires / atmos / master 的唯一可靠方式。
	const audited = qualityAudit.auditBySize(result, quality, sizeMap)
	if (audited) return Object.assign({ kbps, format }, audited)

	// 没有元数据时退回码率校验（旧行为），并标注 verified=false。
	if (kbps && range) {
		const low = range[0] * (1 - RANGE_SLACK)
		const window = `${range[0]}–${range[1]} kbps`
		if (kbps < low) {
			return Object.assign(sizeMeta, {
				ok: false, degraded: false, bucket: 'error',
				reason: `音质不符：实测约 ${kbps} kbps，低于 ${quality} 的合理区间（${window}）`, kbps, format,
			})
		}
	}
	return Object.assign(sizeMeta, {
		ok: true, degraded: false, bucket: 'pass', reason: null, kbps, format,
		note: sizeMap && Object.keys(sizeMap).length ? null : '无声明大小元数据，按码率校验',
	})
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
// 限流按平台记录：聚合源里某一个上游后端限流，不该把同源其他平台一起冻住。
const platformCooldownAt = (context, platform) => {
	if (!context) return 0
	const map = context.nextCallAtByPlatform
	if (map && typeof map.get === 'function' && platform) return Number(map.get(platform) || 0)
	return Number(context.nextCallAt || 0)
}
const markRateLimited = (context, platform, message) => {
	if (!context) return 0
	const cooldown = rateLimitCooldownMs(message)
	const until = Date.now() + cooldown
	const map = context.nextCallAtByPlatform
	if (map && typeof map.set === 'function' && platform) {
		map.set(platform, Math.max(Number(map.get(platform) || 0), until))
	}
	// 兼容旧调用/测试：没有按平台表的上下文继续看 nextCallAt。
	context.nextCallAt = Math.max(Number(context.nextCallAt || 0), until)
	return cooldown
}

const UNSUPPORTED_PATTERN = /卡密|卡秘|会员|VIP|svip|cvip|未开通|未授权|无权限|权限不足|不支持(?:该|此)?(?:平台|音质)|该音质|音源未声明|仅支持.*(?:App|客户端|网页)|not\s+supported|unsupported|not\s+entitled/i
const BUDGET_PATTERN = /测试总预算已用尽|测试预算已用尽|测试总预算/i
const ENCRYPTED_PATTERN = /加密容器|mflac|mgg|kgm|encrypted|unknown\s+cipher|cipher/i
const HTML_PATTERN = /网页|反爬|HTML|验证页|验证码|captcha/i
const NON_AUDIO_PATTERN = /不是音频|非音频|空响应|内容为空|empty\s+response|有效文件大小|未返回.*(?:音频|文件内容)/i
const ANTI_THEFT_PATTERN = /防盗|打击链|anti-theft|anti\s+theft/i
const TIMEOUT_PATTERN = /超时|timeout|timed\s+out|deadline/i
const NETWORK_PATTERN = /ECONN|ENOTFOUND|ETIMEDOUT|ECONNRESET|socket|网络|连接|中断|读取响应失败|请求失败/i
const HTTP_PATTERN = /HTTP\s*(\d{3})|状态\s*(\d{3})/i
const REDIRECT_PATTERN = /无效重定向|重定向|redirect/i
const UPSTREAM_PATTERN = /所有后端均失败|所有接口均无可用地址|无可用地址|均失败|backend.*fail|上游服务异常/i
const NO_URL_PATTERN = /音源未返回链接|未获取到有效播放链接|未返回.*链接|failed/i
const QUALITY_PATTERN = /音质不符|档位|低于.*区间|无法匹配|格式不符|降级|实际.*(?:flac|mp3|aac)/i

// The test page used to count every non-empty source error as a source failure.
// A paid source rejecting an unlicensed tier, or a temporary rate limit, is not
// the same as a broken source. Classify the message once and let the UI show a
// useful label/hint instead of a generic red "失败".
const classifyFailure = (message, options = {}) => {
	const text = String(message || '').trim()
	const stage = options.stage || 'source'
	const make = (kind, hint, extra = {}) => Object.assign({kind, hint, skipped: false, retryable: false}, extra)
	if (!text) return make(stage === 'probe' ? 'probe' : 'unknown', '没有拿到具体错误信息，建议重新测试')
	if (UNSUPPORTED_PATTERN.test(text)) {
		return make('unsupported', '当前音源卡密/权限不支持该平台或音质；换音源或切换档位再试', {skipped: true})
	}
	if (RATE_LIMIT_PATTERN.test(text)) {
		return make('rate-limit', '音源限流，稍后重试；本轮不计入音源失败', {skipped: true, retryable: true})
	}
	if (BUDGET_PATTERN.test(text)) {
		return make('budget', '测试总预算用尽；减少音源/平台或增大超时时间', {skipped: true, retryable: true})
	}
	if (ENCRYPTED_PATTERN.test(text)) {
		return make('encrypted', '返回的是加密容器，不是可直接播放的音频；需要音源解密或换源')
	}
	if (HTML_PATTERN.test(text)) {
		return make('html', '返回网页/反爬校验页，不是音频；可能被风控、链接失效或需要登录')
	}
	if (ANTI_THEFT_PATTERN.test(text)) {
		return make('anti-theft', '上游返回防盗打击链；换音源或稍后重试')
	}
	if (NON_AUDIO_PATTERN.test(text)) {
		return make('non-audio', '上游没有返回有效音频内容（空响应/无文件大小）；可能被风控或接口临时异常，稍后重试或换源', {retryable: true})
	}
	if (TIMEOUT_PATTERN.test(text)) {
		return make('timeout', '音源/上游响应超时；检查网络、代理或音源接口延迟', {retryable: true})
	}
	if (REDIRECT_PATTERN.test(text)) {
		return make('http', '上游返回无效重定向（如 302 无 Location）；链接可能过期或需要鉴权，重试或换源', {retryable: true})
	}
	const httpMatch = text.match(HTTP_PATTERN)
	if (httpMatch) {
		const status = Number(httpMatch[1] || httpMatch[2])
		return make('http', `上游接口返回 HTTP ${status}；可能是临时故障、风控或权限问题`, {
			retryable: status >= 500,
		})
	}
	if (UPSTREAM_PATTERN.test(text)) {
		return make('upstream', '音源内部所有后端/接口都未返回可用地址；可能是源维护、接口失效或上游风控，稍后重试或换源', {retryable: true})
	}
	if (NETWORK_PATTERN.test(text)) {
		return make('network', '连接被中断或读取响应失败；检查网络和上游稳定性', {retryable: true})
	}
	if (NO_URL_PATTERN.test(text)) {
		return make('source', '音源没有返回可播放链接；查看音源日志和接口状态，稍后重试或换源', {retryable: true})
	}
	if (QUALITY_PATTERN.test(text)) {
		return make('quality', '链接可播放，但实际档位/格式与请求不一致；查看实测大小、码率和实际档位')
	}
	return make(stage === 'probe' ? 'probe' : 'source', stage === 'probe'
		? '音频探测失败；检查链接是否可访问以及返回内容是否为音频'
		: '音源取链失败；查看原始错误并结合音源网络/接口状态排查', {retryable: true})
}

// Per-source call scheduler. Starts are paced by minIntervalMs (protects
// rate-limited sources) and at most maxInflight source calls of the same
// source may overlap, so a 6s timeout no longer blocks every other cell of
// that source. While a platform is cooling down after a 429:
//   - short waits (<= maxRateLimitWaitMs) are waited out;
//   - long waits are short-circuited: the pending cell returns a rate-limit
//     "skipped" error immediately instead of sleeping 30-120s. This keeps the
//     result honest (cell untested, not failed) and stops the whole sweep from
//     stalling on one throttled platform.
const pumpSourceQueue = context => {
	if (!context || !Array.isArray(context.sourcePending)) return
	if (context.sourcePumpTimer) {
		clearTimeout(context.sourcePumpTimer)
		context.sourcePumpTimer = null
	}
	const pending = context.sourcePending
	const maxInflight = Math.max(1, Number(context.maxInflight) || 1)
	const interval = Math.max(0, Number(context.minIntervalMs) || 0)
	const rawMaxWait = Number(context.maxRateLimitWaitMs)
	const maxWait = Number.isFinite(rawMaxWait) && rawMaxWait >= 0 ? rawMaxWait : 1500
	let nextWake = Infinity
	let index = 0
	while (index < pending.length && (Number(context.sourceInflight) || 0) < maxInflight) {
		const item = pending[index]
		if (item.deadline && Date.now() >= item.deadline) {
			pending.splice(index, 1)
			item.reject(new Error('测试总预算已用尽'))
			continue
		}
		const cooldownWait = Math.max(0, platformCooldownAt(context, item.platform) - Date.now())
		if (cooldownWait > maxWait) {
			pending.splice(index, 1)
			// 文案里带上“约 N 秒”，让上层按剩余冷却解析，而不是退化成默认 30s
			// 把原有冷却时间意外延长。
			item.reject(new Error(`音源请求过于频繁（约 ${Math.ceil(cooldownWait / 1000)} 秒后恢复，本格跳过）`))
			continue
		}
		// Pace the *start* of every source call. A source such as 聆澜 allows
		// only 50 requests / 60s; 1.3s spacing keeps a full 45-cell sweep under
		// the limit even when the platform search/probe traffic overlaps.
		const paceWait = interval
			? Math.max(0, (Number(context.lastCall) || 0) + interval - Date.now())
			: 0
		if (paceWait > 0) {
			nextWake = Math.min(nextWake, Date.now() + paceWait)
			break
		}
		if (cooldownWait > 0) {
			// 这个平台短暂冷却中，先让队列里其他平台用掉空档。
			nextWake = Math.min(nextWake, Date.now() + cooldownWait)
			index += 1
			continue
		}
		pending.splice(index, 1)
		context.lastCall = Date.now()
		context.sourceInflight = (Number(context.sourceInflight) || 0) + 1
		const finish = () => {
			context.sourceInflight = Math.max(0, (Number(context.sourceInflight) || 1) - 1)
			pumpSourceQueue(context)
		}
		Promise.resolve()
			.then(() => item.task())
			.then(value => { finish(); item.resolve(value) }, error => { finish(); item.reject(error) })
	}
	if (nextWake !== Infinity && pending.length) {
		const delay = Math.max(1, nextWake - Date.now())
		context.sourcePumpTimer = setTimeout(() => pumpSourceQueue(context), delay)
	}
}

const callSource = (context, runtime, platform, info, quality, timeoutMs, deadline = 0) => {
	const invoke = () => {
		const remaining = deadline - Date.now()
		if (deadline && remaining <= 0) return Promise.reject(new Error('测试总预算已用尽'))
		return withTimeout(
			Promise.resolve().then(() => scheduler.run('low', () => runtime.getMusicUrl(platform, info, quality))),
			deadline ? Math.max(1, Math.min(timeoutMs, remaining)) : timeoutMs,
			`音源取链超时（${Math.round(timeoutMs / 1000)}s）`,
		)
	}
	if (!context || !context.queue) return invoke()
	if (!Array.isArray(context.sourcePending)) context.sourcePending = []
	const task = new Promise((resolve, reject) => {
		context.sourcePending.push({ platform, deadline, task: invoke, resolve, reject })
		pumpSourceQueue(context)
	})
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
	if (activity.recent(1500)) await activity.waitIdle(8000, 750)
	// Search itself is async I/O and cheap compared with loading a source script.
	// Do not queue it behind the low-priority source pool: if the client stays
	// active for a long time the queued search would never resolve and the SSE
	// test stream would look frozen. The heavy getMusicUrl calls in combo()
	// still go through the scheduler.
	const list = await withTimeout(Promise.resolve().then(() => searcher(keyword)), Math.min(8000, remaining), '搜索超时（8s）')
	let value = pickForKeyword(list, keyword)
	if (value) {
		// kg / wy 的搜索接口不自带各档大小，测试前补一次音质明细；
		// kw / tx / mg 已在搜索结果里带上 _types，这里会直接跳过。
		const left = deadline ? Math.max(0, deadline - Date.now()) : 8000
		value = await qualityAudit.enrich(platform, value, Math.max(1, Math.min(8000, left || 8000)))
		searchCache.set(key, { value, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS })
		while (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value)
	}
	return value
}

const resolveTargets = scope => {
	if (Array.isArray(scope)) {
		const names = Array.from(new Set(scope.map(name => String(name || '').trim()).filter(Boolean)))
		if (!names.length) throw new Error('没有可用音源')
		return names.map(name => {
			const entry = sources.resolveEntry(name)
			if (!entry) throw new Error('音源不存在: ' + name)
			return entry
		})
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

const rateLimitCooldownMs = message => {
	const text = String(message || '')
	const match = text.match(/约\s*(\d+)\s*秒|剩余\s*(\d+)\s*(?:s|秒)|(\d+)\s*秒后|retry[-_ ]?after\D{0,8}(\d+)/i)
	const seconds = match ? Number(match.slice(1).find(Boolean)) : 30
	if (!Number.isFinite(seconds) || seconds <= 0) return 30000
	return Math.min(120000, Math.max(1000, seconds * 1000))
}

const combo = async (context, runtime, platform, musicInfo, quality, duration, probeOptions = {}) => {
	const started = Date.now()
	const deadline = Number(probeOptions.deadline) || 0
	if (deadline && deadline <= started) throw new Error('测试总预算已用尽')
	const info = musicInfoFor(platform, musicInfo, quality)
	const sourceTimeout = Number(probeOptions.sourceTimeout) || 12000
	let url = null
	let sourceError = null
	try {
		url = await callSource(context, runtime, platform, info, quality, sourceTimeout, deadline)
	}
	catch (error) {
		sourceError = error
		// Do not retry a throttled source. The old three-attempt loop multiplied
		// one 429 into three more requests, which is exactly what pushed 聆澜
		// over its 50/60s budget. Wait out the cooldown for the remaining cells
		// instead, so one throttled cell does not poison the rest of the sweep.
		// 队列已经因长冷却短路返回的“本格跳过”不重复记冷却：消息里的剩余
		// 秒数向上取整，再记一次会把原本很短的冷却意外延长。
		if (isRateLimited(error && error.message) && context && !/本格跳过/.test(String(error.message))) {
			markRateLimited(context, platform, error.message)
		}
	}
	try {
		if (!url || typeof url !== 'string') {
			throw sourceError || new Error('音源未返回链接')
		}
		const probe = await probeUrl(url, probeOptions)
		const sizes = qualityAudit.qualitySizesOf(musicInfo)
		let validation = probe.ok ? validateQuality(Object.assign({ url }, probe), quality, duration, sizes, platform) : null
		// 测试页过去只看声明大小/码率，把 29MB 的 2 声道 FLAC 误标成
		// atmos；这会让测试页说“通过/降级 atmos”，真实路由却按 6 声道
		// 拒绝它。这里补读 STREAMINFO，用实际位深/采样率/声道回填档位。
		if (probe.ok && validation && (probe.flac || /flac/i.test(String(probe.container || '')) || /\.flac(?:[?#]|$)/i.test(String(url)))) {
			const flacInfo = await probeFlacDetails(url, Date.now() + 5000)
			if (flacInfo && flacInfo.flac) {
				const spec = deliveredTier(quality, quality, flacInfo)
				if (spec) validation.actualQuality = spec
				if (spec && toStandardQuality(spec) !== toStandardQuality(quality)) {
					validation.degraded = true
					validation.ok = true
					validation.bucket = 'downgrade'
					validation.reason = `降级：请求 ${quality}，实际 ${spec}（${flacInfo.channels || '?'} 声道 / ${flacInfo.bitsPerSample || '?'}bit/${flacInfo.sampleRate || '?'}Hz）`
				}
			}
		}
		const degraded = Boolean(validation && validation.degraded)
		const probeFailure = probe.ok ? null : classifyFailure(probe.error, {stage: 'probe'})
		const validationFailure = validation && !validation.ok && !validation.degraded
			? classifyFailure(validation.reason, {stage: 'validation'})
			: null
		const failure = probeFailure || validationFailure
		const skipped = Boolean(failure && failure.skipped)
		// 精确匹配才算 passed；可播放但档位更低的结果归入 degraded，
		// 保持健康分与摘要的统计口径和原来一致。
		const ok = Boolean(probe.ok && validation && validation.ok && !validation.degraded)
		return Object.assign({}, probe, {
			url,
			kbps: validation ? validation.kbps : kbpsOf(probe, duration),
			format: validation ? validation.format : formatOf(Object.assign({ url }, probe)),
			ok,
			degraded,
			skipped,
			failureKind: failure ? failure.kind : (degraded ? 'degraded' : null),
			hint: failure ? failure.hint : (degraded ? '可播放，但实际档位低于请求；客户端可用，但不等同于目标档位' : null),
			retryable: Boolean(failure && failure.retryable),
			bucket: skipped ? 'skip' : (validation ? validation.bucket : (probe.ok ? 'pass' : 'error')),
			verified: Boolean(validation && validation.verified),
			actualQuality: (validation && validation.actualQuality) || null,
			actualSize: validation && validation.actualSize != null
				? validation.actualSize
				: (probe.size ? qualityAudit.roundMB(probe.size / 1024 / 1024) : null),
			expectedSize: (validation && validation.expectedSize != null) ? validation.expectedSize : null,
			error: probe.error || (validation && (!validation.ok || validation.degraded) ? validation.reason : null) || null,
			note: (validation && validation.note) || null,
			range: rangeLabel(quality),
		})
	}
	catch (error) {
		const message = error && (error.message || (error.errors && '上游音源内部请求失败') || '取链失败')
		const failure = classifyFailure(message, {stage: 'source'})
		return {
			ok: false, status: 0, size: 0, type: '', url: null,
			error: message,
			skipped: Boolean(failure.skipped),
			failureKind: failure.kind,
			hint: failure.hint,
			retryable: Boolean(failure.retryable),
			bucket: failure.skipped ? 'skip' : 'error',
			ms: Date.now() - started,
		}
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
	// 单源同时在途的取链上限、按平台限流截止时间、以及允许阻塞等待的最大限流时间。
	// 起点间隔仍由 minIntervalMs 控制，所以并发数提高只重叠网络等待，不提高请求频率。
	maxInflight: 1,
	nextCallAt: 0,
	nextCallAtByPlatform: new Map(),
	maxRateLimitWaitMs: 1500,
	sourcePending: [],
	sourceInflight: 0,
	sourcePumpTimer: null,
})

const rememberCapabilities = context => {
	if (!context || !context.runtime || context.capabilitiesRecorded) return null
	context.capabilitiesRecorded = true
	const next = declarations.snapshot(context.runtime)
	try {
		const prev = sources.capabilitiesOf(context.entry.name)
		if (prev && JSON.stringify(prev.platforms || null) !== JSON.stringify(next.platforms || null)) {
			// 脚本能力变了，旧的“不支持”剔除结论不再可信。
			qualityHealth.clearUnsupported(context.entry.name)
		}
	}
	catch (error) { /* 读不到旧能力时按新快照记录即可 */ }
	return sources.recordCapabilities(context.entry.name, next)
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
	const platformInfo = runtime.sources && runtime.sources[platform]
	const declared = normalizeSourceQualities(platformInfo && platformInfo.qualitys)
	if (!platformInfo) return { declared: [], qualities: [], supported: false }
	if (!declarations.supportsMusicUrl(platformInfo)) {
		return { declared, qualities: [], supported: false }
	}
	// “全部音质”按客户端 5 档对应的实际取链档位测（master / hires /
	// flac / 320k / 128k）。atmos/atmos_plus/24bit 是音源侧档位，
	// 仍由 quality-audit 的后台审计覆盖，不混进客户端测试下拉。
	// 单档测试（如显式选 master）仍会实际请求一次，未声明也返回失败/降级结论，
	// 方便定位“音源看起来支持、实际取不到”的问题。
	if (requested === 'all') {
		const stages = Array.from(new Set(
			CLIENT_QUALITIES.slice().reverse().map(quality => CLIENT_STAGE[quality] || quality)
		))
		return { declared, qualities: stages, supported: true }
	}
	const mapped = resolveQuality(declared, requested)
	return { declared, qualities: mapped ? [mapped] : [requested], supported: true }
}

const displayNameOf = name => sources.displayNameOf(name) || name

// ---------- 失效源自动跳过 --------------------------------------------------
// 规则：全量扫描（scope='all'）时，连续 2 轮「有实测格但 0 精确通过」的源不再
// 进入矩阵；距上次实测超过 12 小时或源文件（mtime/size）发生变化时强制复测
// 一轮，避免把临时故障或已经恢复的源永久踢出。状态单独存 .weak-skip.json，
// 不占用 .health.json（quickTest 也会写健康表，会冲掉全量扫描的连续计数）。
const WEAK_SKIP_FILE = '.weak-skip.json'
const WEAK_SKIP_STREAK = 2
const WEAK_SKIP_LONG_STREAK = 5
const WEAK_SKIP_DEFAULT_HOURS = 12
const WEAK_SKIP_DEFAULT_LONG_DAYS = 30
const WEAK_SKIP_MIN_HOURS = 1
const WEAK_SKIP_MAX_HOURS = 168
const WEAK_SKIP_MIN_LONG_DAYS = 7
const WEAK_SKIP_MAX_LONG_DAYS = 365

// 弱源跳过时长既有默认值，也允许在管理台里调整；设置和状态一起存在
// .weak-skip.json 的 settings 里，老文件（只有 version/sources）读取时按默认值补齐。
const clampRetestHours = value => {
	const hours = Number(value)
	if (!Number.isFinite(hours)) return WEAK_SKIP_DEFAULT_HOURS
	return Math.max(WEAK_SKIP_MIN_HOURS, Math.min(WEAK_SKIP_MAX_HOURS, Math.round(hours)))
}
const clampLongWeakDays = value => {
	const days = Number(value)
	if (!Number.isFinite(days)) return WEAK_SKIP_DEFAULT_LONG_DAYS
	return Math.max(WEAK_SKIP_MIN_LONG_DAYS, Math.min(WEAK_SKIP_MAX_LONG_DAYS, Math.round(days)))
}
const weakSkipSettings = data => {
	const settings = (data && data.settings) || {}
	return {
		retestHours: clampRetestHours(settings.retestHours),
		longWeakDays: clampLongWeakDays(settings.longWeakDays),
	}
}
const weakSkipFirstZeroAt = stored =>
	Number(stored && stored.firstZeroAt) || Number(stored && stored.lastFullRunAt) || 0
const isLongWeak = (stored, settings, now = Date.now()) => {
	if (!stored || Number(stored.zeroStreak) < WEAK_SKIP_LONG_STREAK) return false
	const firstAt = weakSkipFirstZeroAt(stored)
	if (!firstAt) return false
	const limit = weakSkipSettings({ settings }).longWeakDays * 24 * 60 * 60 * 1000
	return now - firstAt >= limit
}

const weakSkipFile = () => path.join(sources.dir(), WEAK_SKIP_FILE)
const readWeakSkip = () => {
	try {
		const parsed = JSON.parse(fs.readFileSync(weakSkipFile(), 'utf8'))
		if (parsed && typeof parsed === 'object' && parsed.sources && typeof parsed.sources === 'object') return parsed
	}
	catch (error) { /* 首次运行没有该文件 */ }
	return { version: 1, sources: {} }
}
const writeWeakSkip = data => {
	try {
		sources.ensureDir()
		const file = weakSkipFile()
		const tmp = file + '.tmp'
		fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
		fs.renameSync(tmp, file)
	}
	catch (error) { swallow('admin/tester.js#weak-skip', error) }
}
const weakSkipEntry = (data, target) => {
	const stored = data.sources[target.name]
	if (stored) return stored
	// 首次启用该文件时，从 .health.json 最近一次 full 全量结果继承 0 通过记录，
	// 已连续 0 通过的源不必再白测两轮才被识别。
	let health = null
	try { health = sources.healthOf(target.name) } catch (error) { health = null }
	if (!health || health.mode !== 'full' || Number(health.passed) !== 0 || !(Number(health.total) > 0)) return null
	const at = Number(health.at) || 0
	// 源文件在该次结果落盘之后被改过，说明已有新版本，不能沿用旧结论。
	if (target.mtime != null && at && Number(target.mtime) > at) return null
	return {
		zeroStreak: 1,
		firstZeroAt: at || null,
		lastFullRunAt: at,
		mtime: target.mtime != null ? Number(target.mtime) : null,
		size: target.size != null ? Number(target.size) : null,
		passed: 0,
		total: Number(health.total) || 0,
	}
}
const shouldSkipWeak = (target, stored, settings, now = Date.now()) => {
	if (!stored || Number(stored.zeroStreak) < WEAK_SKIP_STREAK) return false
	if (target.mtime != null && stored.mtime != null) {
		if (Number(target.mtime) !== Number(stored.mtime) || Number(target.size || 0) !== Number(stored.size || 0)) return false
	}
	const retestMs = weakSkipSettings({ settings }).retestHours * 60 * 60 * 1000
	const lastAt = Number(stored.lastFullRunAt) || 0
	if (!lastAt || now - lastAt >= retestMs) return false
	return true
}
const persistWeakSkip = (data, testedTargets, statBySource) => {
	const state = data || readWeakSkip()
	const now = Date.now()
	let changed = false
	for (const target of testedTargets) {
		const stat = statBySource.get(target.name)
		const total = Number(stat && stat.total) || 0
		if (!total) continue
		const passed = Number(stat.passed) || 0
		const prev = state.sources[target.name] || weakSkipEntry(state, target) || {}
		const prevFirstZeroAt = weakSkipFirstZeroAt(prev)
		const zeroStreak = passed === 0 ? (Number(prev.zeroStreak) || 0) + 1 : 0
		state.sources[target.name] = {
			zeroStreak,
			// 记下第一次 0 通过的时间，用来判定“长期弱源（默认 30 天）”。
			firstZeroAt: passed === 0 ? (prevFirstZeroAt || now) : null,
			lastRunAt: now,
			lastFullRunAt: now,
			mtime: target.mtime != null ? Number(target.mtime) : null,
			size: target.size != null ? Number(target.size) : null,
			passed,
			total,
		}
		changed = true
	}
	try {
		const alive = new Set(sources.sortedEntries().map(entry => entry.name))
		for (const name of Object.keys(state.sources)) {
			if (!alive.has(name)) { delete state.sources[name]; changed = true }
		}
	}
	catch (error) { /* 清理失败不影响主流程 */ }
	if (changed) writeWeakSkip(state)
}

// —— 管理台接口：弱源状态快照 / 调整跳过时长 / 单源解除 ——
const weakSkipTargets = () => {
	// 没有任何已启用音源时 weakSkipReport 不能把 GET /api/test/weak 变成 500：
	// 空列表在这个页面上是合法状态（刚装好、源都被停用）。
	let targets = []
	try { targets = resolveTargets('all') } catch (error) { targets = [] }
	let labels = new Map()
	try { labels = labelsForTargets(targets) } catch (error) { labels = new Map() }
	return { targets, labels }
}
const weakSkipReport = (now = Date.now()) => {
	const state = readWeakSkip()
	const settings = weakSkipSettings(state)
	const { targets, labels } = weakSkipTargets()
	const retestMs = settings.retestHours * 60 * 60 * 1000
	const entries = targets.map(target => {
		const stored = weakSkipEntry(state, target)
		if (!stored) return null
		const active = shouldSkipWeak(target, stored, settings, now)
		const lastFullRunAt = Number(stored.lastFullRunAt) || 0
		return {
			sourceFile: target.name,
			source: labels.get(target.name) || target.name,
			zeroStreak: Number(stored.zeroStreak) || 0,
			firstZeroAt: weakSkipFirstZeroAt(stored),
			lastFullRunAt,
			skipUntil: active ? lastFullRunAt + retestMs : 0,
			active,
			longWeak: isLongWeak(stored, settings, now),
			mtime: target.mtime != null ? Number(target.mtime) : null,
		}
	}).filter(Boolean)
	// 先按连续 0 通过轮数排，再按最近一次全量时间从旧到新排，方便“先处理最顽固的”。
	entries.sort((a, b) => (b.zeroStreak - a.zeroStreak) || (a.lastFullRunAt - b.lastFullRunAt))
	return {
		version: 2,
		settings,
		sources: entries,
		skipped: entries.filter(item => item.active),
		longWeakCount: entries.filter(item => item.longWeak).length,
	}
}
const setWeakSkipSettings = patch => {
	const state = readWeakSkip()
	const current = weakSkipSettings(state)
	const next = {
		retestHours: patch && patch.retestHours != null ? clampRetestHours(patch.retestHours) : current.retestHours,
		longWeakDays: patch && patch.longWeakDays != null ? clampLongWeakDays(patch.longWeakDays) : current.longWeakDays,
	}
	state.settings = Object.assign({}, state.settings, next)
	state.version = 2
	writeWeakSkip(state)
	return next
}
const resetWeakSkip = sourceFile => {
	const name = String(sourceFile || '').trim()
	if (!name) return { changed: false }
	const state = readWeakSkip()
	if (!state.sources[name]) return { changed: false }
	delete state.sources[name]
	state.version = 2
	writeWeakSkip(state)
	return { changed: true }
}

// Test reports always show the source's `@name` (the friendly name), never the
// .js filename that happens to sit in the sources directory. When two files
// declare the same display name, append the filename so the test grid and
// summary do not merge two independent scripts into one group.
const labelsForTargets = targets => {
	const labels = targets.map(target => displayNameOf(target.name))
	const counts = new Map()
	for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1)
	return new Map(targets.map((target, index) => [
		target.name,
		counts.get(labels[index]) > 1 ? `${labels[index]} · ${target.name}` : labels[index],
	]))
}

// Tester cells are only health-relevant when the source actually declares the
// tier. "全部音质" still exercises the full table for diagnostics, but a missing
// declaration must not turn into a quality ban for a tier the source never
// promised to serve.
const declaredQuality = (declared, quality) => {
	const normalized = toStandardQuality(quality)
	return (declared || []).some(item => toStandardQuality(item) === normalized)
}

const qualityPlan = (declared, qualities, requested) => {
	if (requested !== 'all') return { probe: qualities.slice(), skip: [] }
	const probe = []
	const skip = []
	for (const quality of qualities) {
		// A source that never declared this tier cannot serve it. LX-M marks
		// these cells unavailable without calling getMusicUrl; do the same so the
		// table still covers all tiers but the source sees only real candidates.
		(declaredQuality(declared, quality) ? probe : skip).push(quality)
	}
	return { probe, skip }
}

// 脚本未声明该平台 / 未声明 musicUrl：该平台所有档位都判为“不支持”并写入
// 单元格剔除账本，取链路由不会为这些格浪费尝试。
const recordPlatformUnsupported = (sourceName, platform, error) => {
	if (!sourceName || !platform) return
	for (const tier of QUALITY_TIERS) {
		qualityHealth.recordUnsupported(sourceName, platform, tier, { error: error || '音源不支持该平台', by: 'test' })
	}
}

// Aggregate one source×platform×quality cell. A single exact, playable URL on
// that platform means the cell recovered; otherwise it counts as one failure
// for that platform. Skipped checks are ignored.
const recordQualityOutcomes = (sourceName, quality, results, detail = {}) => {
	if (!sourceName || !quality || !results || !results.length) return
	if (detail.declared && !declaredQuality(detail.declared, quality)) return
	const byPlatform = new Map()
	for (const item of results) {
		if (!item || item.skipped) continue
		const platform = String(item.platform || '').trim()
		if (!platform) continue
		const bucket = byPlatform.get(platform) || []
		bucket.push(item)
		byPlatform.set(platform, bucket)
	}
	for (const [platform, tested] of byPlatform) {
		const alive = tested.some(item => item.ok && item.url)
		if (alive) qualityHealth.recordSuccess(sourceName, platform, quality)
		else {
			const degraded = tested.some(item => item.degraded)
			const firstError = tested.find(item => item.error) || {}
			qualityHealth.recordFailure(sourceName, platform, quality, {
				error: firstError.error || (degraded ? `降级：请求 ${quality}，实际档位更低` : '测试未获得可播放链接'),
				reason: degraded ? 'degraded' : 'failed',
				by: detail.probe ? 'probe' : 'test',
				probe: Boolean(detail.probe),
			})
		}
	}
}

// Runs a scoped test and streams progress through `emit(event, payload)`.
const run = async (options, emit, control = {}) => {
	const { scope, platform, quality } = options
	const keyword = options.keyword || DEFAULT_KEYWORD
	const resolve = options.__resolveTargets || resolveTargets
	const allTargets = resolve(scope)
	const sourceLabels = labelsForTargets(allTargets)
	// 仅全量扫描自动跳过失效源；用户显式勾选的具体音源始终照测。
	const fullSweep = scope === 'all'
	const weakState = fullSweep && options.skipWeakSources !== false ? readWeakSkip() : null
	const weakSettings = weakSkipSettings(weakState || {})
	const weakSkipped = []
	const targets = weakState
		? allTargets.filter(target => {
			const stored = weakSkipEntry(weakState, target)
			if (shouldSkipWeak(target, stored, weakSettings)) {
				weakSkipped.push({
					sourceFile: target.name,
					source: sourceLabels.get(target.name) || target.name,
					zeroStreak: Number(stored.zeroStreak) || 0,
					firstZeroAt: weakSkipFirstZeroAt(stored),
					lastFullRunAt: Number(stored.lastFullRunAt) || 0,
					skipUntil: (Number(stored.lastFullRunAt) || 0) + weakSettings.retestHours * 60 * 60 * 1000,
					longWeak: isLongWeak(stored, weakSettings),
				})
				return false
			}
			return true
		})
		: allTargets
	const platforms = platform === 'all' ? PLATFORMS : [platform]
	const concurrency = Math.max(1, Math.min(16, Number(options.concurrency) || DEFAULT_CONCURRENCY))
	const qualityCount = quality === 'all' ? QUALITIES.length : 1
	// Count cells the source can actually produce. A source that declares only
	// four platforms still gets one "platform not declared" row for the fifth;
	// counting all five × nine made the final report look like 16 cells had been
	// dropped after an all-source sweep.
	const planned = targets.reduce((sum, target) => {
		let capabilities = target && target.capabilities && target.capabilities.platforms
		if (!capabilities) {
			const cached = sources.capabilitiesOf(target.name)
			capabilities = cached && cached.platforms
		}
		if (!capabilities || typeof capabilities !== 'object') return sum + platforms.length * qualityCount
		const usable = platforms.filter(code => {
			const platform = capabilities[code]
			if (!platform) return false
			return declarations.supportsMusicUrl(platform)
		})
		const undeclared = platforms.length - usable.length
		return sum + usable.length * qualityCount + undeclared
	}, 0)
	const startedAt = Date.now()
	// Allow 0 explicitly (tests / immediate abort), falling back only for
	// missing or invalid values.
	const timeoutValue = Number(options.totalTimeout)
	const deadline = startedAt + (Number.isFinite(timeoutValue) ? Math.max(0, timeoutValue) : 180000)
	const abortReason = () => {
		if (control && control.abortReason) return String(control.abortReason)
		if (Date.now() > deadline && !(control && control.aborted)) return '音源测试总超时'
		return null
	}
	const statBySource = new Map()
	const qualityResults = new Map()
	const notify = (event, payload) => {
		// `done` is terminal: always emit it, even after an abort, so the SSE
		// consumer and test-results can close cleanly.
		if (event === 'done' || !control || !control.aborted) emit(event, payload)
	}
	const expired = () => Boolean((control && control.aborted) || Date.now() > deadline)

	notify('plan', {
		sources: targets.map(target => sourceLabels.get(target.name)),
		sourceFiles: targets.map(target => target.name),
		weakSkipped,
		weakSettings,
		platforms,
		quality,
		qualityCount: quality === 'all' ? QUALITIES.length : 1,
		planned,
		concurrency,
	})

	// Search lazily: a source×platform×quality ban must not waste the shared search budget.
	const musicInfoByPlatform = {}
	const musicInfoPromises = new Map()
	const getMusicInfo = code => {
		if (!musicInfoPromises.has(code)) {
			musicInfoPromises.set(code, (async () => {
				const searchKeyword = keywordFor(code, options)
				const searchFn = options.__searchMusicInfo || searchMusicInfo
				let info = null
				let lastError = null
				for (let attempt = 0; attempt < 2; attempt++) {
					try {
						info = await searchFn(code, searchKeyword, deadline)
						lastError = null
						break
					}
					catch (error) {
						// 搜索接口偶发失败（如 QQ 搜索一次异常）会连坐整个平台的所有音源格，
						// 最多重试 1 次，避免一轮全量扫描丢掉整个平台。
						lastError = error
						if (attempt === 0 && !expired()) await new Promise(resolve => setTimeout(resolve, 300))
					}
				}
				if (lastError) {
					musicInfoByPlatform[code] = null
					notify('search', {
						platform: code,
						platformName: PLATFORM_NAMES[code] || code,
						keyword: searchKeyword,
						found: false,
						error: lastError && lastError.message,
						retried: true,
					})
					return null
				}
				musicInfoByPlatform[code] = info
				notify('search', {
					platform: code,
					platformName: PLATFORM_NAMES[code] || code,
					keyword: searchKeyword,
					found: Boolean(info),
					item: info && { name: info.name, singer: info.singer },
				})
				return info
			})())
		}
		return musicInfoPromises.get(code)
	}

	const summary = { total: 0, passed: 0, degraded: 0, failed: 0, skipped: 0, failureKinds: {} }
	const contexts = targets.map(createContext)
	const sourceIntervalMs = Number.isFinite(Number(options.sourceIntervalMs))
		? Math.max(0, Number(options.sourceIntervalMs))
		: DEFAULT_SOURCE_INTERVAL_MS
	const sourceInflight = Math.max(1, Math.min(4, Number(options.sourceInflight) || 2))
	for (const context of contexts) {
		context.minIntervalMs = sourceIntervalMs
		context.maxInflight = sourceInflight
		context.maxRateLimitWaitMs = Number.isFinite(Number(options.rateLimitWaitMs))
			? Math.max(0, Number(options.rateLimitWaitMs))
			: 1500
	}

	const bump = (source, result) => {
		const stat = statBySource.get(source) || { total: 0, passed: 0, degraded: 0, skipped: 0 }
		const kind = result && result.failureKind
		if (kind) summary.failureKinds[kind] = (summary.failureKinds[kind] || 0) + 1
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

	// LX-M serializes platforms inside one source. Do the same here: the unit
	// of concurrency is a whole source, so an all-source sweep runs several
	// independent sources in parallel without ever giving one source's shared
	// API key more than one in-flight request.
	const testPlatform = async (context, code, control) => {
		const sourceName = context.entry.name
		const sourceDisplay = sourceLabels.get(sourceName) || displayNameOf(sourceName)
		const platformName = PLATFORM_NAMES[code] || code
		if (expired()) return
		await cooperativePause(control)
		let runtime
		try {
			runtime = await ensureReady(context, 21000, deadline)
		}
		catch (error) {
			notify('result', {
				source: sourceDisplay, sourceFile: sourceName, platform: code, platformName, quality: null, ok: false,
				failureKind: 'source-load',
				hint: '音源脚本加载失败；检查脚本语法、依赖和初始化日志',
				error: '音源加载失败: ' + ((context.error && context.error.message) || 'unknown'),
				ms: 0,
			})
			bump(sourceName, { ok: false, failureKind: 'source-load' })
			return
		}
		if (expired()) return

		rememberCapabilities(context)

		// Only test platforms the source actually declares. Reporting an unsupported
		// platform as a failure pollutes the health score and hides real regressions.
		const platformInfo = runtime.sources && runtime.sources[code]
		if (!platformInfo) {
			recordPlatformUnsupported(sourceName, code, '该音源未声明此平台')
			notify('result', {
				source: sourceDisplay, sourceFile: sourceName, platform: code, platformName, quality: null, ok: false,
				skipped: true, failureKind: 'unsupported',
				hint: '该音源没有声明这个平台；换一个平台或音源再测',
				error: '该音源未声明此平台，已跳过',
			})
			bump(sourceName, { skipped: true, failureKind: 'unsupported' })
			return
		}
		if (!declarations.supportsMusicUrl(platformInfo)) {
			recordPlatformUnsupported(sourceName, code, '该音源未声明 musicUrl 动作')
			notify('result', {
				source: sourceDisplay, sourceFile: sourceName, platform: code, platformName, quality: null, ok: false,
				skipped: true, failureKind: 'unsupported',
				hint: '该音源没有声明 musicUrl 动作；脚本可能不提供播放取链',
				error: '该音源未声明 musicUrl 动作，已跳过',
			})
			bump(sourceName, { skipped: true, failureKind: 'unsupported' })
			return
		}

		const { declared, qualities, supported } = qualitiesFor(runtime, code, quality)
		if (!supported || !qualities.length) {
			notify('result', {
				source: sourceDisplay, sourceFile: sourceName, platform: code, platformName,
				quality, ok: false, skipped: true,
				failureKind: 'unsupported',
				hint: supported
					? `音源没有声明该音质；可用档位：${declared.join('、') || '无'}`
					: '该音源没有声明这个平台；换一个平台或音源再测',
				error: !supported
					? '该音源未声明此平台，已跳过'
					: quality === 'all'
						? '音源未声明任何音质，已跳过'
						: `音源未声明该音质（可用：${declared.join('、') || '无'}），已跳过`,
			})
			bump(sourceName, { skipped: true, failureKind: 'unsupported' })
			return
		}

		const musicInfo = await getMusicInfo(code)
		if (!musicInfo) {
			notify('result', {
				source: sourceDisplay, sourceFile: sourceName, platform: code, platformName, quality: null, ok: false,
				skipped: true, failureKind: 'search',
				hint: '搜索没有匹配到歌曲；换关键词（例如更完整的歌名或歌手）再试',
				error: '搜索无匹配结果，已跳过',
			})
			bump(sourceName, { skipped: true, failureKind: 'search' })
			return
		}

		const duration = (musicInfo.interval || 0) > 0 ? musicInfo.interval : 0
		const probeOptions = {
			headTimeout: Number(options.headTimeout) || 5000,
			getTimeout: Number(options.getTimeout) || 8000,
			sniffTimeout: Number(options.sniffTimeout) || 5000,
			sourceTimeout: Number(options.sourceTimeout) || DEFAULT_SOURCE_TIMEOUT_MS,
			deadline,
		}
		const { probe: probeQualities, skip: skippedQualities } = qualityPlan(declared, qualities, quality)
		for (const q of skippedQualities) {
			// Match LX-M's quality checker: a tier the source never declared is
			// displayed as unavailable, not sent to the source. Testing all nine
			// tiers against one sample was the main reason 45 requests were fired
			// even when only 32 of them could ever succeed.
			const skip = {
				source: sourceDisplay, sourceFile: sourceName, platform: code, platformName,
				quality: q, ok: false, skipped: true, failureKind: 'unsupported',
				hint: `音源没有声明该音质；可用档位：${declared.join('、') || '无'}`,
				error: `音源未声明该音质（可用：${declared.join('、') || '无'}），已跳过`,
			}
			// 测试判定的「不支持」直接剔除该单元格，取链模块不再尝试它。
			qualityHealth.recordUnsupported(sourceName, code, q, { error: skip.error, by: 'test' })
			bump(sourceName, skip)
			notify('result', skip)
		}
		const qualityConcurrency = Math.min(2, concurrency, MAX_PLATFORM_QUALITY_CONCURRENCY)
		await mapLimit(probeQualities, qualityConcurrency, async q => {
			if (expired()) return
			const result = await combo(context, runtime, code, musicInfo, q, duration, probeOptions)
			await yieldLoop()
			if (expired()) return
			// 记录聚合必须带 platform/quality：recordQualityOutcomes 按 platform 归并
			// 到“音源×平台×音质”单元格，漏掉 platform 会让整轮测试结果写不进剔除账本。
			const outcome = Object.assign({ platform: code, platformName, quality: q }, result)
			const key = `${sourceName}|${q}`
			const bucket = qualityResults.get(key) || { sourceName, quality: q, declared, results: [] }
			bucket.results.push(outcome)
			qualityResults.set(key, bucket)
			bump(sourceName, outcome)
			notify('result', Object.assign({ source: sourceDisplay, sourceFile: sourceName }, outcome))
		})
	}

	// 并发上限由 concurrency 参数决定（管理台默认 6）。单源内部不再整轮串行：
	// 起点节奏仍由 minIntervalMs 限制（每 300ms 才发起下一格，不提高请求频率），
	// 同时最多 sourceInflight 个取链在途、平台最多 platformConcurrency 路并发，
	// 让 6s 超时/慢响应彼此重叠，而不是把整轮串成一格一格等。
	const sourceConcurrency = Math.min(Math.max(1, concurrency), contexts.length || 1)
	// 平台间默认 3 路并发：平台搜索与探测可以互相重叠，而真正的取链调用
	// 仍受单源 maxInflight + minIntervalMs 限制，不会提高请求频率。
	const platformConcurrency = Math.max(1, Math.min(platforms.length || 1, Number(options.platformConcurrency) || 3))
	await mapLimit(contexts, sourceConcurrency, async context => {
		await mapLimit(platforms, platformConcurrency, async code => {
			if (expired()) return
			try {
				await testPlatform(context, code, control)
			}
			catch (error) {
				// A single platform must not abort the whole source sweep.
				notify('result', {
					source: sourceLabels.get(context.entry.name) || displayNameOf(context.entry.name),
					sourceFile: context.entry.name,
					platform: code,
					platformName: PLATFORM_NAMES[code] || code,
					quality: null, ok: false, skipped: true, failureKind: 'source',
					hint: '音源测试异常；查看该音源的运行日志后重试',
					error: (error && error.message) || 'unknown',
				})
				bump(context.entry.name, { skipped: true, failureKind: 'source' })
			}
			await cooperativePause(control)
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
			reason: abortReason(),
			planned,
			completed: summary.total + summary.skipped,
			remaining: Math.max(0, planned - summary.total - summary.skipped),
			weakSkipped,
			weakSettings,
			sources: Array.from(statBySource).map(([name, stat]) => ({
				name: sourceLabels.get(name) || displayNameOf(name), sourceFile: name, passed: stat.passed, degraded: stat.degraded,
				total: stat.total, skipped: stat.skipped,
			})),
		}))
		return summary
	}

	// Persist health so the runtime can rank fallback sources. Ban/unban is
	// aggregated per source×platform×quality: one working candidate on a platform is enough to recover that cell.
	for (const bucket of qualityResults.values()) {
		recordQualityOutcomes(bucket.sourceName, bucket.quality, bucket.results, { declared: bucket.declared })
	}
	const report = []
	for (const [name, stat] of statBySource) {
		const displayName = sourceLabels.get(name) || displayNameOf(name)
		if (!stat.total) {
			report.push({ name: displayName, sourceFile: name, passed: 0, degraded: 0, total: 0, skipped: stat.skipped, rate: null })
			continue
		}
		const health = sources.recordHealth(name, Object.assign({ keyword, mode: 'full' }, stat))
		report.push({ name: displayName, sourceFile: name, passed: stat.passed, degraded: stat.degraded, total: stat.total, skipped: stat.skipped, rate: health && health.rate })
	}
	// 全量扫描正常结束后才更新「连续 0 通过」计数；被中止/超时的半截结果不算一轮。
	if (fullSweep) persistWeakSkip(weakState, targets, statBySource)

	notify('done', Object.assign({}, summary, {
		ms: Date.now() - startedAt,
		concurrency,
		planned,
		completed: summary.total + summary.skipped,
		remaining: 0,
		weakSkipped: weakSkipped.map(item => ({ sourceFile: item.sourceFile, source: item.source })),
		sources: report,
	}))
	return summary
}

// Fast health check for a source entry: a handful of platforms in parallel,
// one quality each, bounded so a single source check never hangs.
// `persist: false` is used by the GitHub importer: it must test a candidate
// before it is written into the source library, so a failed script leaves no
// health/capability/quality-ban records behind.
const quickTestEntry = async (entry, options = {}) => {
	const context = createContext(entry)
	const persist = options.persist !== false
	await cooperativePause(null, 8000)
	const platforms = options.platforms || PLATFORMS
	const keyword = options.keyword || DEFAULT_KEYWORD
	const wyKeyword = options.keywordWy || DEFAULT_WY_KEYWORD
	const requested = options.quality || '320k'
	const startedAt = Date.now()
	const timeoutValue = Number(options.totalTimeout)
	const deadline = startedAt + (Number.isFinite(timeoutValue) ? Math.max(0, timeoutValue) : 15000)

	let runtime
	try {
		runtime = await ensureReady(context, Number(options.loadTimeout) || 7000, deadline)
	}
	catch (error) {
		const result = { source: displayNameOf(context.entry.name), sourceFile: context.entry.name, ok: false, passed: 0, degraded: 0, total: 0, error: '音源加载失败: ' + (error && error.message), results: [], ms: Date.now() - startedAt }
		if (persist) sources.recordHealth(context.entry.name, { passed: 0, degraded: 0, total: 0 })
		return result
	}

	if (persist) rememberCapabilities(context)

	// 只搜索音源真正声明且支持 musicUrl 的平台。以前无论声明与否都把 5 个
	// 平台搜一遍并等最慢的那个返回——不支持的平台（例如不声明 wy 的源）搜索
	// 超时 8s 会把整个体检拖到 10s+，却永远不会进入测试。
	const searchFn = options.__searchMusicInfo || searchMusicInfo
	const prepared = []
	for (const code of platforms) {
		if (Date.now() >= deadline) break
		const platformInfo = runtime.sources && runtime.sources[code]
		if (!platformInfo || !declarations.supportsMusicUrl(platformInfo)) {
			// 快速体检同样记录“不支持”的单元格：新音源导入后，取链路由
			// 不应再尝试脚本根本没声明的平台。persist:false（导入前试用）
			// 不写账本。
			if (persist) {
				recordPlatformUnsupported(context.entry.name, code, !platformInfo
					? '该音源未声明此平台'
					: '该音源未声明 musicUrl 动作')
			}
			continue
		}
		const { declared, qualities: declaredQualities, supported } = qualitiesFor(runtime, code, requested)
		if (!supported) continue
		let qualities = declaredQualities
		if (!qualities.length) {
			// The source may only declare lossless qualities; use its first one.
			const fallback = declared.find(q => q === '320k') || declared.find(q => q === 'flac') || declared[0]
			if (fallback) qualities = [fallback]
		}
		if (!qualities.length) continue
		// 搜索立刻发起（共享缓存 + 平台间并行），测试按平台各自搜索完成就开跑。
		const searchKeyword = code === 'wy' ? wyKeyword : keyword
		let infoPromise
		try {
			infoPromise = Promise.resolve(searchFn(code, searchKeyword, deadline)).catch(() => null)
		}
		catch (error) {
			infoPromise = Promise.resolve(null)
		}
		prepared.push({ code, quality: qualities[0], infoPromise })
	}

	// 单源最多 2 路在途（起点仍按 300ms 间隔），一个平台的搜索/取链/探测慢
	// 不再阻塞其他平台；限流时按平台跳过而不是整轮等待 30-120s。
	context.maxInflight = Math.max(1, Math.min(2, Number(options.maxInflight) || 2))
	context.minIntervalMs = Number.isFinite(Number(options.sourceIntervalMs))
		? Math.max(0, Number(options.sourceIntervalMs))
		: DEFAULT_SOURCE_INTERVAL_MS
	context.maxRateLimitWaitMs = Number.isFinite(Number(options.rateLimitWaitMs))
		? Math.max(0, Number(options.rateLimitWaitMs))
		: 1500

	// 3 路任务并发：取链调用仍被 context.maxInflight 限制在 2，第三路只负责
	// 在第一路探测/校验直链时提前进入队列，减少平台间的等待空档。
	const rawResults = await mapLimit(prepared, Math.min(prepared.length || 1, 3), async item => {
		const musicInfo = await item.infoPromise
		if (!musicInfo || Date.now() >= deadline) return null
		const duration = (musicInfo.interval || 0) > 0 ? musicInfo.interval : 0
		const result = await combo(context, runtime, item.code, musicInfo, item.quality, duration, {
			headTimeout: 2000,
			getTimeout: 3000,
			sniffTimeout: 3000,
			sourceTimeout: Number(options.sourceTimeout) || 9000,
			deadline,
		})
		return Object.assign({ platform: item.code, platformName: PLATFORM_NAMES[item.code] || item.code, quality: item.quality }, result)
	})
	const results = rawResults.filter(Boolean)

	const tested = results.filter(item => !item.skipped)
	const passed = tested.filter(item => item.ok).length
	const degraded = tested.filter(item => item.degraded).length
	const total = tested.length
	const skipped = results.length - total
	// 声明了 musicUrl 的平台才算有效声明。快速体检只抽一个档位，
	// 覆盖数用来解释“1/1”不是全量通过，而是只测到这 1 个平台。
	const declared = prepared.length
	const displayName = displayNameOf(context.entry.name)
	const report = { source: displayName, sourceFile: context.entry.name, ok: passed + degraded > 0, passed, degraded, total, skipped, declared, results, ms: Date.now() - startedAt }
	if (total && persist) {
		const failures = tested
			.filter(item => !item.ok)
			.slice(0, 4)
			.map(item => ({
				platform: item.platform,
				platformName: item.platformName || PLATFORM_NAMES[item.platform] || item.platform,
				quality: item.quality,
				error: String(item.error || item.hint || '未返回可播放链接').slice(0, 180),
			}))
		sources.recordHealth(context.entry.name, { passed, degraded, total, skipped, declared, mode: 'quick', keyword, failures })
		const byQuality = new Map()
		for (const item of tested) {
			const q = item.quality || requested
			const bucket = byQuality.get(q) || []
			bucket.push(item)
			byQuality.set(q, bucket)
		}
		for (const [q, items] of byQuality) recordQualityOutcomes(context.entry.name, q, items)
	}
	return report
}

// resolveTargets 对不存在音源会抛错（run/全量扫描路径依赖该行为）；
// 单文件入口（体检/快速测试/探测）把“不存在”当作失败结果返回，由路由按
// 接口约定回 400/404，而不是把普通 Error 归为 500 INTERNAL。
const resolveEntryOrNull = name => {
	try { return resolveTargets(name)[0] || null }
	catch (error) { return null }
}

const quickTest = async (name, options = {}) => {
	const target = resolveEntryOrNull(name)
	if (!target) {
		return { source: displayNameOf(name), sourceFile: name, ok: false, passed: 0, degraded: 0, total: 0, error: '音源不存在', results: [], ms: 0 }
	}
	return quickTestEntry(target, options)
}

// Test a script from memory before importing it. The temporary file is only
// visible to the LX runtime; it is not listed by the admin source library.
const quickTestText = async (text, options = {}) => {
	const content = String(text == null ? '' : text)
	sources.validateSourceContent(content)
	const label = String(options.name || 'candidate').trim() || 'candidate'
	const file = path.join(os.tmpdir(), `lx-quick-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.js`)
	fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
	try {
		return await quickTestEntry(
			{ name: label, path: file, enabled: true },
			Object.assign({}, options, { persist: false }),
		)
	}
	finally {
		try { sourceRuntime.forgetRuntime(file) } catch (error) { swallow('admin/tester.js#1', error) }
		try { fs.unlinkSync(file) } catch (error) { swallow('admin/tester.js#2', error) }
	}
}

// Background/manual probe for one banned source×platform×quality cell. It
// deliberately bypasses the normal route ban (it is the escape hatch), tries
// the requested platform, and unbans that cell only when an exact playable URL
// comes back.
const probeQuality = async (name, platform, quality, options = {}) => {
	const target = resolveEntryOrNull(name)
	const startedAt = Date.now()
	const requestedPlatform = platform && platform !== 'all' ? String(platform) : null
	if (!target) {
		return { source: displayNameOf(name), platform: requestedPlatform, quality, ok: false, error: '音源不存在', results: [], ms: 0 }
	}
	const context = createContext(target)
	await cooperativePause(null, 8000)
	const platforms = requestedPlatform ? [requestedPlatform] : (options.platforms || PLATFORMS)
	const timeoutValue = Number(options.totalTimeout)
	const deadline = startedAt + (Number.isFinite(timeoutValue) ? Math.max(0, timeoutValue) : 30000)
	let runtime
	try {
		runtime = await ensureReady(context, Number(options.loadTimeout) || 7000, deadline)
	}
	catch (error) {
		const report = { source: displayNameOf(target.name), sourceFile: target.name, platform: requestedPlatform, quality, ok: false, error: '音源加载失败: ' + (error && error.message), results: [], ms: Date.now() - startedAt }
		if (requestedPlatform) qualityHealth.recordFailure(target.name, requestedPlatform, quality, { error: report.error, probe: true })
		return report
	}
	rememberCapabilities(context)
	const keyword = options.keyword || DEFAULT_KEYWORD
	const wyKeyword = options.keywordWy || DEFAULT_WY_KEYWORD
	const jobs = []
	const infos = {}
	await Promise.all(platforms.map(async code => {
		const platformInfo = runtime.sources && runtime.sources[code]
		if (!platformInfo) return
		try { infos[code] = await searchMusicInfo(code, code === 'wy' ? wyKeyword : keyword, deadline) }
		catch (error) { infos[code] = null }
		if (infos[code]) jobs.push({ code, musicInfo: infos[code], quality })
	}))
	const results = await mapLimit(jobs, Math.min(platforms.length || 3, 4), async job => {
		if (Date.now() >= deadline) return {
			platform: job.code, platformName: PLATFORM_NAMES[job.code] || job.code, quality: job.quality,
			ok: false, skipped: true, failureKind: 'timeout',
			hint: '探测总预算已用尽；本次未测完，稍后重试或增大超时',
			retryable: true, error: '探测超时',
		}
		const duration = (job.musicInfo.interval || 0) > 0 ? job.musicInfo.interval : 0
		const result = await combo(context, runtime, job.code, job.musicInfo, job.quality, duration, {
			headTimeout: 2500,
			getTimeout: 4000,
			sniffTimeout: 3500,
			sourceTimeout: Number(options.sourceTimeout) || 12000,
			deadline,
		})
		return Object.assign({ platform: job.code, platformName: PLATFORM_NAMES[job.code] || job.code, quality: job.quality }, result)
	})
	const tested = results.filter(item => !item.skipped)
	const skipped = results.length - tested.length
	const ok = tested.some(item => item.ok && item.url)
	if (tested.length) recordQualityOutcomes(target.name, quality, tested, { probe: true })
	return {
		source: displayNameOf(target.name),
		sourceFile: target.name,
		platform: requestedPlatform,
		quality,
		ok,
		passed: tested.filter(item => item.ok).length,
		degraded: tested.filter(item => item.degraded).length,
		total: tested.length,
		skipped,
		results,
		error: !tested.length ? ((results.find(item => item.error) || {}).error || (requestedPlatform ? '没有可探测的平台' : null)) : null,
		ms: Date.now() - startedAt,
	}
}

// Load one source just far enough to read its official `inited` declarations
// and `updateAlert` events. This is intentionally on-demand: loading every
// imported script during `/api/state` would execute untrusted code and can be
// slow when a source performs network calls during initialization.
const inspectSource = async (name, options = {}) => {
	const target = resolveEntryOrNull(name)
	if (!target) {
		return {
			ok: false,
			name,
			capabilities: null,
			error: '音源不存在: ' + name,
			ms: 0,
		}
	}
	const context = createContext(target)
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
	mapLimit, withTimeout, isRateLimited, classifyFailure, callSource, qualitiesFor,
	rateLimitCooldownMs, declaredQuality, qualityPlan,
	containerOf, formatOf, kbpsOf, isAudioType, isEncryptedMediaUrl,
	keywordFor, rangeOf, combo, resolveTargets, ensureReady,
	displayNameOf, recordQualityOutcomes,
	shouldSkipWeak, isLongWeak, weakSkipSettings, weakSkipFirstZeroAt,
}

module.exports = {
	PLATFORMS, PLATFORM_NAMES, QUALITIES,
	run, quickTest, quickTestText, probeQuality, inspectSource, probeUrl, validateQuality,
	weakSkipReport, setWeakSkipSettings, resetWeakSkip,
	__testing,
}
