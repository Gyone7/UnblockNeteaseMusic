const { swallow } = require('../../util/swallow')
// lx provider 入口：只保留取链编排（check），其余能力拆到同目录模块。
const path = require('path')
const appConfig = require('../../config')
const logs = require('../../admin/logs')
const sources = require('../../admin/sources')
const runtimeHealth = require('./runtime-health')
const urlCache = require('./url-cache')
const qualityHealth = require('./quality-health')
const routing = require('../../routing-config')
const { planRoutes } = require('./routing')
const { PLATFORM_NAMES, config } = require('./config')
const searchers = require('./searchers')
const { singerOf, pickItem, pickCandidates } = require('./match')
const { queryVariants, pickForKeyword } = require('./query')
const { qualityLadder, resolveQuality, probeQualityForStage, bestQuality, toStandardQuality, musicInfoFor, qualitySatisfies, qualityMeets, rankOf, isRetiredQuality, minReuseTierFor, maxReuseTierFor, specTierOf } = require('./quality')
const { resolveSourceFile, resolveSourceFiles, runtimeCache } = require('./source-runtime')
const { probe } = require('./probe')
const { sourceContext, attempt, ensureReady, withTimeout } = require('./attempt')
const qualityMemory = require('./quality-memory')
const prefetch = require('./prefetch')
const activity = require('./activity')

