// 单次取链：音源实例就绪 -> 按声明音质取链 -> 探测校验。
const path = require('path')
const config = require('../../config')
const { getRuntime, waitReady } = require('./source-runtime')
const { resolveQuality, bestQuality, qualityMismatch, flacResolutionError, musicInfoFor, rankOf, toStandardQuality, acceptsForStage } = require('./quality')
const { probe, probeLog, probeFlacDetails } = require('./probe')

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
	return withTimeout(context.ready, remainingMs(deadline), '音源初始化')
}

const musicInfoKey = item => String((item && (item.songmid || item.songId || item.id || item.hash || item.name)) || '')

// Try one quality across every candidate version found for that platform.
// The first candidate is usually the studio version; the followers cover
// album re-releases and live/remaster variants whose url is still valid.
const attempt = async (context, platform, quality, info, getItems, tried, deadline, options) => {
	const allowFallback = Boolean(options && options.allowFallback)
	const minQuality = options && options.minQuality
	const instance = await ensureReady(context, { deadline })
	const declared = (instance.sources[platform] && instance.sources[platform].qualitys) || []
	if (!declared.length) return { skip: true, reason: '平台未声明可用音质' }

	let actual = resolveQuality(declared, quality)
	// resolveQuality 允许同族近似（jyeffect->flac24bit、hires->master），
	// 但非最后一档只接受精确档位或更高档；否则低档源会在高档阶段抢先成功，
	// 真正点名该档位的源永远没机会，客户端表现为"切换不过去/跳错档"。
	if (actual && !acceptsForStage(actual, quality, allowFallback)) {
		actual = null
	}
	if (!actual) {
		// 只有走到最后一档（已经试完所有更高档位）才允许“最接近的档位”兜底。
		// 否则仅支持 320k 的源会在 hires 阶段提前成功，真正的 Hi-Res 源就没机会了。
		if (!allowFallback) return { skip: true, reason: '音质未声明' }
		actual = bestQuality(declared, quality)
	}
	if (!actual) return { skip: true, reason: '音质无法映射' }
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
			const url = await withTimeout(
				instance.getMusicUrl(platform, musicInfoFor(platform, item, actual), actual),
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
			const mismatch = qualityMismatch(Object.assign({}, probeResult, { url }), actual, duration)
			if (mismatch) {
				lastError = { error: mismatch, platform, quality: actual, probe: probeLog(probeResult), track: trackOf(item) }
				continue
			}
			// A FLAC container alone is not enough for hires/24-bit. Some sources
			// advertise hires but serve 16bit/44.1kHz FLAC; the client sees a
			// lossless response for a Hi-Res request and the switch fails.
			if (['hires', 'flac24bit'].includes(toStandardQuality(actual))
				&& (/flac/i.test(probeResult.type || '') || /\.flac(?:[?#]|$)/i.test(url) || /[?&](?:q|quality|format)=flac(?:[&#]|$)/i.test(url))) {
				const flacInfo = await probeFlacDetails(url, deadline)
				const resolutionError = flacResolutionError(flacInfo, actual)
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
			}
			if (config.switch.matchLog) {
				console.log(`[match] ${platform} ${actual} | 命中: ${item.name} / ${item.singer} / ${item.albumName || '-'} / ${item.interval || '-'}s | 目标: ${info.name} / ${(info.album && info.album.name) || '-'}`)
			}
			return {
				url,
				platform,
				quality: actual,
				probe: probeLog(probeResult),
				track: trackOf(item),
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
})

module.exports = { sourceContext, ensureReady, musicInfoKey, attempt, trackOf, withTimeout }
