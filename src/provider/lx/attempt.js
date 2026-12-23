const { swallow } = require('../../util/swallow')
// 单次取链：音源实例就绪 -> 按声明音质取链 -> 探测校验。
const path = require('path')
const config = require('../../config')
const { getRuntime, waitReady } = require('./source-runtime')
const { resolveQuality, probeQualityForStage, bestQuality, qualityMismatch, flacResolutionError, flacSpecLabel, musicInfoFor, rankOf, toStandardQuality, acceptsForStage, deliveredTier, specTierOf } = require('./quality')
const { probe, probeLog, probeFlacDetails } = require('./probe')
const scheduler = require('./scheduler')
const declarations = require('./declarations')

// 给单个音源调用（搜索/取链）加硬超时，防止某个音源的慢接口把整首歌的
// 总预算耗光，导致后续降级档位没机会尝试。
const withTimeout = (promise, ms, label) => {
	if (!Number.isFinite(ms)) return promise
	if (ms <= 0) {
		const err = new Error(`${label || '操作'}超时`)
		err.code = 'LX_REQUEST_TIMEOUT'
		return Promise.reject(err)
	}
	let timer
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => {
			const err = new Error(`${label || '操作'}超时`)
			err.code = 'LX_REQUEST_TIMEOUT'
			reject(err)
		}, ms)
	})
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const remainingMs = deadline => Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : Infinity
const operationTimeout = (deadline, configured) => Math.min(remainingMs(deadline), configured)

const sourceContext = (file, capabilities) => ({
	file, name: path.basename(file), instance: null, ready: null,
	attempts: 0, succeeded: false, platformTries: new Map(),
	firstAttemptAt: 0, lastError: null, allowed: null, capabilities: capabilities || null,
})

const ensureReady = async (context, options) => {
	const deadline = options && options.deadline
	const readyTimeout = operationTimeout(deadline, config.switch.readyTimeoutMs)
	if (readyTimeout <= 0) throw Object.assign(new Error('音源初始化超时'), { code: 'LX_REQUEST_TIMEOUT' })
	if (!context.ready) {
		try {
			context.instance = getRuntime(context.file)
			const ready = waitReady(context.instance, readyTimeout)
			context.ready = ready
			ready.catch(() => {
				if (context.ready === ready) context.ready = null
			})
		}
		catch (error) {
			context.ready = null
			throw error
		}
	}
	// `ready` only signals that the source has registered its request handler and
	// emitted `inited`; it does not resolve with the runtime object. Return the
	// cached instance explicitly so callers can read `instance.sources`.
	await withTimeout(context.ready, remainingMs(deadline), '音源初始化')
	return context.instance
}

const musicInfoKey = item => String((item && (item.songmid || item.songId || item.id || item.hash || item.name)) || '')

