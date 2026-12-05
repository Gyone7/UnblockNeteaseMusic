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
const { qualityLadder, resolveQuality, bestQuality, toStandardQuality, musicInfoFor, qualitySatisfies, qualityMeets, rankOf, isRetiredQuality, minReuseTierFor, maxReuseTierFor } = require('./quality')
const { resolveSourceFile, resolveSourceFiles, runtimeCache } = require('./source-runtime')
const { probe } = require('./probe')
const { sourceContext, attempt, ensureReady, withTimeout } = require('./attempt')
const qualityMemory = require('./quality-memory')
const prefetch = require('./prefetch')
const activity = require('./activity')

// Resolve a playable url for a Netease song via the configured LX source.
// The switch order decides which dimension changes first when something fails:
// first item in the list is tried most eagerly, last item is the fallback.
const check = async (info, trace) => {
	const startedAt = Date.now()
	const traceInfo = trace || {}
	const interactive = !traceInfo.prefetch && !traceInfo.batch
	const totalBudget = interactive ? appConfig.switch.interactiveTimeoutMs : appConfig.switch.timeoutMs
	const deadline = startedAt + totalBudget
	const attemptsLog = []
	const schedulePrefetch = () => {
		if (traceInfo.prefetch || traceInfo.batch || traceInfo.silent) return
		try { prefetch.schedule(info, quality) } catch (error) {}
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
	const cachedCandidate = urlCache.get(info, quality, { minQuality: null })
	const cachedQualityKey = quality && quality !== 'all' ? quality : (cachedCandidate && cachedCandidate.quality)
	const cachedPlatform = cachedCandidate && cachedCandidate.platform
	const cached = cachedCandidate && cachedPlatform && cachedQualityKey
		&& !qualityHealth.isBanned(cachedCandidate.source, cachedPlatform, cachedQualityKey)
		? cachedCandidate
		: null
	if (cachedCandidate && !cached) urlCache.remove(info, quality)
	if (cached) {
		// 缓存的键是"请求档位"，但值里记的是上次实际交付的档位。用户请求
		// jyeffect/hires 时若上次降级拿到了 flac，直接复用会让请求永远停在
		// 低档位。命中时必须校验实际档位是否满足本次请求，不满足就失效重查。
		const cachedQualitySatisfies = !quality || !cached.quality || quality === 'all'
			|| qualityMeets(cached.quality, quality)
		if (cachedQualitySatisfies) {
			// A URL probed seconds ago is still alive. Skipping the HEAD here is
			// what makes a quality switch/replay feel instant instead of adding
			// 1–3 seconds of network verification to every request.
			if (urlCache.isFresh(cached)) {
				emitMatch(Object.assign(summaryLog(), {
					source: cached.source,
					platform: cached.platform,
					platformName: PLATFORM_NAMES[cached.platform] || cached.platform,
					quality: cached.quality,
					requestedQuality: quality || null,
					matched: cached.track || null,
					ok: true,
					cached: true,
					fresh: true,
					error: null,
					ms: Date.now() - startedAt,
				}))
				return cached.url
			}
			const probeResult = await probe(cached.url, { deadline })
			if (probeResult.ok) {
				urlCache.markProbed(cached.key)
				emitMatch(Object.assign(summaryLog(), {
					source: cached.source,
					platform: cached.platform,
					platformName: PLATFORM_NAMES[cached.platform] || cached.platform,
					quality: cached.quality,
					requestedQuality: quality || null,
					matched: cached.track || null,
					ok: true,
					cached: true,
					error: null,
					ms: Date.now() - startedAt,
				}))
				return cached.url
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
		const reused = urlCache.best(info, { minSpecTier: reuseFloor, maxSpecTier: reuseCap })
		if (reused) {
			if (urlCache.isFresh(reused)) {
				urlCache.set(info, quality, Object.assign({}, reused, { quality }))
				emitMatch(Object.assign(summaryLog(), {
					source: reused.source,
					platform: reused.platform,
					platformName: PLATFORM_NAMES[reused.platform] || reused.platform,
					quality,
					spec: reused.spec || null,
					requestedQuality: quality,
					degraded: false,
					matched: reused.track || null,
					ok: true,
					cached: true,
					fresh: true,
					fallback: 'cross-quality-cache',
					error: null,
					ms: Date.now() - startedAt,
				}))
				schedulePrefetch()
				return reused.url
			}
			const probeResult = await probe(reused.url, { deadline })
			if (probeResult.ok) {
				urlCache.markProbed(reused.key)
				urlCache.set(info, quality, Object.assign({}, reused, { quality }))
				emitMatch(Object.assign(summaryLog(), {
					source: reused.source,
					platform: reused.platform,
					platformName: PLATFORM_NAMES[reused.platform] || reused.platform,
					quality,
					spec: reused.spec || null,
					requestedQuality: quality,
					degraded: false,
					matched: reused.track || null,
					ok: true,
					cached: true,
					fallback: 'cross-quality-cache',
					error: null,
					ms: Date.now() - startedAt,
				}))
				schedulePrefetch()
				return reused.url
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

	const sourceList = qualityMemory.prepareSourceList(
		info,
		quality,
		files.map(file => sourceContext(file, capabilities[path.basename(file)])),
	)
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
		const declared = context.capabilities
			&& context.capabilities.platforms
			&& context.capabilities.platforms[platform]
			&& context.capabilities.platforms[platform].qualitys
		return Array.isArray(declared) && declared.length ? declared : null
	}
	const supportTierOf = (context, platform, targetQuality) => {
		const declared = declaredQualitysOf(context, platform)
		if (!declared) return null
		// 精确声明目标档位的源必须排在同族低档源前面；否则只声明
		// flac24bit 的源会在 jyeffect/hires 阶段先返回，真正的空间音频源
		// 或 Hi-Res 源永远没有机会被试到。
		if (declared.includes(targetQuality)) return 0
		return resolveQuality(declared, targetQuality) ? 1 : 2
	}
	let candidates = planRoutes({
		qualityList,
		sourceList,
		platforms,
		supportOf: supportTierOf,
		isBlocked: (name, platform, targetQuality) => qualityHealth.isBanned(name, platform, targetQuality),
	})
	if (appConfig.switch.debug) {
		const summary = candidates.slice(0, 6).map(item => `${item.source.name}/${item.platform}/${item.quality}(t${item.capabilityTier})`).join(' > ')
		console.log(`[route] quality=${quality} route=${summary}`)
	}

	// 空列清理（硬约束）：只保留“至少有一个单元格能精确声明”的音质档位。
	// 没有音源声明的档位（sky/vivid，或以后再加的新档位）连列都不保留，后续
	// 请求就不会把轮次浪费在永远取不到的空列上，阶梯直接落到最高可达档位。
	const stageHits = new Set(candidates.map(item => item.quality))
	const deadStages = qualityList.filter(item => !stageHits.has(item))
	if (deadStages.length) {
		qualityList = qualityList.filter(item => stageHits.has(item))
		console.log('[route-prune] dropped empty stages', JSON.stringify({
			requested: quality, dropped: deadStages, ladder: qualityList,
		}))
	}
	if (!qualityList.length) qualityList = [quality]

	// 只有最后一个音质档位允许“跨档兜底”；高音质档位必须严格匹配，
	// 否则只支持 320k 的源会在 hires 阶段提前成功，真正的 Hi-Res 源就没机会了。
	const terminalQuality = qualityList[qualityList.length - 1]

	// 同一音质（列）内：失败过的单元格排到后面，其余保持“音源 → 平台”原序。
	// 失败越近越靠后；从没失败过的排最前。
	const qualityIndex = new Map(qualityList.map((item, i) => [item, i]))
	const defaultOrder = new Map(candidates.map((item, i) => [item, i]))
	candidates.sort((a, b) => {
		const qa = qualityIndex.has(a.quality) ? qualityIndex.get(a.quality) : 0
		const qb = qualityIndex.has(b.quality) ? qualityIndex.get(b.quality) : 0
		if (qa !== qb) return qa - qb
		const fa = qualityHealth.cellFailureRank(a.quality, a.source.name, a.platform)
		const fb = qualityHealth.cellFailureRank(b.quality, b.source.name, b.platform)
		if (fa !== fb) return fa - fb
		return defaultOrder.get(a) - defaultOrder.get(b)
	})
	// Long-lived success memory: the source that served this song/quality last
	// time (even before a container restart) jumps to the front of its column.
	candidates = qualityMemory.rankCandidates(info, quality, candidates)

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
	const missNotes = new Map()
	let attempts = 0
	// 严格按音质列推进：一列必须把所有可用单元格都试完，全部失败才降档。
	// 不设列级时间片、不按失败数提前关列——只有全局请求预算能终止整次取链。

	// One candidate attempt with all bookkeeping. There is no circuit permit,
	// half-open token, cell cooldown or platform reservation: only the
	// source×platform×quality ledger decides whether a cell is banned.
	const attemptOne = async (candidate, aborted) => {
		const context = candidate.source
		const platform = candidate.platform
		const canceled = () => Boolean(aborted && aborted())
		if (canceled()) return { skipped: true, canceled: true }
		if (qualityHealth.isBanned(context.name, platform, candidate.quality)) {
			return { skipped: true, reason: 'quality-banned' }
		}
		attempts += 1
		context.attempts += 1
		context.platformTries.set(platform, (context.platformTries.get(platform) || 0) + 1)
		const attemptStartedAt = Date.now()
		if (!context.firstAttemptAt) context.firstAttemptAt = attemptStartedAt
		const recordFailure = (error, ms, probeResult, quality) => {
			const detail = { error, ms, status: probeResult && probeResult.status }
			runtimeHealth.recordFailure(context.name, detail)
			markQualityFailure(context.name, platform, quality || candidate.quality, detail)
		}
		try {
			if (appConfig.switch.debug) {
				console.log(`[switch] ${context.name} | ${platform} | ${candidate.quality}`)
			}
			const result = await attempt(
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
				markQualitySuccess(context.name, platform, deliveredQuality)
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
					ms: Date.now() - startedAt,
				}
			}
			context.lastError = result.error || '取链失败'
			qualityMemory.recordFailure(context.file, platform, deliveredQuality, { ms: attemptMs })
			recordFailure(context.lastError, attemptMs, result.probe, deliveredQuality)
			return { failed: true }
		}
		catch (error) {
			if (canceled()) {
				releaseSkipped()
				return { skipped: true, canceled: true }
			}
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
	// Interactive quality switches must not scan a 60-cell column for 20s. The
	// memory ranking puts the most likely cells first; cap the column and let
	// the background prefetch continue the long tail for the next request.
	const maxCellsPerStage = interactive
		? Math.max(1, appConfig.switch.maxStageCells)
		: Math.max(1, appConfig.switch.maxStageCells * 3)
	const stages = Array.from(new Set(qualityList)).map((quality, order) => {
		const all = candidates.filter(candidate => candidate.quality === quality)
		const picked = all.slice(0, maxCellsPerStage)
		if (all.length > picked.length && appConfig.switch.debug) {
			console.log(`[route-cap] ${quality} ${picked.length}/${all.length} cells`)
		}
		return {
			quality,
			order,
			candidates: picked,
			cursor: 0,
			pending: [],
			inflight: 0,
			closed: false,
			settled: false,
		}
	})
	const outcomes = []
	const settleWaiters = []
	const active = new Map()
	let inflight = 0
	let globallyDone = false
	let winner = null
	let fastFallback = false
	// 不满足目标档位的赢家先作为“兜底候选”留着：等所有目标档阶段都判完，
	// 再从中挑实测档位最高的交付；在此之前绝不让它抢赢真档。
	let fallbackWinner = null
	let bestFallbackAt = 0
	const resultRank = result => rankOf(result && result.quality)
	const meetsTarget = result => !targetQuality || qualityMeets(result && result.quality, targetQuality)

	const wakeAll = () => {
		while (settleWaiters.length) {
			const resolve = settleWaiters.shift()
			try { resolve() } catch (error) {}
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

	const takeNext = stage => {
		// 本列只按“单元格”推进：同一格一次请求只尝试一次，不按平台/音源配额
		// 提前淘汰。失败会在 drain 里 bump 到列尾，下一次请求自然换别的格子。
		const permitted = candidate => {
			const context = candidate.source
			return !qualityHealth.isBanned(context.name, candidate.platform, candidate.quality)
				&& !attemptedCells.has(cellKeyOf(candidate))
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
		markQualityFailure(candidate.source.name, candidate.platform, candidate.quality, { ms, error })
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
			// 严格按列：只要更高列已经判完，而这一列拿到的实际档位不低于
			// 后面任何一列的目标档位，就立即交付，不再把本列剩余单元格扫完。
			// 这样“取到就停”，失败单元格仍然会被排到列尾，为下一次铺路。
			const higherUnsettled = stages.some(stage =>
				stage.order < fallbackWinner.stage.order && !stage.settled && !stage.closed)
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
		// Fast delivery: a lower-tier URL that is already proven playable is
		// better than making the client wait 20s for a rare master cell. Return
		// it now; the same quality is retried in the background and the next
		// switch hits the URL cache.
		if (interactive && fallbackWinner && Date.now() - startedAt >= appConfig.switch.fastDeliverMs) {
			if (appConfig.switch.debug) {
				console.log('[route-fast] deliver fallback while target scan continues in background', JSON.stringify({
					requested: quality, delivered: fallbackWinner.result.quality, ms: Date.now() - startedAt,
				}))
			}
			fastFallback = true
			acceptWinner(fallbackWinner.result)
			break
		}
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
			// 这一列已经取到过文件（即使低于目标）：它已经是“能取到的最高一列”，
			// 直接交付，不再为了更低音质继续空跑。
			if (!winner && fallbackWinner && fallbackWinner.stage === currentStage) {
				acceptWinner(fallbackWinner.result)
				break
			}
			continue
		}
		while (inflight < slots && currentStage.inflight < Math.min(slots, 6) && Date.now() < deadline) {
			const candidate = takeNext(currentStage)
			if (!candidate) break
			if (!launch(candidate, currentStage)) break
		}
		drain()
		if (winner) break
		settleStages()
		if (stages.every(stage => stage.settled)) break
		await Promise.race([waitSettle(), new Promise(resolve => setTimeout(resolve, 100))])
	}

	if (winner) {
		flushQualityFailures()
		// 标记"实际交付档位是否满足请求档位"：跨档降级（jyeffect 请求拿到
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
		if (fastFallback) {
			try { prefetch.retry(info, quality) } catch (error) {}
		}
		return winner.url
	}

	// 所有音源都失败，但之前缓存的 URL 只是被网络抖动误判：作为兜底返回，
	// 避免客户端把这首歌画成灰色。标记 degraded 以便日志能区分来源。
	if (cachedFallback) {
		flushQualityFailures()
		emitMatch(Object.assign(summaryLog(), {
			source: cachedFallback.source,
			platform: cachedFallback.platform,
			platformName: PLATFORM_NAMES[cachedFallback.platform] || cachedFallback.platform,
			quality: cachedFallback.quality,
			requestedQuality: quality || null,
			degraded: true,
			matched: cachedFallback.track || null,
			ok: true,
			cached: true,
			fallback: 'cached-url-probe-flaky',
			error: null,
			ms: Date.now() - startedAt,
		}))
		return cachedFallback.url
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
				catch (error) {}
			}, 1000 + index * 900)
			if (timer && typeof timer.unref === 'function') timer.unref()
		})
	}
	catch (error) {}
}
if (appConfig.switch.searchWarm) setTimeout(preheatSources, 1200)

module.exports = {
	check,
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