// Resolve a playable url for a Netease song via the configured LX source.
// The switch order decides which dimension changes first when something fails:
// first item in the list is tried most eagerly, last item is the fallback.
const resolveCheck = async (info, trace) => {
	const startedAt = Date.now()
	const traceInfo = trace || {}
	const interactive = !traceInfo.prefetch && !traceInfo.batch
	if (interactive) {
		// 交互请求优先：清掉排队中的后台预取，避免它们占用本轮音源配额，
		// 也避免上一个请求的预取在切歌后还打音源（测试里会串到下一个用例）。
		try { prefetch.clear() } catch (error) { swallow('provider/lx/index.js#1', error) }
	}
	const totalBudget = interactive ? appConfig.switch.interactiveTimeoutMs : appConfig.switch.timeoutMs
	const deadline = startedAt + totalBudget
	const attemptsLog = []
	const schedulePrefetch = () => {
		if (traceInfo.prefetch || traceInfo.batch || traceInfo.silent) return
		try { prefetch.schedule(info, quality) } catch (error) { swallow('provider/lx/index.js#2', error) }
	}
	// 目前音源都只声明 master，不声明客户端别名 jymaster。若没有任何音源
	// 真正声明 jymaster，就把它折叠回 master，避免同一批 master 单元格在
	// “jymaster 列”和“master 列”被各试一遍（UI 上也会出现两个 Master）。
	const capabilities = sources.readCapabilities()
	const declaresJymaster = Object.values(capabilities || {}).some(cap =>
		Object.values((cap && cap.platforms) || {}).some(platform =>
			Array.isArray(platform && platform.qualitys) && platform.qualitys.includes('jymaster')
		)
	)
	// 网络抖动时 probe 失败的缓存 URL 仍然可能是有效的。若整条取链都失败，
	// 用它兜底，避免用户看到「歌曲变灰」。仅在缓存档位满足请求时才记录。
	let cachedFallback = null
	const baseLog = {
		kind: 'request',
		id: info && info.id,
		path: traceInfo.path || '',
		method: traceInfo.method || '',
		ua: String(traceInfo.ua || '').slice(0, 160),
		name: (info && info.name) || '',
		singer: singerOf(info || {}),
		album: (info && info.album && info.album.name) || '',
	}
	const summaryLog = () => Object.assign({}, baseLog, {
		attempts: attemptsLog.length,
		triedSources: Array.from(new Set(attemptsLog.map(item => item.source).filter(Boolean))),
		tried: attemptsLog,
	})
	// 一个客户端请求里，同一“音源×平台×音质”可能因多个候选被并发尝试。
	// 失败只在请求结束时按单元格记一次；该单元格成功则本次不计失败，避免
	// 同一首歌的三个并发候选把某个单元格直接推到 3 次封禁。
	const pendingQualityFailures = new Map()
	const successfulQualityPairs = new Set()
	const qualityPairKey = (name, platform, quality) => `${name}|${platform}|${quality}`
	const markQualityFailure = (name, platform, quality, detail) => {
		const key = qualityPairKey(name, platform, quality)
		if (successfulQualityPairs.has(key)) return
		if (!pendingQualityFailures.has(key)) pendingQualityFailures.set(key, { name, platform, quality, detail })
	}
	const markQualitySuccess = (name, platform, quality) => {
		const key = qualityPairKey(name, platform, quality)
		successfulQualityPairs.add(key)
		pendingQualityFailures.delete(key)
		qualityHealth.recordSuccess(name, platform, quality)
	}
	const flushQualityFailures = () => {
		for (const item of pendingQualityFailures.values())
			qualityHealth.recordFailure(item.name, item.platform, item.quality, item.detail)
		pendingQualityFailures.clear()
	}
	const emitMatch = record => {
		if (traceInfo.silent) return
		const payload = Object.assign({ kind: 'match' }, record)
		if (traceInfo.rid) logs.appendMatch(traceInfo.rid, payload)
		else logs.add(payload)
	}
	let { platforms, quality } = config(traceInfo)
	if (quality === 'jymaster' && !declaresJymaster) quality = 'master'
	// 一次请求锁定一个目标档位，后面所有胜负判定都对着它算。
	const targetQuality = quality && quality !== 'all' ? quality : null

	// Reuse a URL that this source already returned recently. Re-probing the CDN
	// is cheap and never calls the source, so a repeat play does not consume any
	// per-source listening quota.
	// trace.platforms（在线播放器切音质时锁定当前交付平台）同样约束缓存复用：
	// 别的平台留下的旧直链不能因为命中缓存而绕过“切音质不换源”。
	const platformPinned = Array.isArray(traceInfo.platforms) && traceInfo.platforms.length > 0
	const pinnedPlatformSet = platformPinned ? new Set(platforms.map(code => String(code || '').toLowerCase())) : null
	const cachedHit = urlCache.get(info, quality, { minQuality: null })
	const cachedCandidate = cachedHit && pinnedPlatformSet && !pinnedPlatformSet.has(String(cachedHit.platform || '').toLowerCase())
		? null
		: cachedHit
	const cachedQualityKey = quality && quality !== 'all' ? quality : (cachedCandidate && cachedCandidate.quality)
	const cachedPlatform = cachedCandidate && cachedCandidate.platform
	const cached = cachedCandidate && cachedPlatform && cachedQualityKey
		? cachedCandidate
		: null
	// 缓存记录的是“上次交付档位”，不一定等于“本次请求可回显的档位”。跨档
	// 复用（例如上次 hires、这次点 jymaster）时必须按实测 specTier 与本次
	// 请求重新封顶，否则后台日志会把真实母带写成 hires。
	const deliveredForRequest = entry => {
		const actual = entry && (entry.specTier || entry.quality)
		if (!actual) return entry && entry.quality
		if (!quality || quality === 'all') return entry.quality
		return qualityMeets(actual, quality) ? quality : actual
	}
	// 缓存里保存了上次实测的容器/规格，命中时整包带出，让外层直接回填响应，
	// 不必对同一个直链再发一次 Range 探测。旧缓存没有这些字段时外层会自动
	// 回退到原来的探测逻辑。
	const resultFromCache = (entry, deliveredQuality) => ({
		url: entry.url,
		source: entry.source || null,
		sourceFile: entry.sourceFile || null,
		platform: entry.platform || null,
		quality: deliveredQuality,
		// 缓存实际交付档位（可能高于本次请求档位，例如缓存 320k 满足 higher）。
		// match.js 用它恢复标准码率，避免复用缓存时把 320k 误算成 321k。
		actualQuality: entry.specTier || entry.quality || null,
		spec: entry.spec || null,
		specTier: entry.specTier || null,
		track: entry.track || null,
		probe: entry.probe || null,
		cached: true,
		codec: entry.codec || null,
		type: entry.type || '',
		size: Number(entry.size) || 0,
		br: Number(entry.br) || null,
		sampleRate: Number(entry.sampleRate) || null,
		bitsPerSample: Number(entry.bitsPerSample) || null,
		channels: Number(entry.channels) || null,
	})
	if (cachedCandidate && !cached) urlCache.remove(info, quality)
	if (cached) {
		// 缓存的键是"请求档位"，但值里记的是上次实际交付的档位。用户请求
		// hires 时若上次降级拿到了 flac，直接复用会让请求永远停在
		// 低档位。命中时必须校验实际档位是否满足本次请求，不满足就失效重查。
		const cachedQualitySatisfies = !quality || !cached.quality || quality === 'all'
			|| qualitySatisfies(cached.specTier, quality) || qualitySatisfies(cached.quality, quality)
		if (cachedQualitySatisfies) {
			// A URL probed seconds ago is still alive. Skipping the HEAD here is
			// what makes a quality switch/replay feel instant instead of adding
			// 1–3 seconds of network verification to every request.
			if (urlCache.isFresh(cached)) {
				emitMatch(Object.assign(summaryLog(), {
					source: cached.source,
					platform: cached.platform,
					platformName: PLATFORM_NAMES[cached.platform] || cached.platform,
					quality: deliveredForRequest(cached),
					requestedQuality: quality || null,
					matched: cached.track || null,
					ok: true,
					cached: true,
					fresh: true,
					error: null,
					ms: Date.now() - startedAt,
				}))
				return resultFromCache(cached, deliveredForRequest(cached))
			}
			const probeResult = await probe(cached.url, { deadline })
			if (probeResult.ok) {
				urlCache.markProbed(cached.key)
				emitMatch(Object.assign(summaryLog(), {
					source: cached.source,
					platform: cached.platform,
					platformName: PLATFORM_NAMES[cached.platform] || cached.platform,
					quality: deliveredForRequest(cached),
					requestedQuality: quality || null,
					matched: cached.track || null,
					ok: true,
					cached: true,
					error: null,
					ms: Date.now() - startedAt,
				}))
				return resultFromCache(cached, deliveredForRequest(cached))
			}
			// 极端网络下 probe 失败可能是网络抖动（超时 / DNS 失败），并不代表
			// URL 真失效。此时保留缓存并继续走源搜索；若源搜索也失败，旧 URL
			// 还能作为兜底，避免用户看到「歌曲变灰」。只有明确的 HTTP 失败
			// （4xx/5xx）或加密容器才说明链接本身不可用，可以安全移除。
			const networkFlaky = !probeResult.status || probeResult.status >= 500
			if (networkFlaky) {
				cachedFallback = cached
				attemptsLog.push({
					source: cached.source, platform: cached.platform,
					quality: cached.quality, ok: false,
					error: 'cached-url-probe-flaky: ' + (probeResult.error || probeResult.status),
					cached: true,
				})
			}
			else urlCache.remove(info, quality)
		}
		else urlCache.remove(info, quality)
	}

	// 同一首歌在播放中切换音质：缓存按请求档位分键，exact 查找必然 miss。
	// 这里按歌曲身份找一条实测规格够档的缓存直接交付，切档从 4 秒变成秒级；
	// 规格不够的不复用（母带至少 24bit、无损请求至少完整 FLAC）。
	if (!cached && quality && quality !== 'all') {
		const reuseFloor = minReuseTierFor(quality)
		const reuseCap = maxReuseTierFor(quality)
		const reused = urlCache.best(info, Object.assign({ minSpecTier: reuseFloor, maxSpecTier: reuseCap, requestedQuality: quality }, pinnedPlatformSet ? { platforms: Array.from(pinnedPlatformSet) } : {}))
		if (reused) {
			// 跨档复用只换 key，不篡改缓存里的真实交付档位：回显与后续判定
			// 都按实测 specTier 决定，避免“点母带却缓存了一条 320k”被洗白。
			const deliveredQuality = deliveredForRequest(reused)
			if (urlCache.isFresh(reused)) {
				urlCache.set(info, quality, Object.assign({}, reused))
				emitMatch(Object.assign(summaryLog(), {
					source: reused.source,
					platform: reused.platform,
					platformName: PLATFORM_NAMES[reused.platform] || reused.platform,
					quality: deliveredQuality,
					spec: reused.spec || null,
					requestedQuality: quality,
					degraded: !qualityMeets(deliveredQuality, quality),
					matched: reused.track || null,
					ok: true,
					cached: true,
					fresh: true,
					fallback: 'cross-quality-cache',
					error: null,
					ms: Date.now() - startedAt,
				}))
				schedulePrefetch()
				return resultFromCache(reused, deliveredQuality)
			}
			const probeResult = await probe(reused.url, { deadline })
			if (probeResult.ok) {
				urlCache.markProbed(reused.key)
				urlCache.set(info, quality, Object.assign({}, reused))
				emitMatch(Object.assign(summaryLog(), {
					source: reused.source,
					platform: reused.platform,
					platformName: PLATFORM_NAMES[reused.platform] || reused.platform,
					quality: deliveredQuality,
					spec: reused.spec || null,
					requestedQuality: quality,
					degraded: !qualityMeets(deliveredQuality, quality),
					matched: reused.track || null,
					ok: true,
					cached: true,
					fallback: 'cross-quality-cache',
					error: null,
					ms: Date.now() - startedAt,
				}))
				schedulePrefetch()
				return resultFromCache(reused, deliveredQuality)
			}
			// 网络抖动时保留旧 URL 作兜底，明确 4xx/5xx 才移除。
			if (!probeResult.status || probeResult.status >= 500) cachedFallback = cachedFallback || reused
			else urlCache.removeKey(reused.key)
		}
	}

	const files = resolveSourceFiles()
	if (!files.length) {
		const error = '没有可用音源，请先在管理台导入音源脚本'
		emitMatch(Object.assign(summaryLog(), {
			source: null, platform: null, quality: null, ok: false, error,
			ms: Date.now() - startedAt,
		}))
		return Promise.reject(new Error(error))
	}

	const sourceList = files.map(file => sourceContext(file, capabilities[path.basename(file)]))
	// 路由硬约束：第一列必须就是客户端点名的档位。任何“c51 优化”
	// “lossless 升 master”之类的旁路都不能插到前面；这里再做一次
	// 归一化校验，发现不一致就把目标档位插回首位并留下错误日志。
	let qualityList = routing.qualityList(quality, qualityLadder(quality))
	const firstStage = qualityList[0]
	if (isRetiredQuality(quality)) {
		// 已退役档位（sky/vivid）没有任何音源能声明：不再把它插回首位，
		// 直接从最高可达档位开始。日志保留一条，便于确认“客户端还在点”的请求。
		console.warn('[routing-retired] requested quality retired', JSON.stringify({
			requested: quality, ladder: qualityList,
		}))
	}
	else if (firstStage && toStandardQuality(firstStage) !== toStandardQuality(quality)) {
		console.error('[routing-guard] first stage mismatch', JSON.stringify({
			requested: quality, firstStage, ladder: qualityList,
		}))
		qualityList = [quality].concat(qualityList)
	}
	// Platform order is the configured order. There is no platform health
	// ranking, no user-level fetch strategy and no per-platform priority.
	const platformOrder = platforms

	// Route order is quality-first, then capability, then runtime health:
	// - quality stages: requested quality -> lower fallbacks;
	// - inside a stage: sources that declare the quality before sources that do not;
	// - no source is privileged as "current/default"; all sources compete equally.
	// - inside a source: platforms that declare the quality before the rest.
	const declaredQualitysOf = (context, platform) => {
		const platforms = context.capabilities && context.capabilities.platforms
		// 能力信息整体未知（老脚本或尚未解析）：交给最后一档兜底。
		if (!platforms || typeof platforms !== 'object' || !Object.keys(platforms).length) return null
		const info = platforms[platform]
		// 能力表已明确列出支持平台但没有这个平台：直接判不支持，
		// 不能因为“最后一档允许兜底”就把不支持该平台的格子也放进候选。
		if (!info) return []
		// 显式声明了动作列表但没有 musicUrl：这个平台不能取链，不应当作可用单元格。
		if (info.supportsMusicUrl === false) return []
		const declared = info.qualitys
		return Array.isArray(declared) && declared.length ? declared : null
	}
	const supportTierOf = (context, platform, targetQuality) => {
		const declared = declaredQualitysOf(context, platform)
		if (!declared) return null
		// 精确声明目标档位的源必须排在同族低档源前面；否则只声明
		// flac24bit 的源会在 hires 阶段先返回，真正的 Hi-Res 源
		// 永远没有机会被试到。
		const target = toStandardQuality(targetQuality)
		if (declared.some(quality => toStandardQuality(quality) === target)) return 0
		return resolveQuality(declared, targetQuality) ? 1 : 2
	}
	let candidates = planRoutes({
		qualityList,
		sourceList,
		platforms,
		supportOf: supportTierOf,
		// 已剔除的单元格（测试不支持/失败/降级，或真实请求失败写入账本的格）
		// 不再参与取链，连候选名额都不占；到期/测试通过/探测成功后自动恢复。
		isBlocked: (sourceName, platform, targetQuality) => qualityHealth.isExcluded(sourceName, platform, targetQuality),
	})
	if (appConfig.switch.debug) {
		const summary = candidates.slice(0, 6).map(item => `${item.source.name}/${item.platform}/${item.quality}(t${item.capabilityTier})`).join(' > ')
		console.log(`[route] quality=${quality} route=${summary}`)
	}

	// 空列清理（硬约束）：只保留“至少有一个单元格的声明能真正探到该档”的音质
	// 档位。声明 flac 的源不应该进 hires/flac24bit 列空跑（每次 skip 也拖时间），
	// 声明 hires 的源也不该进 flac24bit 列；未知能力的旧脚本只保留最后一档兜底。
	// 最后一档永远保留，作为跨族兜底。
	const stageHasCandidate = stage => {
		for (const source of sourceList) {
			for (const platform of platforms) {
				if (qualityHealth.isExcluded(source.name, platform, stage)) continue
				const declared = declaredQualitysOf(source, platform)
				if (declared === null) continue
				if (!declared || !declared.length) continue
				if (resolveQuality(declared, stage) || probeQualityForStage(declared, stage)) return true
			}
		}
		return false
	}
	const lastStage = qualityList[qualityList.length - 1]
	const deadStages = qualityList.filter((item, index) =>
		index < qualityList.length - 1 && !stageHasCandidate(item))
	if (deadStages.length) {
		qualityList = qualityList.filter((item, index) =>
			index === qualityList.length - 1 || stageHasCandidate(item))
		console.log('[route-prune] dropped empty stages', JSON.stringify({
			requested: quality, dropped: deadStages, ladder: qualityList,
		}))
	}
	if (!qualityList.length) qualityList = [quality]

	// 只有最后一个音质档位允许“跨档兜底”；高音质档位必须严格匹配，
	// 否则只支持 320k 的源会在 hires 阶段提前成功，真正的 Hi-Res 源就没机会了。
	const terminalQuality = qualityList[qualityList.length - 1]

	// 同一音质（列）内：失败过的单元格排到后面，其余按“最近成功优先、再保持
	// 原顺位”排。失败只用失败时间决定列尾顺序，不能被历史成功记录插回前面。
	// 下一次请求失败格仍然参与取链，只是靠后尝试。
	const qualityIndex = new Map(qualityList.map((item, i) => [item, i]))
	const defaultOrder = new Map(candidates.map((item, i) => [item, i]))
	const preferredByQuality = new Map()
	for (const stageQuality of qualityList) {
		preferredByQuality.set(stageQuality, qualityMemory.recallSong(info, stageQuality))
	}
	const sourceKeyOf = context => path.basename(String((context && context.file) || ''))
	const isPreferredCell = candidate => {
		const preferred = preferredByQuality.get(candidate.quality)
		return Boolean(preferred && sourceKeyOf(candidate.source) === preferred.sourceFile
			&& candidate.platform === preferred.platform
			&& qualityMeets(preferred.quality, candidate.quality))
	}
	const lastSuccessCache = new Map()
	const lastSuccessQualitiesOf = quality => {
		if (quality === 'master') return ['master', 'jymaster']
		if (quality === 'jymaster') return ['jymaster', 'master']
		return [quality]
	}
	const lastSuccessAtOf = candidate => {
		const key = `${candidate.source.name}|${candidate.platform}|${candidate.quality}`
		if (lastSuccessCache.has(key)) return lastSuccessCache.get(key)
		let at = 0
		for (const quality of lastSuccessQualitiesOf(candidate.quality)) {
			const entry = qualityHealth.getEntry(candidate.source.name, candidate.platform, quality)
			at = Math.max(at, entry ? Number(entry.lastSuccessAt) || 0 : 0)
		}
		lastSuccessCache.set(key, at)
		return at
	}
	candidates.sort((a, b) => {
		const qa = qualityIndex.has(a.quality) ? qualityIndex.get(a.quality) : 0
		const qb = qualityIndex.has(b.quality) ? qualityIndex.get(b.quality) : 0
		if (qa !== qb) return qa - qb
		const fa = qualityHealth.cellFailureRank(a.quality, a.source.name, a.platform)
		const fb = qualityHealth.cellFailureRank(b.quality, b.source.name, b.platform)
		const failedA = fa > 0 ? 1 : 0
		const failedB = fb > 0 ? 1 : 0
		if (failedA !== failedB) return failedA - failedB
		if (failedA) {
			if (fa !== fb) return fa - fb
			return defaultOrder.get(a) - defaultOrder.get(b)
		}
		const prefA = isPreferredCell(a) ? 1 : 0
		const prefB = isPreferredCell(b) ? 1 : 0
		if (prefA !== prefB) return prefB - prefA
		const sa = lastSuccessAtOf(a)
		const sb = lastSuccessAtOf(b)
		if (sa !== sb) return sb - sa
		return defaultOrder.get(a) - defaultOrder.get(b)
	})

	// Search once per platform and reuse the ranked candidate versions across
	// qualities. Progressive keywords cover decorated titles and long co-artist
	// lists; multiple candidates cover remasters/live versions whose url may
	// still be valid when the studio version's is gone.
	const maxCandidates = appConfig.switch.candidates
	const searchCache = new Map()
	const candidatesOf = platform => {
		if (searchCache.has(platform)) return searchCache.get(platform)
		const entry = (async () => {
			if (platform === 'wy') {
				if (!info.id) return []
				return [{
					source: 'wy',
					id: info.id,
					songmid: info.id,
					name: info.name,
					singer: singerOf(info),
					albumName: info.album && info.album.name,
					interval: Math.round((info.duration || 0) / 1000),
				}]
			}
			const searcher = searchers[platform]
			if (!searcher) return []
			for (const keyword of queryVariants(info)) {
				if (Date.now() >= deadline) break
				try {
					const timeout = Math.min(appConfig.switch.requestTimeoutMs, Math.max(0, deadline - Date.now()))
					const list = await withTimeout(Promise.resolve(searcher(keyword, 1, 60)), timeout, '音源搜索')
					const picked = pickCandidates(list, info, maxCandidates)
					if (picked.length) {
						if (appConfig.switch.debug) {
							console.log(`[search] ${platform} "${keyword}" -> ${picked.length} 个候选`)
						}
						return picked
					}
				}
				catch (error) {
					if (appConfig.switch.debug) {
						console.log(`[search] ${platform} "${keyword}" failed: ${(error && error.message) || error}`)
					}
				}
			}
			return []
		})()
		searchCache.set(platform, entry)
		return entry
	}

	const tried = new Map(sourceList.map(context => [context.file, new Set()]))
	// 每个 source×platform×quality 单元格在一次请求里只打一次：整列扫完即止，
	// 不重复打同一个格子，避免同一列被重试拖到全局超时。
	const attemptedCells = new Set()
	const resolutionRetries = new Set()
	const missNotes = new Map()
	let attempts = 0
	// 全局尝试预算：无论并行到哪一列，总 source×platform×quality 调用次数都
	// 不能超过 maxAttempts（测试用 2 验证过；以前 3 个源×多列会放大到 6 次）。
	const maxAttempts = Math.max(1, appConfig.switch.maxAttempts)
	// 严格按音质列推进：一列必须把所有可用单元格都试完，全部失败才降档。
	// 不设列级时间片、不按失败数提前关列——只有全局请求预算能终止整次取链。

	// One candidate attempt with all bookkeeping. 失败只影响列尾顺序，不在路由
	// 阶段跳过任何支持的单元格；同一个单元格在一次请求内只尝试一次。
	const attemptOne = async (candidate, aborted) => {
		const context = candidate.source
		const platform = candidate.platform
		const canceled = () => Boolean(aborted && aborted())
		if (canceled()) return { skipped: true, canceled: true }
		attempts += 1
		context.attempts += 1
		context.platformTries.set(platform, (context.platformTries.get(platform) || 0) + 1)
		const attemptStartedAt = Date.now()
		if (!context.firstAttemptAt) context.firstAttemptAt = attemptStartedAt
		const recordFailure = (error, ms, probeResult, quality) => {
			const detail = { error, ms, status: probeResult && probeResult.status, reason: 'request', by: 'request' }
			runtimeHealth.recordFailure(context.name, detail)
			markQualityFailure(context.name, platform, quality || candidate.quality, detail)
		}
		try {
			if (appConfig.switch.debug) {
				console.log(`[switch] ${context.name} | ${platform} | ${candidate.quality}`)
			}
			let result = await attempt(
				context,
				platform,
				candidate.quality,
				info,
				() => candidatesOf(platform),
				tried.get(context.file),
				deadline,
				{ allowFallback: candidate.quality === terminalQuality, minQuality: null, targetQuality, priority: traceInfo.priority || (interactive ? 'high' : 'low') },
			)
			if (canceled()) return { skipped: true, canceled: true }
			// 高标签失败但拿到了 24bit 实测证据时，允许向下探一次 24bit 档
			// （例如只给 24bit/44.1kHz，就改用 flac24bit 再取一次）。
			// 没有 probe 证据的失败绝不降档重试，避免把真 MP3 当成 24bit 重试。
			if (!result.url && !result.skip && result.probe) {
				const measured = specTierOf(result.probe)
				const retryKey = `${context.name}|${platform}|${candidate.quality}`
				if (measured === 'flac24bit' && rankOf(candidate.quality) > rankOf(measured)
					&& !resolutionRetries.has(retryKey)) {
					resolutionRetries.add(retryKey)
					result = await attempt(
						context,
						platform,
						measured,
						info,
						() => candidatesOf(platform),
						tried.get(context.file),
						deadline,
						{ allowFallback: false, minQuality: null, targetQuality, priority: traceInfo.priority || (interactive ? 'high' : 'low'), forcedQuality: measured },
					)
					if (canceled()) return { skipped: true, canceled: true }
				}
			}
			const attemptMs = Date.now() - attemptStartedAt
			if (appConfig.switch.debug) {
				console.log(`   -> ${result.skip ? (result.miss ? 'no-candidate' : 'skip') : (result.url ? 'ok' : (result.error || 'fail'))}`)
			}
			if (result.skip) {
				if (result.miss) missNotes.set(platform, '未找到匹配歌曲')
				else {
					attempts = Math.max(0, attempts - 1)
					context.attempts = Math.max(0, context.attempts - 1)
					const remainingTries = (context.platformTries.get(platform) || 1) - 1
					if (remainingTries > 0) context.platformTries.set(platform, remainingTries)
					else context.platformTries.delete(platform)
				}
				return { skipped: true }
			}
			const usedPlatform = result.platform || platform
			const deliveredQuality = result.quality || candidate.quality
			attemptsLog.push({
				source: context.name,
				platform: usedPlatform,
				quality: deliveredQuality,
				// FLAC 实测规格（16bit/44.1kHz 之类）：交付档位按客户端点名档位
				// 回显，这里保留真实测量值供后台核对。
				spec: result.spec || null,
				ok: Boolean(result.url),
				error: result.url ? null : (result.error || '取链失败'),
				ms: attemptMs,
				probe: result.probe || null,
				url: result.url || null,
			})
			if (result.url) {
				context.succeeded = true
				// 当前列请求高档却只拿到低档文件：低档本身记成功（可缓存/兜底），
				// 但当前列这一格并未命中，要排到当前列列尾，不能一直占前排。
				const metColumn = !candidate.quality || !deliveredQuality
					|| qualityMeets(deliveredQuality, candidate.quality)
				if (!metColumn) {
					qualityHealth.bumpCell(candidate.quality, context.name, platform)
					markQualityFailure(context.name, platform, candidate.quality, {
						error: `实际档位 ${deliveredQuality} 低于当前列 ${candidate.quality}`,
						ms: attemptMs,
						probe: result.probe || null,
						reason: 'degraded',
						by: 'request',
					})
				}
				markQualitySuccess(context.name, platform, deliveredQuality)
				// 请求 master 的源可能回显 jymaster（同属母带档位）：当前列的
				// 单元格同样算成功，成功时间与失败清除都要落到当前列键上。
				if (metColumn && candidate.quality && candidate.quality !== deliveredQuality) {
					markQualitySuccess(context.name, platform, candidate.quality)
				}
				runtimeHealth.recordSuccess(context.name, { ms: attemptMs })
				qualityMemory.recordSuccess(context.file, usedPlatform, deliveredQuality, {
					ms: attemptMs,
					tier: result.specTier || deliveredQuality,
				})
				urlCache.set(info, quality, {
					url: result.url,
					source: context.name,
					sourceFile: context.file,
					platform: usedPlatform,
					quality: deliveredQuality,
					// 实测规格与规格档位：供同歌跨档位复用与后台核对。
					spec: result.spec || null,
					specTier: result.specTier || null,
					track: result.track || null,
					probe: result.probe || null,
					codec: result.codec || null,
					type: result.type || '',
					size: Number(result.size) || 0,
					br: Number(result.br) || null,
					sampleRate: Number(result.sampleRate) || null,
					bitsPerSample: Number(result.bitsPerSample) || null,
					channels: Number(result.channels) || null,
				})
				return {
					url: result.url,
					source: context.name,
					sourceFile: context.file,
					platform: usedPlatform,
					quality: deliveredQuality,
					spec: result.spec || null,
					specTier: result.specTier || null,
					track: result.track || null,
					probe: result.probe || null,
					codec: result.codec || null,
					type: result.type || '',
					size: Number(result.size) || 0,
					br: Number(result.br) || null,
					sampleRate: Number(result.sampleRate) || null,
					bitsPerSample: Number(result.bitsPerSample) || null,
					channels: Number(result.channels) || null,
					ms: Date.now() - startedAt,
				}
			}
			context.lastError = result.error || '取链失败'
			qualityMemory.recordFailure(context.file, platform, deliveredQuality, { ms: attemptMs })
			recordFailure(context.lastError, attemptMs, result.probe, deliveredQuality)
			return { failed: true }
		}
		catch (error) {
			if (canceled()) return { skipped: true, canceled: true }
			const attemptMs = Date.now() - attemptStartedAt
			const message = String((error && (error.message || error)) || '取链异常')
			context.lastError = message
			attemptsLog.push({
				source: context.name,
				platform,
				quality: candidate.quality,
				ok: false,
				error: message,
				ms: attemptMs,
				probe: null,
				url: null,
			})
			recordFailure(message, attemptMs)
			qualityMemory.recordFailure(context.file, platform, candidate.quality, { ms: attemptMs })
			if (appConfig.switch.debug) console.log('   -> throw', message)
			if (!context.instance || context.instance.loaded === false) {
				const key = `${context.file}:`
				for (const cacheKey of Array.from(runtimeCache.keys())) {
					if (cacheKey.startsWith(key)) runtimeCache.delete(cacheKey)
				}
			}
			return { failed: true }
		}
	}

	// Continuous scheduling across quality stages. Lower stages may run in
	// parallel, but their winners stay behind the quality barrier until every
	// earlier stage is decided. Candidate/rung/global timers release slow work.
	const slots = Math.max(1, appConfig.switch.slots)
	// 同一音质列内的并发上限（hedge=1 表示严格串行，避免一列里同时打出
	// 4～6 个请求把慢源和风控一起拖死）。总并发仍受 slots 限制。
	const hedge = Math.max(1, appConfig.switch.hedge)
	// 交互切档时第二个候选不是立刻并发，而是等第一个候选慢到一定时间后再
	// 补发（延迟并发），既能把慢源等待压下来，又不会让快请求翻倍打上游。
	const hedgeDelayMs = interactive ? Math.max(0, Number(appConfig.switch.hedgeDelayMs) || 0) : 0
	const candidateBudget = appConfig.switch.candidateBudgetMs
	const perSourceInflight = Math.max(1, appConfig.switch.sourceInflight)
	const sourceInflight = new Map()
	// QQ 音乐接口对并发很敏感：同一时刻多个 tx 单元格一起取链，经常
	// 全部卡到候选超时，单独测同一个源却 200ms 就返回。给平台加一个
	// 并发闸门，tx 只放 1 路，其它平台仍按原并发跑。
	const perPlatformInflight = Math.max(1, appConfig.switch.platformInflight || 2)
	const platformInflight = new Map()
	const platformCapOf = candidate => candidate.platform === 'tx' ? 1 : perPlatformInflight
	const perCellInflight = Math.max(1, appConfig.switch.cellInflight)
	const cellInflight = new Map()
	const cellKeyOf = candidate => `${candidate.source.name}|${candidate.platform}|${candidate.quality}`
	// 只有声明/支持当前档位的单元格才会进入该档位候选；不支持档位的格子
	// 在规划阶段就排除，不能占用候选名额，也不能让当前列没试完就提前降级。
	const supportsStageQuality = (candidate, stageQuality) => {
		if (stageQuality === terminalQuality) return true
		const declared = declaredQualitysOf(candidate.source, candidate.platform)
		return Boolean(resolveQuality(declared, stageQuality) || probeQualityForStage(declared, stageQuality))
	}
	const stages = Array.from(new Set(qualityList)).map((quality, order) => {
		const picked = candidates.filter(candidate => {
			if (candidate.quality !== quality) return false
			return supportsStageQuality(candidate, quality)
		})
		return {
			quality,
			order,
			candidates: picked,
			cursor: 0,
			pending: [],
			inflight: 0,
			closed: false,
			settled: false,
			lastLaunchAt: 0,
		}
	})
	const outcomes = []
	const settleWaiters = []
	const active = new Map()
	let inflight = 0
	let globallyDone = false
	let winner = null
	// 不满足目标档位的赢家先作为“兜底候选”留着：等当前档位列所有单元格
	// 都尝试结束且没拿到目标档位后，再按实测档位交付；在此之前绝不提前降档。
	let fallbackWinner = null
	let bestFallbackAt = 0
	const resultRank = result => rankOf(result && result.quality)
	const meetsTarget = result => !targetQuality || qualityMeets(result && result.quality, targetQuality)

	const wakeAll = () => {
		while (settleWaiters.length) {
			const resolve = settleWaiters.shift()
			try { resolve() } catch (error) { swallow('provider/lx/index.js#3', error) }
		}
	}
	const waitSettle = () => new Promise(resolve => { settleWaiters.push(resolve) })
	const firstUnsettled = () => stages.find(stage => !stage.settled) || null

	const settleStages = () => {
		for (const stage of stages) {
			if (stage.settled) continue
			if (stage.cursor >= stage.candidates.length && !stage.pending.length && !stage.inflight) {
				stage.settled = true
			}
		}
	}

	const closeStage = stage => {
		stage.closed = true
		stage.cursor = stage.candidates.length
		stage.pending.length = 0
	}

	const activeForStage = stage => {
		const files = new Set()
		const platforms = new Set()
		for (const entry of active.values()) {
			if (entry.stage !== stage) continue
			files.add(entry.candidate.source.file)
			platforms.add(entry.candidate.platform)
		}
		return { files, platforms }
	}

	const takeNext = (stage, avoid) => {
		// 本列只按“单元格”推进：同一格一次请求只尝试一次，不按平台/音源配额
		// 提前淘汰。失败会在 drain 里 bump 到列尾，下一次请求自然换别的格子。
		const permitted = candidate => {
			const context = candidate.source
			// 严格按列：本列的候选必须“真的可能产出这一档”。跨族声明（flac 源
			// 进 hires 列、hires 源进 flac24bit 列）在规划期就剔除，不能把
			// mock/真实音源的 attempt 白白调用一次再靠 skip 兜底。
			if (candidate.quality !== terminalQuality) {
				const declared = declaredQualitysOf(context, candidate.platform)
				if (!declared || !declared.length) return false
				if (!resolveQuality(declared, candidate.quality)
					&& !probeQualityForStage(declared, candidate.quality)) return false
			}
			else {
				// 最后一档允许能力未知的旧脚本兜底，但明确不支持该平台的
				// 格子仍要剔除，避免同音源在不支持的平台上空跑一次。
				const declared = declaredQualitysOf(context, candidate.platform)
				if (Array.isArray(declared) && declared.length === 0) return false
			}
			return !attemptedCells.has(cellKeyOf(candidate))
		}
		// Temporarily unavailable: the source or cell already has its allowed
		// number of in-flight attempts. These candidates must be kept and retried
		// on a later tick; dropping them here burns the rest of the quality stage
		// and prevents all lower fallback stages from ever running.
		const slotFree = candidate => {
			const context = candidate.source
			return (sourceInflight.get(context.file) || 0) < perSourceInflight
				&& (platformInflight.get(candidate.platform) || 0) < platformCapOf(candidate)
				&& (cellInflight.get(cellKeyOf(candidate)) || 0) < perCellInflight
		}
		const eligible = candidate => permitted(candidate) && slotFree(candidate)
		const claim = candidate => {
			attemptedCells.add(cellKeyOf(candidate))
			return candidate
		}
		// Delayed hedge: prefer the next candidate from a different source and
		// platform so the second request diversifies upstream risk instead of
		// hitting the same source/platform that is already slow. If no fully
		// distinct cell exists, fall back to a different source or platform.
		if (avoid && avoid.files.size) {
			const distinct = candidate => !avoid.files.has(candidate.source.file)
				&& !avoid.platforms.has(candidate.platform)
			const partial = candidate => !avoid.files.has(candidate.source.file)
				|| !avoid.platforms.has(candidate.platform)
			for (const predicate of [distinct, partial]) {
				for (let i = 0; i < stage.pending.length; i += 1) {
					const candidate = stage.pending[i]
					if (!permitted(candidate)) {
						stage.pending.splice(i, 1)
						i -= 1
						continue
					}
					if (eligible(candidate) && predicate(candidate)) {
						stage.pending.splice(i, 1)
						return claim(candidate)
					}
				}
				for (let i = stage.cursor; i < stage.candidates.length; i += 1) {
					const candidate = stage.candidates[i]
					if (eligible(candidate) && predicate(candidate)) {
						stage.candidates.splice(i, 1)
						return claim(candidate)
					}
				}
			}
		}
		// Deferred candidates first, so a previously busy source/cell is not
		// starved by newly scanned candidates.
		for (let i = 0; i < stage.pending.length; i += 1) {
			const candidate = stage.pending[i]
			if (eligible(candidate)) {
				stage.pending.splice(i, 1)
				return claim(candidate)
			}
			if (!permitted(candidate)) {
				stage.pending.splice(i, 1)
				i -= 1
			}
		}
		while (stage.cursor < stage.candidates.length) {
			const candidate = stage.candidates[stage.cursor]
			stage.cursor += 1
			if (eligible(candidate)) return claim(candidate)
			if (permitted(candidate)) stage.pending.push(candidate)
		}
		return null
	}

	const recordTimeout = (candidate, reservation, ms) => {
		const error = '候选超时'
		runtimeHealth.recordFailure(candidate.source.name, { ms, error })
		markQualityFailure(candidate.source.name, candidate.platform, candidate.quality, { ms, error, reason: 'request', by: 'request' })
		qualityMemory.recordFailure(candidate.source.file, candidate.platform, candidate.quality, { ms })
		attemptsLog.push({
			source: candidate.source.name,
			platform: candidate.platform,
			quality: candidate.quality,
			ok: false,
			error,
			ms,
			probe: null,
			url: null,
		})
	}

	const launch = (candidate, stage) => {
		const context = candidate.source
		const reservation = { timeout: null }
		const key = context.file
		let released = false
		let physicalDone = false
		let timer = null
		inflight += 1
		stage.inflight += 1
		stage.lastLaunchAt = Date.now()
		active.set(reservation, { candidate, stage })
		sourceInflight.set(key, (sourceInflight.get(key) || 0) + 1)
		const platformKey = candidate.platform
		platformInflight.set(platformKey, (platformInflight.get(platformKey) || 0) + 1)
		const cellKey = cellKeyOf(candidate)
		cellInflight.set(cellKey, (cellInflight.get(cellKey) || 0) + 1)
		const finishPhysical = () => {
			if (physicalDone) return
			physicalDone = true
			const left = (sourceInflight.get(key) || 1) - 1
			if (left > 0) sourceInflight.set(key, left)
			else sourceInflight.delete(key)
			const platformLeft = (platformInflight.get(platformKey) || 1) - 1
			if (platformLeft > 0) platformInflight.set(platformKey, platformLeft)
			else platformInflight.delete(platformKey)
			const cellLeft = (cellInflight.get(cellKey) || 1) - 1
			if (cellLeft > 0) cellInflight.set(cellKey, cellLeft)
			else cellInflight.delete(cellKey)
			wakeAll()
		}
		const release = outcome => {
			if (released) return
			released = true
			// 逻辑上超时/被赢家取消时，物理请求可能还挂在音源里（有的源
			// 搜索要十几秒）。如果不立刻归还 source/platform/cell 槽位，
			// 这些慢请求会把并发槽全部占死，后续单元格只能排队，整列 20 秒
			// 也扫不完。物理完成时 finishPhysical 有幂等保护，不会重复归还。
			finishPhysical()
			clearTimeout(timer)
			active.delete(reservation)
			inflight -= 1
			stage.inflight -= 1
			outcomes.push(Object.assign({ candidate, stage, reservation }, outcome))
			wakeAll()
		}
		const timeout = () => {
			if (released) return
			const ms = Math.max(0, Date.now() - (reservation.startedAt || Date.now()))
			recordTimeout(candidate, reservation, ms)
			release({ kind: 'timeout' })
		}
		reservation.startedAt = Date.now()
		reservation.timeout = timeout
		reservation.cancel = () => release({ kind: 'canceled' })
		const attemptBudget = ['jymaster', 'master', 'hires', 'atmos', 'atmos_plus', 'flac24bit'].includes(candidate.quality)
			? Math.min(candidateBudget, (candidate.quality === 'atmos' || candidate.quality === 'atmos_plus') ? 3500 : 2000)
			: candidateBudget
		const timeoutMs = Math.max(0, Math.min(attemptBudget, deadline - Date.now()))
		timer = setTimeout(timeout, timeoutMs)
		attemptOne(candidate, () => globallyDone || released)
			.then(result => {
				finishPhysical()
				if (result && result.url) return release({ kind: 'winner', result })
				if (result && result.failed) return release({ kind: 'failed', result })
				release({ kind: 'skipped', result })
			})
			.catch(() => {
				finishPhysical()
				release({ kind: 'failed', result: null })
			})
		return true
	}

	const acceptWinner = result => {
		winner = result
		globallyDone = true
		fallbackWinner = null
		// Cancel logical timers without recording failures for requests that lost
		// the race. Their late physical completions cannot write health/cache.
		for (const reservation of Array.from(active.keys())) reservation.cancel()
		wakeAll()
	}

	const drain = () => {
		let targetWinner = null
		while (outcomes.length) {
			const outcome = outcomes.shift()
			if (outcome.kind === 'failed' || outcome.kind === 'timeout') {
				// 这个单元格这次没取到：把它挪到该音质列的最后，下次请求先试别人。
				qualityHealth.bumpCell(outcome.stage.quality, outcome.candidate.source.name, outcome.candidate.platform)
				continue
			}
			if (outcome.kind !== 'winner' || winner) continue
			// 命中目标档位：不管来自哪个阶梯，立即算赢。
			if (meetsTarget(outcome.result)) {
				if (!targetWinner || resultRank(outcome.result) > resultRank(targetWinner.result)) targetWinner = outcome
				continue
			}
			// 不满足目标：只留作兜底，挑实测档位最高的；同档取更早的阶梯。
			const rank = resultRank(outcome.result)
			const best = fallbackWinner && resultRank(fallbackWinner.result)
			if (!fallbackWinner || rank > best || (rank === best && outcome.stage.order < fallbackWinner.stage.order)) {
				fallbackWinner = outcome
				bestFallbackAt = Date.now()
			}
		}
		settleStages()
		if (!winner && targetWinner) acceptWinner(targetWinner.result)
		else if (!winner && fallbackWinner) {
			// 严格按列：拿到低档兜底文件只能先存着，必须等它所在档位及之前
			// 所有档位列都完全尝试结束，才允许交付并降档。
			const higherUnsettled = stages.some(stage =>
				stage.order <= fallbackWinner.stage.order && !stage.settled && !stage.closed)
			const laterBestRank = stages.reduce((best, stage) => {
				if (stage.order <= fallbackWinner.stage.order || stage.settled || stage.closed) return best
				return Math.max(best, rankOf(stage.quality))
			}, -Infinity)
			const rank = resultRank(fallbackWinner.result)
			if (!higherUnsettled && rank >= laterBestRank) acceptWinner(fallbackWinner.result)
		}
	}

	// Warm searches and source instances within the same absolute deadline.
	if (appConfig.switch.searchWarm) {
		for (const platform of platformOrder) candidatesOf(platform).catch(() => {})
	}
	for (const context of sourceList.slice(0, Math.min(4, sourceList.length))) ensureReady(context, { deadline }).catch(() => {})

	while (!winner) {
		drain()
		if (winner) break
		if (Date.now() >= deadline) {
			globallyDone = true
			for (const reservation of Array.from(active.keys())) reservation.timeout()
			drain()
			for (const stage of stages) stage.settled = true
			if (fallbackWinner) acceptWinner(fallbackWinner.result)
			break
		}
		// 严格按“列”推进：当前列必须把所有候选都试完（或确认无可用候选），
		// 全部取不到才进入下一列；只有全局 deadline 能终止整次取链。
		let currentStage = null
		for (const stage of stages) {
			if (!stage.settled && !stage.closed) { currentStage = stage; break }
		}
		if (!currentStage) break
		// 这一列已经扫完候选、没有在途、也没有待重试：整列结束，进入下一列。
		const exhausted = currentStage.cursor >= currentStage.candidates.length
			&& currentStage.pending.length === 0
			&& currentStage.inflight === 0
		if (exhausted) {
			closeStage(currentStage)
			settleStages()
			// 列内全部失败：继续由 drain 判断是否允许交付低档兜底或进入下一列。
			// 这里不能无条件接受 fallbackWinner，否则本列拿到较低音质结果时
			// 会跳过下一档整列（例如母带列拿到普通 flac 后跳过 Hi-Res 列）。
			continue
		}
		while (inflight < slots && currentStage.inflight < Math.min(slots, hedge)
			&& attempts < maxAttempts && Date.now() < deadline) {
			// 已有一个候选在途时，只有等过 hedgeDelayMs 才补发第二个；
			// 若第一个候选很快失败，inflight 归零后会立即启动下一个，不受延迟限制。
			if (currentStage.inflight > 0 && hedgeDelayMs > 0
				&& Date.now() - Number(currentStage.lastLaunchAt || 0) < hedgeDelayMs) break
			const avoid = currentStage.inflight > 0 ? activeForStage(currentStage) : null
			const candidate = takeNext(currentStage, avoid)
			if (!candidate) break
			if (!launch(candidate, currentStage)) break
		}
		drain()
		if (winner) break
		// 总尝试预算用尽：不再启动任何列，按失败结束；把剩余列标记为已关，
		// 避免 while 循环空转到 deadline。
		// 总尝试预算用尽：必须等所有在途请求落定再收尾。attempts 在发起时
		// 同步 +1，若这里直接 break，会把刚发出、马上就能返回的文件丢掉，
		// 客户端表现为“明明有 url 却提示 no playable url”。
		if (!winner && attempts >= maxAttempts && inflight === 0) {
			for (const stage of stages) closeStage(stage)
			settleStages()
			// 预算刚好用尽时可能已经拿到一条低于目标的可用文件（例如只声明
			// flac 的源在 hires 请求下只试了一次）。先让 drain 处理这条兜底，
			// 有 winner 就正常返回，不能因为计数器归零把已取到的文件扔掉。
			drain()
			if (winner) break
			break
		}
		settleStages()
		if (stages.every(stage => stage.settled)) break
		await Promise.race([waitSettle(), new Promise(resolve => setTimeout(resolve, 100))])
	}

	if (winner) {
		flushQualityFailures()
		// 标记"实际交付档位是否满足请求档位"：跨档降级（hires 请求拿到
		// flac、hires 请求拿到普通 flac）不再伪装成完全成功，日志与 UI
		// 能据此提示用户，而不是让客户端静默停在错误档位。
		const degraded = Boolean(targetQuality && winner.quality
			&& !qualityMeets(winner.quality, targetQuality))
		emitMatch(Object.assign(summaryLog(), {
			source: winner.source,
			platform: winner.platform,
			platformName: PLATFORM_NAMES[winner.platform] || winner.platform,
			quality: winner.quality,
			// 实测规格：交付档位按客户端点名档位回显，位深/采样率真实值记在这里。
			spec: winner.spec || null,
			requestedQuality: quality || null,
			degraded,
			matched: winner.track || null,
			ok: true,
			error: null,
			ms: winner.ms,
		}))
		qualityMemory.rememberSong(info, quality, winner)
		schedulePrefetch()
		return winner
	}

	// 所有音源都失败，但之前缓存的 URL 只是被网络抖动误判：作为兜底返回，
	// 避免客户端把这首歌画成灰色。标记 degraded 以便日志能区分来源。
	if (cachedFallback) {
		flushQualityFailures()
		emitMatch(Object.assign(summaryLog(), {
			source: cachedFallback.source,
			platform: cachedFallback.platform,
			platformName: PLATFORM_NAMES[cachedFallback.platform] || cachedFallback.platform,
			quality: deliveredForRequest(cachedFallback),
			requestedQuality: quality || null,
			degraded: true,
			matched: cachedFallback.track || null,
			ok: true,
			cached: true,
			fallback: 'cached-url-probe-flaky',
			error: null,
			ms: Date.now() - startedAt,
		}))
		return Object.assign(resultFromCache(cachedFallback, deliveredForRequest(cachedFallback)), {
			fallback: 'cached-url-probe-flaky',
		})
	}

	globallyDone = true
	flushQualityFailures()

	const missText = missNotes.size
		? '；' + Array.from(missNotes.entries()).map(([platform, reason]) => `${platform} ${reason}`).join('，')
		: ''
	const error = `lx source: no playable url after ${attempts} attempts${missText}`
	emitMatch(Object.assign(summaryLog(), {
		source: null, platform: null, quality: null, ok: false, error,
		ms: Date.now() - startedAt,
	}))
	return Promise.reject(new Error(error))
}