// Try one quality across every candidate version found for that platform.
// The first candidate is usually the studio version; the followers cover
// album re-releases and live/remaster variants whose url is still valid.
const attempt = async (context, platform, quality, info, getItems, tried, deadline, options) => {
	const allowFallback = Boolean(options && options.allowFallback)
	const minQuality = options && options.minQuality
	// 客户端真正点名的档位（quality 只是当前阶梯档）。回显与“是否命中目标”
	// 都以它为准，避免低阶梯文件被标成高档。
	const targetQuality = String((options && (options.targetQuality || options.requestedQuality)) || quality || '').toLowerCase()
	const instance = await ensureReady(context, { deadline })
	// Learn declarations on first use. Playback already pays the cost of loading
	// the script, so this is the invisible half of the capability table: no
	// separate probe, no startup sweep, and the 取链 page gets its cells back the
	// moment a source actually runs.
	try {
		const capability = context.capabilities
		let sourceMtime = 0
		try { sourceMtime = require('fs').statSync(context.file).mtimeMs } catch (error) { swallow('provider/lx/attempt.js#1', error) }
		const platformsMissing = !capability || !capability.platforms || !Object.keys(capability.platforms).length
		const needsLearn = platformsMissing || (sourceMtime && Number(capability.at) < sourceMtime)
		if (needsLearn) {
			const store = require('../../admin/sources')
			const snapshot = declarations.snapshot(instance)
			const platforms = {}
			for (const [code, info] of Object.entries(snapshot.platforms || {})) {
				if (code === 'local') continue
				platforms[code] = Object.assign({}, info)
			}
			if (Object.keys(platforms).length) {
				context.capabilities = store.recordCapabilities(context.name, {
					platforms,
					meta: { name: snapshot.scriptName, version: snapshot.version },
				})
			}
		}
	}
	catch (error) { swallow('provider/lx/attempt.js#2', error) }
	const platformInfo = instance.sources[platform]
	const declared = (platformInfo && platformInfo.qualitys) || []
	const forcedQuality = options && options.forcedQuality
	if (!forcedQuality && platformInfo && !declarations.supportsMusicUrl(platformInfo)) {
		return { skip: true, reason: '平台未声明 musicUrl 动作' }
	}
	if (!declared.length && !forcedQuality && !allowFallback) return { skip: true, reason: '平台未声明可用音质' }

	let actual = forcedQuality || resolveQuality(declared, quality) || probeQualityForStage(declared, quality)
	// 无能力声明的旧脚本（或尚未 learn 的源）只在最后一档兜底：直接用当前
	// 阶梯档位向音源取链，由实测结果决定真实档位；非最后一档不浪费轮次。
	if (!actual && allowFallback) actual = bestQuality(declared, quality) || quality
	// 严格按列：非最后一档只接受同族声明；最后一档允许跨族兜底。
	const provisional = Boolean(forcedQuality)
	if (actual && !acceptsForStage(actual, quality, allowFallback) && !provisional) actual = null
	if (!actual) return { skip: true, reason: '音质未声明' }
	// 最低音质是硬下限：源里映射出来的档位如果低于 floor，直接跳过，
	// 避免设置“最低 Hi-Res”后仍然返回 flac24bit/320k。
	if (minQuality && rankOf(actual) < rankOf(minQuality)) {
		return { skip: true, reason: `低于最低音质 ${minQuality}` }
	}

	const requestTimeout = config.switch.requestTimeoutMs
	let items
	try {
		items = await withTimeout(getItems(), operationTimeout(deadline, requestTimeout), '音源搜索')
	}
	catch (error) {
		return { error: (error && error.message) || '音源搜索超时', platform, quality: actual }
	}
	if (!items || !items.length) return { skip: true, miss: { platform } }

	let lastError = null
	let triedAny = false
	for (const item of items) {
		if (!item) continue
		if (remainingMs(deadline) <= 0) break
		// A probe can take up to ~6s. Never start one without room for it, and
		// only reach for a fallback version when there is time left for another
		// full probe; otherwise the next platform is more useful.
		if (deadline && Date.now() > deadline - 2000) break
		if (triedAny && deadline && Date.now() > deadline - 6000) break
		const key = `${platform}\u0000${actual}\u0000${musicInfoKey(item)}`
		if (tried.has(key)) continue
		tried.add(key)
		triedAny = true
		try {
			let deliveredQuality = actual
			// QQ 音乐源把 5.1/atmos 文件放在 master 取链接口里；直接传
			// quality=atmos 很多源会卡住或 500。这里只改“向源请求的档位”，
			// 校验仍按目标 atmos 做（未通过 6 声道检查就继续下一个单元格）。
			const sourceQuality = actual === 'atmos' && platform === 'tx' ? 'master' : actual
			const url = await withTimeout(
				scheduler.run(options.priority || 'high', () =>
					instance.getMusicUrl(platform, musicInfoFor(platform, item, sourceQuality), sourceQuality),
				),
				operationTimeout(deadline, requestTimeout),
				'音源取链',
			)
			if (!url || typeof url !== 'string') {
				lastError = { error: '音源未返回链接', platform, quality: actual, track: trackOf(item) }
				continue
			}
			const probeResult = await probe(url, { deadline })
			if (!probeResult.ok) {
				lastError = {
					error: probeResult.error || `HTTP ${probeResult.status}${probeResult.type ? ' ' + probeResult.type : ''}`,
					platform, quality: actual, probe: probeLog(probeResult), track: trackOf(item),
				}
				continue
			}
			const duration = info.duration
				? info.duration / 1000
				: (Number(item.interval) || 0)
			// 几十 KB 到两百 KB 的“高音质”基本都是 5 秒试听片段。任何档位都
			// 不能把它当成功交付，否则客户端会显示切档成功却只响 5 秒。
			if (Number(probeResult.size) > 0 && Number(probeResult.size) < 200 * 1024) {
				lastError = {
					error: `疑似试听/截断：文件仅 ${probeResult.size} 字节`,
					platform, quality: actual, probe: probeLog(probeResult), track: trackOf(item),
				}
				continue
			}
			// A FLAC container alone is not enough for hires/24-bit/master. Some
			// sources advertise a high tier but serve 16bit/44.1kHz or 24bit/96kHz
			// FLAC; verify STREAMINFO before accepting.
			const resolutionChecked = ['flac', 'hires', 'flac24bit', 'master', 'jymaster', 'atmos', 'atmos_plus']
			// 客户端点名高音质档（Hi-Res/环绕/母带）时，无论 URL 看起来像不像
			// FLAC，都必须读 STREAMINFO：不是 FLAC、或体积小到像试听片段的，一律
			// 判失败，杜绝“响应写 jymaster、实际给 128k MP3 片段”。
			const strictRequest = ['hires', 'sky', 'jymaster', 'master'].includes(toStandardQuality(quality))
			const needFlacCheck = resolutionChecked.includes(toStandardQuality(actual)) || strictRequest
			// 先嗅探真实容器，再做 MIME/后缀判定。酷狗/酷我/网易云都出现过
			// 真 FLAC 被标成 audio/mpeg 的情况；如果先看 MIME，会在读
			// STREAMINFO 之前就把真无损误杀成“高码率 MP3”。
			let flacInfo = null
			let isFlac = false
			if (needFlacCheck) {
				flacInfo = await probeFlacDetails(url, deadline)
				isFlac = Boolean(flacInfo && flacInfo.flac)
			}
			const mismatch = qualityMismatch(
				Object.assign({}, probeResult, { url, flac: isFlac, container: isFlac ? 'FLAC' : '' }),
				actual,
				duration,
			)
			if (mismatch) {
				lastError = { error: mismatch, platform, quality: actual, probe: probeLog(probeResult), track: trackOf(item) }
				continue
			}
			if (needFlacCheck) {
				// 酷狗/酷我等直链既不写 .flac 后缀，也常把 content-type 标成
				// audio/mpeg，仅凭 URL 判断会漏掉真 FLAC，交付档位就永远按
				// 音源声明回显。这里统一读一次 STREAMINFO：是 FLAC 就按实测规格
				// 校验并回填档位，不是就退回原来的“看起来像 FLAC”判断，避免误伤
				// 高码率 MP3 降级。
				const looksFlac = /flac/i.test(probeResult.type || '')
					|| /\.flac(?:[?#]|$)/i.test(url)
					|| /[?&](?:q|quality|format)=flac(?:[&#]|$)/i.test(url)
				if (strictRequest && !isFlac) {
					lastError = {
						error: `音质不符：请求 ${quality}，交付不是 FLAC（type=${probeResult.type || '-'}，size=${probeResult.size || 0}）`,
						platform,
						quality: actual,
						probe: Object.assign(probeLog(probeResult), flacInfo || {}),
						track: trackOf(item),
					}
					continue
				}
				if (strictRequest && Number(probeResult.size) > 0 && Number(probeResult.size) < 1024 * 1024) {
					lastError = {
						error: `音质不符：请求 ${quality}，交付文件仅 ${probeResult.size} 字节（疑似试听片段）`,
						platform,
						quality: actual,
						probe: probeLog(probeResult),
						track: trackOf(item),
					}
					continue
				}
				if (isFlac || looksFlac) {
					const resolutionError = flacResolutionError(flacInfo, actual, quality)
					if (resolutionError) {
						lastError = {
							error: resolutionError,
							platform,
							quality: actual,
							probe: Object.assign(probeLog(probeResult), flacInfo || {}),
							track: trackOf(item),
						}
						continue
					}
					// 交付档位按实测分辨率封顶到客户端点名档位：点 hires 拿到
					// 24bit/192 仍回 hires（不越级冒充母带）；实测不足时回真实规格。
					if (isFlac) deliveredQuality = deliveredTier(actual, targetQuality || quality, flacInfo)
					if (String(quality || '').toLowerCase() === 'sky' && !allowFallback) {
						// 沉浸环绕声（已退役，仅为兼容旧请求）：只有真实 6 声道才算。
						const channels = Number(flacInfo && flacInfo.channels) || 0
						if (deliveredQuality !== 'sky') {
							lastError = {
								error: `音质不符：请求 sky，实测 ${channels || '?'} 声道，未达 5.1（6 声道）`,
								platform,
								quality: actual,
								probe: Object.assign(probeLog(probeResult), flacInfo || {}),
								track: trackOf(item),
							}
							continue
						}
					}
				}
			}
			if (config.switch.matchLog) {
				console.log(`[match] ${platform} ${deliveredQuality} | 命中: ${item.name} / ${item.singer} / ${item.albumName || '-'} / ${item.interval || '-'}s | 目标: ${info.name} / ${(info.album && info.album.name) || '-'}`)
			}
			const typeText = String(probeResult.type || '').toLowerCase()
			let codec = isFlac ? 'flac' : null
			if (!codec) {
				if (/audio\/(?:mpeg|mp3)|application\/octet-stream/i.test(typeText) || /\.mp3(?:[?#]|$)/i.test(url)) codec = 'mp3'
				else if (/flac/i.test(typeText) || /\.flac(?:[?#]|$)/i.test(url)) codec = 'flac'
			}
			const size = Number(probeResult.size) || 0
			const seconds = duration > 0 ? (duration > 1000 ? duration / 1000 : duration) : 0
			const estimatedBr = size && seconds > 0 ? Math.round(size * 8 / seconds) : null
			return {
				url,
				platform,
				quality: deliveredQuality,
				// 实测规格（如 16bit/44.1kHz）：交付档位按点名档位回显后可据此核对，
				// 只用于日志与审计，不参与交付判定。
				spec: flacSpecLabel(flacInfo),
				specTier: flacInfo && flacInfo.flac ? specTierOf(flacInfo) : null,
				probe: probeLog(probeResult),
				track: trackOf(item),
				// 把已经探测到的容器/规格一并带出，外层 provider/match 可以直接
				// 复用，避免成功取链后再对同一个直链做一次重复的 Range 探测。
				codec,
				type: probeResult.type || '',
				size,
				br: isFlac ? estimatedBr : null,
				sampleRate: flacInfo && flacInfo.flac ? Number(flacInfo.sampleRate) || null : null,
				bitsPerSample: flacInfo && flacInfo.flac ? Number(flacInfo.bitsPerSample) || null : null,
				channels: flacInfo && flacInfo.flac ? Number(flacInfo.channels) || null : null,
			}
		}
		catch (error) {
			lastError = {
				error: (error && (error.message || error)) || '取链异常',
				platform, quality: actual, track: trackOf(item),
			}
		}
	}
	if (!triedAny) return { skip: true, reason: '候选已尝试' }
	return lastError || { error: '音源未返回可用链接', platform, quality: actual }
}

const trackOf = item => ({
	name: item && item.name,
	singer: item && item.singer,
	albumName: (item && item.albumName) || null,
	interval: (item && item.interval) || null,
	// 平台侧歌曲 id：歌词接口按平台取词时必须用它，不能再按歌名重搜。
	songmid: (item && item.songmid) || null,
	songId: (item && item.songId) || null,
	hash: (item && item.hash) || null,
	id: (item && item.id) || null,
})

module.exports = {
	sourceContext,
	ensureReady,
	attempt,
	withTimeout
}
