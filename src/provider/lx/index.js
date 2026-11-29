// lx provider 入口：只保留取链编排（check），其余能力拆到同目录模块。
const path = require('path')
const appConfig = require('../../config')
const logs = require('../../admin/logs')
const sources = require('../../admin/sources')
const runtimeHealth = require('./runtime-health')
const platformHealth = require('./platform-health')
const urlCache = require('./url-cache')
const cellHealth = require('./cell-health')
const routing = require('../../routing-config')
const { planRoutes } = require('./routing')
const { PLATFORM_NAMES, config } = require('./config')
const searchers = require('./searchers')
const { singerOf, pickItem, pickCandidates } = require('./match')
const { queryVariants, pickForKeyword } = require('./query')
const { qualityLadder, resolveQuality, bestQuality, toStandardQuality, musicInfoFor, qualitySatisfies } = require('./quality')
const { resolveSourceFile, resolveSourceFiles, runtimeCache } = require('./source-runtime')
const { probe } = require('./probe')
const { sourceContext, attempt, ensureReady, withTimeout } = require('./attempt')

// Resolve a playable url for a Netease song via the configured LX source.
// The switch order decides which dimension changes first when something fails:
// first item in the list is tried most eagerly, last item is the fallback.
const check = async (info, trace) => {
	const startedAt = Date.now()
	const totalBudget = appConfig.switch.timeoutMs
	const deadline = startedAt + totalBudget
	const traceInfo = trace || {}
	const attemptsLog = []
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
	const emitMatch = record => {
		const payload = Object.assign({ kind: 'match' }, record)
		if (traceInfo.rid) logs.appendMatch(traceInfo.rid, payload)
		else logs.add(payload)
	}
	const { platforms, quality } = config(traceInfo)

	// Reuse a URL that this source already returned recently. Re-probing the CDN
	// is cheap and never calls the source, so a repeat play does not consume any
	// per-source listening quota.
	const cached = urlCache.get(info, quality, { minQuality: routing.value('quality.floor', null) })
	if (cached) {
		// 缓存的键是"请求档位"，但值里记的是上次实际交付的档位。用户请求
		// jyeffect/hires 时若上次降级拿到了 flac，直接复用会让请求永远停在
		// 低档位。命中时必须校验实际档位是否满足本次请求，不满足就失效重查。
		const cachedQualitySatisfies = !quality || !cached.quality || quality === 'all'
			|| qualitySatisfies(cached.quality, quality)
		if (cachedQualitySatisfies) {
			const probeResult = await probe(cached.url, { deadline })
			if (probeResult.ok) {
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

	const files = resolveSourceFiles()
	if (!files.length) {
		const error = '没有已激活的音源，请先在管理台导入并设为当前'
		emitMatch(Object.assign(summaryLog(), {
			source: null, platform: null, quality: null, ok: false, error,
			ms: Date.now() - startedAt,
		}))
		return Promise.reject(new Error(error))
	}

	const capabilities = sources.readCapabilities()
	const sourceList = files.map(file => sourceContext(file, capabilities[path.basename(file)]))
	const qualityList = routing.qualityList(quality, qualityLadder(quality))
	// 只有最后一个音质档位允许“跨档兜底”；高音质档位必须严格匹配，
	// 否则只支持 320k 的源会在 hires 阶段提前成功，真正的 Hi-Res 源就没机会了。
	const terminalQuality = qualityList[qualityList.length - 1]

	// Platform order is only a soft preference. Health is evaluated per source
	// below, so one broken implementation cannot blacklist a platform globally.
	const platformRank = platformHealth.rank(platforms)
	const platformOrder = platformRank.map(item => item.platform)
	if (appConfig.switch.debug) {
		console.log(`[switch] platform preference: ${platformRank.map(item => `${item.platform}(${item.score.toFixed(2)}${item.available ? '' : ',cooling'})`).join(' > ')}`)
	}
	const activeName = sources.getActiveName()
	const runtimeRank = new Map(runtimeHealth.rank(sourceList.map(context => context.name), {
		active: activeName,
		health: sources.readHealth(),
	}).map(item => [item.name, item]))

	// Route order is quality-first, then capability, then runtime health:
	// - quality stages: requested quality -> lower fallbacks;
	// - inside a stage: sources that declare the quality before sources that do not;
	// - active source wins ties among equally capable sources;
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
	const supportOf = (context, platform, targetQuality) => {
		const tier = supportTierOf(context, platform, targetQuality)
		if (tier === null) return null
		return tier < 2
	}
	// 运行态记到“实际会被请求的音质”上；例如 hires 阶段映射到 master 时，
	// 冷却的应是 master 格子，而不是 hires。否则同一失败会被反复重试。
	const actualQualityOf = (context, platform, targetQuality) => {
		const declared = declaredQualitysOf(context, platform)
		if (!declared) return targetQuality
		return resolveQuality(declared, targetQuality)
			|| (targetQuality === terminalQuality ? bestQuality(declared, targetQuality) : null)
			|| targetQuality
	}
	const candidates = planRoutes({
		qualityList,
		sourceList,
		platforms,
		platformOrder,
		supportOf: supportTierOf,
		activeName,
		sourcePolicy: name => routing.sourcePolicy(name),
		isBlocked: (name, platform) => routing.blockedCell(name, platform),
	})
	if (appConfig.switch.debug) {
		const summary = candidates.slice(0, 6).map(item => `${item.source.name}/${item.platform}/${item.quality}(t${item.capabilityTier})`).join(' > ')
		console.log(`[route] quality=${quality} route=${summary}`)
	}

	// 同档位内保留用户 prefer/avoid/weight，再按运行时成功率、平台健康与
	// 格子结果软排序。所有分数都带有先验/时间衰减，新源不会永久占优。
	if (appConfig.switch.cellRouting) {
		const qualityIndex = new Map(qualityList.map((item, i) => [item, i]))
		const platformRanks = new Map(sourceList.map(context => [context.name,
			new Map(platformHealth.rank(platforms, { source: context.name }).map(item => [item.platform, item])),
		]))
		const modeRank = policy => policy && policy.mode === 'prefer' ? 0 : (policy && policy.mode === 'avoid' ? 2 : 1)
		const routeScore = candidate => {
			const context = candidate.source
			const actual = actualQualityOf(context, candidate.platform, candidate.quality)
			const support = supportOf(context, candidate.platform, candidate.quality)
			const cellPenalty = cellHealth.rankPenalty(context.name, candidate.platform, actual, {
				tested: support === true,
				unsupported: support === false,
			})
			const platform = platformRanks.get(context.name).get(candidate.platform)
			const runtime = runtimeRank.get(context.name)
			return (runtime ? runtime.score : 0.5) + (platform ? platform.score * 0.15 : 0.075) - cellPenalty * 0.1
		}
		candidates.sort((a, b) => {
			const qa = qualityIndex.has(a.quality) ? qualityIndex.get(a.quality) : 0
			const qb = qualityIndex.has(b.quality) ? qualityIndex.get(b.quality) : 0
			if (qa !== qb) return qa - qb
			if (a.capabilityTier !== b.capabilityTier) return a.capabilityTier - b.capabilityTier
			const policyA = routing.sourcePolicy(a.source.name)
			const policyB = routing.sourcePolicy(b.source.name)
			const modeA = modeRank(policyA)
			const modeB = modeRank(policyB)
			if (modeA !== modeB) return modeA - modeB
			const weightA = Number(policyA.weight) || 1
			const weightB = Number(policyB.weight) || 1
			if (weightA !== weightB) return weightB - weightA
			const scoreDelta = routeScore(b) - routeScore(a)
			return scoreDelta || (runtimeRank.get(a.source.name).lastSuccessAt - runtimeRank.get(b.source.name).lastSuccessAt)
		})
	}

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
	const maxAttempts = appConfig.switch.maxAttempts
	const maxPerPlatform = appConfig.switch.qualityTries
	const maxPerSource = appConfig.switch.sourceTries
	const missNotes = new Map()
	let attempts = 0
	// 每个音质阶梯（master/hires/flac24bit/atmos/…）独立预留时间片。
	// 否则 atmos 这类源里无法真正提供的档位会用慢请求耗尽总预算，
	// flac/flac24bit/320k 等真正可用的降级档位根本没机会被尝试。
	const rungBudget = appConfig.switch.rungBudgetMs > 0
		? appConfig.switch.rungBudgetMs
		: Math.max(3000, Math.floor(totalBudget / Math.max(1, qualityList.length)))
	const rungFailureLimit = appConfig.switch.rungFailures
	const atmosTries = appConfig.switch.atmosTries

	// One candidate attempt with all bookkeeping. Permits and rate slots are
	// acquired synchronously before the first await, so parallel launches cannot
	// oversubscribe maxAttempts/source limits/cellRateMax.
	const attemptOne = async (candidate, aborted, reservation) => {
		const context = candidate.source
		const platform = candidate.platform
		const canceled = () => Boolean(aborted && aborted())
		if (canceled()) return { skipped: true, canceled: true }
		const permit = runtimeHealth.canAttempt(context.name)
		if (!permit.ok) {
			if (appConfig.switch.debug) {
				console.log(`[switch] ${context.name} skipped: ${permit.reason} ${permit.remainingMs || 0}ms`)
			}
			return { skipped: true, reason: permit.reason }
		}
		reservation.runtimePermit = permit
		const actual = actualQualityOf(context, platform, candidate.quality)
		const cellPermit = appConfig.switch.cellRouting
			? cellHealth.reserve(context.name, platform, actual, { allowCooling: Boolean(candidate.allowCellCooling) })
			: { ok: true, token: null }
		if (!cellPermit.ok) {
			if (permit.halfOpen) runtimeHealth.releaseHalfOpen(context.name, permit.token)
			return { skipped: true, reason: cellPermit.reason }
		}
		reservation.cellPermit = cellPermit
		attempts += 1
		context.attempts += 1
		context.platformTries.set(platform, (context.platformTries.get(platform) || 0) + 1)
		const attemptStartedAt = Date.now()
		if (!context.firstAttemptAt) context.firstAttemptAt = attemptStartedAt
		const releaseSkipped = () => {
			if (cellPermit.token) cellHealth.release(context.name, platform, actual, cellPermit.token)
			if (permit.halfOpen) runtimeHealth.releaseHalfOpen(context.name, permit.token)
		}
		const recordFailure = (error, ms, probeResult, quality) => {
			const detail = { error, ms, token: permit.token }
			runtimeHealth.recordFailure(context.name, detail)
			recordCell(context.name, platform, quality || actual, Object.assign({}, detail, {
				status: probeResult && probeResult.status,
			}))
			platformHealth.recordAttempt(platform, { source: context.name, ok: false, error, ms })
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
				{ allowFallback: candidate.quality === terminalQuality, minQuality: routing.value('quality.floor', null) },
			)
			if (canceled()) {
				releaseSkipped()
				return { skipped: true, canceled: true }
			}
			const attemptMs = Date.now() - attemptStartedAt
			if (appConfig.switch.debug) {
				console.log(`   -> ${result.skip ? (result.miss ? 'no-candidate' : 'skip') : (result.url ? 'ok' : (result.error || 'fail'))}`)
			}
			if (result.skip) {
				if (result.miss) {
					missNotes.set(platform, '未找到匹配歌曲')
					platformHealth.recordAttempt(platform, { source: context.name, miss: true })
				}
				else {
					attempts = Math.max(0, attempts - 1)
					context.attempts = Math.max(0, context.attempts - 1)
					const remainingTries = (context.platformTries.get(platform) || 1) - 1
					if (remainingTries > 0) context.platformTries.set(platform, remainingTries)
					else context.platformTries.delete(platform)
				}
				releaseSkipped()
				return { skipped: true }
			}
			const usedPlatform = result.platform || platform
			const deliveredQuality = result.quality || candidate.quality
			attemptsLog.push({
				source: context.name,
				platform: usedPlatform,
				quality: deliveredQuality,
				ok: Boolean(result.url),
				error: result.url ? null : (result.error || '取链失败'),
				ms: attemptMs,
				probe: result.probe || null,
				url: result.url || null,
			})
			if (result.url) {
				context.succeeded = true
				recordCell(context.name, usedPlatform, deliveredQuality, { ok: true, ms: attemptMs, token: cellPermit.token })
				runtimeHealth.recordSuccess(context.name, { ms: attemptMs, token: permit.token })
				platformHealth.recordAttempt(usedPlatform, { source: context.name, ok: true, ms: attemptMs })
				urlCache.set(info, quality, {
					url: result.url,
					source: context.name,
					sourceFile: context.file,
					platform: usedPlatform,
					quality: deliveredQuality,
					track: result.track || null,
					probe: result.probe || null,
				})
				return {
					url: result.url,
					source: context.name,
					platform: usedPlatform,
					quality: deliveredQuality,
					track: result.track || null,
					ms: Date.now() - startedAt,
				}
			}
			context.lastError = result.error || '取链失败'
			recordFailure(context.lastError, attemptMs, result.probe, result.quality)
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
	const perCellInflight = Math.max(1, appConfig.switch.cellInflight)
	const cellInflight = new Map()
	const cellKeyOf = candidate => `${candidate.source.name}|${candidate.platform}|${actualQualityOf(candidate.source, candidate.platform, candidate.quality)}`
	const recordCell = (source, platform, quality, detail) => {
		if (!appConfig.switch.cellRouting) return
		try {
			cellHealth.record(source, platform, quality, detail)
		}
		catch (error) {}
	}
	const stages = Array.from(new Set(qualityList)).map((quality, order) => ({
		quality,
		order,
		candidates: candidates.filter(candidate => candidate.quality === quality),
		cursor: 0,
		pending: [],
		failures: 0,
		inflight: 0,
		deadline: Math.min(deadline, Date.now() + rungBudget),
		limit: quality === 'atmos' || quality === 'atmos_plus' ? atmosTries : rungFailureLimit,
		closed: false,
		settled: false,
	}))
	const outcomes = []
	const settleWaiters = []
	const active = new Map()
	let inflight = 0
	let globallyDone = false
	let winner = null
	let deferredWinner = null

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
		const eligible = candidate => {
			const context = candidate.source
			return (context.platformTries.get(candidate.platform) || 0) < maxPerPlatform
				&& context.attempts < maxPerSource
				&& (sourceInflight.get(context.file) || 0) < perSourceInflight
				&& (cellInflight.get(cellKeyOf(candidate)) || 0) < perCellInflight
		}
		const coolingOf = candidate => {
			const platform = platformHealth.snapshotOne(candidate.platform, { source: candidate.source.name })
			const cell = appConfig.switch.cellRouting && cellHealth.cooling(
				candidate.source.name,
				candidate.platform,
				actualQualityOf(candidate.source, candidate.platform, candidate.quality),
			)
			return !platform.available || cell
		}
		// Healthy pending candidates first.
		for (let i = 0; i < stage.pending.length; i += 1) {
			const candidate = stage.pending[i]
			if (!eligible(candidate)) {
				stage.pending.splice(i, 1)
				i -= 1
				continue
			}
			if (coolingOf(candidate)) continue
			stage.pending.splice(i, 1)
			candidate.allowCellCooling = false
			return candidate
		}
		// Scan the stage without letting a busy/cooling cell block healthier cells.
		while (stage.cursor < stage.candidates.length) {
			const candidate = stage.candidates[stage.cursor]
			stage.cursor += 1
			if (!eligible(candidate)) continue
			if (!coolingOf(candidate)) {
				candidate.allowCellCooling = false
				return candidate
			}
			stage.pending.push(candidate)
		}
		// No healthy candidate remains: one controlled half-open probe per
		// source×platform. Cell rate/block limits still apply atomically.
		for (let i = 0; i < stage.pending.length; i += 1) {
			const candidate = stage.pending[i]
			if (!eligible(candidate)) {
				stage.pending.splice(i, 1)
				i -= 1
				continue
			}
			stage.pending.splice(i, 1)
			candidate.allowCellCooling = true
			return candidate
		}
		return null
	}

	const recordTimeout = (candidate, reservation, ms) => {
		const actual = actualQualityOf(candidate.source, candidate.platform, candidate.quality)
		const error = '候选超时'
		if (reservation.runtimePermit) {
			runtimeHealth.recordFailure(candidate.source.name, { ms, error, token: reservation.runtimePermit.token })
		}
		if (reservation.cellPermit && reservation.cellPermit.token) {
			recordCell(candidate.source.name, candidate.platform, actual, { ok: false, error, ms, token: reservation.cellPermit.token })
		}
		platformHealth.recordAttempt(candidate.platform, { source: candidate.source.name, ok: false, error, ms })
		attemptsLog.push({
			source: candidate.source.name,
			platform: candidate.platform,
			quality: actual,
			ok: false,
			error,
			ms,
			probe: null,
			url: null,
		})
	}

	const launch = (candidate, stage) => {
		const context = candidate.source
		const platform = platformHealth.snapshotOne(candidate.platform, { source: context.name })
		const reservation = { runtimePermit: null, cellPermit: null, platformClaim: null, timeout: null }
		if (!platform.available) {
			const claim = platformHealth.claim(context.name, candidate.platform)
			if (!claim.ok) return false
			reservation.platformClaim = claim
		}
		const key = context.file
		let released = false
		let physicalDone = false
		let timer = null
		inflight += 1
		stage.inflight += 1
		active.set(reservation, { candidate, stage })
		sourceInflight.set(key, (sourceInflight.get(key) || 0) + 1)
		const cellKey = cellKeyOf(candidate)
		cellInflight.set(cellKey, (cellInflight.get(cellKey) || 0) + 1)
		const finishPhysical = () => {
			if (physicalDone) return
			physicalDone = true
			const left = (sourceInflight.get(key) || 1) - 1
			if (left > 0) sourceInflight.set(key, left)
			else sourceInflight.delete(key)
			const cellLeft = (cellInflight.get(cellKey) || 1) - 1
			if (cellLeft > 0) cellInflight.set(cellKey, cellLeft)
			else cellInflight.delete(cellKey)
			wakeAll()
		}
		const release = outcome => {
			if (released) return
			released = true
			clearTimeout(timer)
			active.delete(reservation)
			if (reservation.platformClaim) {
				platformHealth.releaseClaim(context.name, candidate.platform, reservation.platformClaim.token)
			}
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
		const timeoutMs = Math.max(0, Math.min(candidateBudget, deadline - Date.now(), stage.deadline - Date.now()))
		timer = setTimeout(timeout, timeoutMs)
		attemptOne(candidate, () => globallyDone || released, reservation)
			.then(result => {
				finishPhysical()
				if (result && result.url) return release({ kind: 'winner', result })
				if (result && result.failed) return release({ kind: 'failed', result })
				if (result && result.skipped && result.reason === 'half-open-used') stage.pending.push(candidate)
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
		deferredWinner = null
		// Cancel logical timers without recording failures for requests that lost
		// the race. Their late physical completions cannot write health/cache.
		for (const reservation of Array.from(active.keys())) reservation.cancel()
		wakeAll()
	}

	const drain = () => {
		let eligibleWinner = null
		while (outcomes.length) {
			const outcome = outcomes.shift()
			if (outcome.kind === 'failed' || outcome.kind === 'timeout') {
				outcome.stage.failures += 1
				continue
			}
			if (outcome.kind !== 'winner' || winner) continue
			const barrier = firstUnsettled()
			if (barrier && barrier.order < outcome.stage.order && Date.now() < deadline) {
				if (!deferredWinner || outcome.stage.order < deferredWinner.stage.order) deferredWinner = outcome
				continue
			}
			if (!eligibleWinner || outcome.stage.order < eligibleWinner.stage.order) eligibleWinner = outcome
		}
		settleStages()
		const barrier = firstUnsettled()
		if (!winner && eligibleWinner) acceptWinner(eligibleWinner.result)
		else if (!winner && deferredWinner && !barrier) acceptWinner(deferredWinner.result)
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
			if (deferredWinner) acceptWinner(deferredWinner.result)
			break
		}
		if (attempts >= maxAttempts) {
			for (const stage of stages) closeStage(stage)
		}
		for (const stage of stages) {
			if (stage.settled || stage.closed || Date.now() >= stage.deadline || stage.failures >= stage.limit) {
				if (!stage.settled) closeStage(stage)
				continue
			}
			while (inflight < slots && stage.inflight < appConfig.switch.hedge && attempts < maxAttempts && Date.now() < deadline && Date.now() < stage.deadline) {
				const candidate = takeNext(stage)
				if (!candidate) break
				if (!launch(candidate, stage)) break
			}
		}
		drain()
		if (winner) break
		settleStages()
		if (stages.every(stage => stage.settled)) break
		await Promise.race([waitSettle(), new Promise(resolve => setTimeout(resolve, 100))])
	}

	if (winner) {
		// 标记"实际交付档位是否满足请求档位"：跨档降级（jyeffect 请求拿到
		// flac、hires 请求拿到普通 flac）不再伪装成完全成功，日志与 UI
		// 能据此提示用户，而不是让客户端静默停在错误档位。
		const degraded = Boolean(quality && quality !== 'all' && winner.quality
			&& !qualitySatisfies(winner.quality, quality))
		emitMatch(Object.assign(summaryLog(), {
			source: winner.source,
			platform: winner.platform,
			platformName: PLATFORM_NAMES[winner.platform] || winner.platform,
			quality: winner.quality,
			requestedQuality: quality || null,
			degraded,
			matched: winner.track || null,
			ok: true,
			error: null,
			ms: winner.ms,
		}))
		return winner.url
	}

	// 所有音源都失败，但之前缓存的 URL 只是被网络抖动误判：作为兜底返回，
	// 避免客户端把这首歌画成灰色。标记 degraded 以便日志能区分来源。
	if (cachedFallback) {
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

// 服务启动后在后台把所有激活音源依次预热，避免“容器起来后第一首”
// 还要现场等脚本初始化。只加载实例、不发起搜索，失败静默重试。
const preheatSources = () => {
	try {
		const files = resolveSourceFiles()
		const capabilities = sources.readCapabilities()
		files.forEach((file, i) => {
			setTimeout(() => {
				const context = sourceContext(file, capabilities[path.basename(file)])
				ensureReady(context).catch(() => {})
			}, i * 120)
		})
	}
	catch (error) {}
}
if (appConfig.switch.searchWarm) setTimeout(preheatSources, 200)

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