// 启动后只预热少量“最近可用”的音源，不再把 44 个脚本在几秒内全部拉起来。
// 旧实现每 120ms 初始化一个音源，正好撞上客户端启动：脚本解析、签名计算和
// 上游初始化一起抢占事件循环，歌单和代理测试都表现为无响应。其余音源在
// 第一次真正用到时按需加载（attempt.js 会顺手把能力表补上）。
const preheatSources = () => {
	try {
		const files = resolveSourceFiles()
		if (!files.length) return
		const raw = Number(process.env.LX_PREHEAT_SOURCES)
		const limit = Number.isFinite(raw) && raw >= 0 ? Math.min(16, Math.trunc(raw)) : 4
		if (!limit) return
		const health = sources.readHealth()
		const withHealth = file => {
			const record = health[path.basename(file)]
			return Boolean(record && record.ok !== false && record.total)
		}
		const picked = files.filter(withHealth)
		const list = picked.concat(files.filter(file => !withHealth(file))).slice(0, limit)
		list.forEach((file, index) => {
			const timer = setTimeout(async() => {
				try {
					// Do not initialize a heavy script while the client is fetching
					// a song/list; wait for a short idle window first.
					await activity.waitIdle(6000, 500)
					const context = sourceContext(file, sources.capabilitiesOf(path.basename(file)))
					await ensureReady(context, { deadline: Date.now() + 15000 })
				}
				catch (error) { swallow('provider/lx/index.js#5', error) }
			}, 1000 + index * 900)
			if (timer && typeof timer.unref === 'function') timer.unref()
		})
	}
	catch (error) { swallow('provider/lx/index.js#6', error) }
}
if (appConfig.switch.searchWarm) setTimeout(preheatSources, 1200)

const check = async (info, trace) => (await resolveCheck(info, trace)).url
const checkDetailed = (info, trace) => resolveCheck(info, trace)

module.exports = {
	check,
	checkDetailed,
	searchers,
	pickItem,
	pickCandidates,
	pickForKeyword,
	queryVariants,
	config,
	musicInfoFor,
	resolveQuality,
	bestQuality,
	toStandardQuality,
	resolveSourceFile,
	resolveSourceFiles,
	qualityLadder,
	PLATFORM_NAMES,
}
