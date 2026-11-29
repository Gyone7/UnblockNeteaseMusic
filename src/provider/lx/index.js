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
const { sourceContext, attempt, ensureReady } = require('./attempt')

// Resolve a playable url for a Netease song via the configured LX source.
// The switch order decides which dimension changes first when something fails:
// first item in the list is tried most eagerly, last item is the fallback.
const check = async (info, trace) => {
	const startedAt = Date.now()
	const traceInfo = trace || {}
	const attemptsLog = []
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
	const cached = urlCache.get(info, quality)
	if (cached) {
		// 缓存的键是"请求档位"，但值里记的是上次实际交付的档位。用户请求
		// jyeffect/hires 时若上次降级拿到了 flac，直接复用会让请求永远停在
		// 低档位。命中时必须校验实际档位是否满足本次请求，不满足就失效重查。
		const cachedQualitySatisfies = !quality || !cached.quality || quality === 'all'
			|| qualitySatisfies(cached.quality, quality)
		if (cachedQualitySatisfies) {
			const probeResult = await probe(cached.url)
			if (probeResult.ok) {
				emitMatch(Object.assign(summaryLog(), {
					source: cached.source,
					platform: cached.platform,
					platformName: PLATFORM_NAMES[cached.platform] || cached.platform,
					quality: cached.quality,
					matched: cached.track || null,
					ok: true,
					cached: true,
					error: null,
					ms: Date.now() - startedAt,
				}))
				return cached.url
			}
		}
		urlCache.remove(info, quality)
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

	// Platform order is learned from real playback results. A platform whose
	// urls keep failing (expired hashes, regional blocks) moves to the back for
	// the next songs instead of costing every request the same failed calls.
	// When every platform is cooling down we ignore the cooldown and still try,
	// otherwise a temporary outage would turn into "no source at all".
	const platformRank = platformHealth.rank(platforms)
	const usablePlatforms = platformRank.filter(item => item.available)
	const platformOrder = (usablePlatforms.length ? usablePlatforms : platformRank).map(item => item.platform)
	if (appConfig.switch.debug) {
		console.log(`[switch] platform order: ${platformRank.map(item => `${item.platform}(${item.score.toFixed(2)}${item.available ? '' : ',cooling'})`).join(' > ')}`)
	}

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
		return resolveQuality(declared, targetQuality) || targetQuality
	}
	const candidates = planRoutes({
		qualityList,
		sourceList,
		platforms,
		platformOrder,
		supportOf: supportTierOf,
		activeName: null,
		sourcePolicy: name => routing.sourcePolicy(name),
		isBlocked: (name, platform) => routing.blockedCell(name, platform),
	})
	if (appConfig.switch.debug) {
		const summary = candidates.slice(0, 6).map(item => `${item.source.name}/${item.platform}/${item.quality}(t${item.capabilityTier})`).join(' > ')
		console.log(`[route] quality=${quality} route=${summary}`)
	}

	// 同档位内按“音源×平台×音质”的真实结果软排序：
	// 已验证可用(0) > 未测试(0.5) > 有失败但未冷却(1.5) > 冷却中(3)。
	// capabilityTier 仍然优先，避免把声明支持该音质的好源排到不会该音质的源后面。
	if (appConfig.switch.cellRouting) {
		const qualityIndex = new Map(qualityList.map((item, i) => [item, i]))
		candidates.sort((a, b) => {
			const qa = qualityIndex.has(a.quality) ? qualityIndex.get(a.quality) : 0
			const qb = qualityIndex.has(b.quality) ? qualityIndex.get(b.quality) : 0
			if (qa !== qb) return qa - qb
			if (a.capabilityTier !== b.capabilityTier) return a.capabilityTier - b.capabilityTier
			const supportA = supportOf(a.source, a.platform, a.quality)
			const supportB = supportOf(b.source, b.platform, b.quality)
			const pa = cellHealth.rankPenalty(a.source.name, a.platform, actualQualityOf(a.source, a.platform, a.quality), {
				tested: supportA === true,
				unsupported: supportA === false,
			})
			const pb = cellHealth.rankPenalty(b.source.name, b.platform, actualQualityOf(b.source, b.platform, b.quality), {
				tested: supportB === true,
				unsupported: supportB === false,
			})
			return pa - pb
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
				try {
					const list = await searcher(keyword, 1, 60)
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
	const totalBudget = appConfig.switch.timeoutMs
	const deadline = Date.now() + totalBudget
	const missNotes = new Map()
	const platformState = new Map()
	let attempts = 0
	// 每个音质阶梯（master/hires/flac24bit/atmos/…）独立预留时间片。
	// 否则 atmos 这类源里无法真正提供的档位会用慢请求耗尽总预算，
	// flac/flac24bit/320k 等真正可用的降级档位根本没机会被尝试。
	const rungBudget = appConfig.switch.rungBudgetMs > 0
		? appConfig.switch.rungBudgetMs
		: Math.max(3000, Math.floor(totalBudget / Math.max(1, qualityList.length)))
	const rungFailureLimit = appConfig.switch.rungFailures
	const atmosTries = appConfig.switch.atmosTries

	// One candidate attempt with all bookkeeping. Returns:
	//   {url, source, platform, quality, track, ms} on success
	//   {failed: true} after a real (non-skip) failure
	//   {skipped: true} when the candidate is not eligible
	const attemptOne = async (candidate, aborted) => {
		const context = candidate.source
		const platform = candidate.platform
		const canceled = () => Boolean(aborted && aborted())
		if (canceled()) return { skipped: true, canceled: true }
		if ((context.platformTries.get(platform) || 0) >= maxPerPlatform) return { skipped: true }
		if (context.attempts >= maxPerSource) return { skipped: true }
		if (!context.allowed) {
			context.allowed = runtimeHealth.canAttempt(context.name)
			if (!context.allowed.ok) {
				if (appConfig.switch.debug) {
					console.log(`[switch] ${context.name} skipped: ${context.allowed.reason} ${context.allowed.remainingMs || 0}ms`)
				}
				return { skipped: true }
			}
		}
		const attemptStartedAt = Date.now()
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
			if (canceled()) return { skipped: true, canceled: true }
			const attemptMs = Date.now() - attemptStartedAt
			if (appConfig.switch.debug) {
				console.log(`   -> ${result.skip ? (result.miss ? 'no-candidate' : 'skip') : (result.url ? 'ok' : (result.error || 'fail'))}`)
			}
			if (result.skip) {
				if (result.miss) missNotes.set(platform, '未找到匹配歌曲')
				if (context.allowed && context.allowed.halfOpen) {
					runtimeHealth.releaseHalfOpen(context.name)
					context.allowed = null
				}
				return { skipped: true }
			}
			attempts += 1
			context.attempts += 1
			// A half-open circuit is allowed only one real attempt. Clearing the
			// permit makes the next candidate call canAttempt() again, which will
			// refuse because halfOpenAttempts is already 1.
			context.allowed = null
			if (!context.firstAttemptAt) context.firstAttemptAt = attemptStartedAt
			context.platformTries.set(platform, (context.platformTries.get(platform) || 0) + 1)
			const usedPlatform = result.platform || platform
			const state = platformState.get(usedPlatform) || { attempts: 0, ok: false, ms: 0, error: null }
			state.attempts += 1
			state.ms += attemptMs
			if (!result.url) state.error = result.error || '取链失败'
			platformState.set(usedPlatform, state)
			attemptsLog.push({
				source: context.name,
				platform: usedPlatform,
				quality: result.quality || candidate.quality,
				ok: Boolean(result.url),
				error: result.url ? null : (result.error || '取链失败'),
				ms: attemptMs,
				probe: result.probe || null,
				url: result.url || null,
			})
			if (result.url) {
				context.succeeded = true
				state.ok = true
				recordCell(context.name, usedPlatform, result.quality || candidate.quality, {
					ok: true, ms: attemptMs,
				})
				runtimeHealth.recordSuccess(context.name, {
					ms: Date.now() - context.firstAttemptAt,
				})
				platformHealth.recordAttempt(usedPlatform, { ok: true, ms: attemptMs })
				urlCache.set(info, quality, {
					url: result.url,
					source: context.name,
					platform: usedPlatform,
					quality: result.quality || candidate.quality,
					track: result.track || null,
					probe: result.probe || null,
				})
				return {
					url: result.url,
					source: context.name,
					platform: usedPlatform,
					quality: result.quality || candidate.quality,
					track: result.track || null,
					ms: Date.now() - startedAt,
				}
			}
			context.lastError = result.error || '取链失败'
			recordCell(context.name, result.platform || platform, result.quality || candidate.quality, {
				ok: false,
				error: context.lastError,
				ms: attemptMs,
				status: result.probe && result.probe.status,
			})
			return { failed: true }
		}
		catch (error) {
			if (canceled()) return { skipped: true, canceled: true }
			const attemptMs = Date.now() - attemptStartedAt
			context.attempts += 1
			context.allowed = null
			if (!context.firstAttemptAt) context.firstAttemptAt = attemptStartedAt
			context.platformTries.set(platform, (context.platformTries.get(platform) || 0) + 1)
			const message = (error && (error.message || error)) || '取链异常'
			context.lastError = String(message)
			recordCell(context.name, platform, candidate.quality, {
				ok: false, error: String(message), ms: attemptMs,
			})
			const state = platformState.get(platform) || { attempts: 0, ok: false, ms: 0, error: null }
			state.attempts += 1
			state.ms += attemptMs
			state.error = String(message)
			platformState.set(platform, state)
			attemptsLog.push({
				source: context.name,
				platform,
				quality: candidate.quality,
				ok: false,
				error: String(message),
				ms: attemptMs,
				probe: null,
				url: null,
			})
			if (appConfig.switch.debug) {
				console.log('   -> throw', error && (error.message || error))
			}
			if (!context.instance || context.instance.loaded === false) {
				const key = `${context.file}:`
				for (const cacheKey of Array.from(runtimeCache.keys())) {
					if (cacheKey.startsWith(key)) runtimeCache.delete(cacheKey)
				}
			}
			return { failed: true }
		}
	}

	// 连续调度池：任意候选结束（成功/失败/超时）立刻补位，慢候选不再堵住整批。
	// 每个候选有独立预算，到点释放全局槽位并逻辑取消，避免它事后继续写健康分/缓存。
	const slots = Math.max(1, appConfig.switch.slots)
	const candidateBudget = appConfig.switch.candidateBudgetMs
	const perSourceInflight = Math.max(1, appConfig.switch.sourceInflight)
	const sourceInflight = new Map()
	const perCellInflight = Math.max(1, appConfig.switch.cellInflight)
	const cellInflight = new Map()
	const cellKeyOf = candidate => `${candidate.source.name}|${candidate.platform}`
	const recordCell = (source, platform, quality, detail) => {
		if (!appConfig.switch.cellRouting) return
		try {
			cellHealth.record(source, platform, quality, detail)
		}
		catch (error) {}
	}
	const pending = []
	const outcomes = []
	const settleWaiters = []
	let inflight = 0
	let index = 0
	let currentRung = null
	let stageFailures = 0
	let rungDeadline = Date.now()
	let globallyDone = false
	let winner = null

	const wakeAll = () => {
		while (settleWaiters.length) {
			const resolve = settleWaiters.shift()
			try { resolve() } catch (error) {}
		}
	}
	const waitSettle = () => new Promise(resolve => { settleWaiters.push(resolve) })

	const launch = candidate => {
		const context = candidate.source
		const key = context.file
		let released = false
		let physicalDone = false
		let timer = null
		inflight += 1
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
			inflight -= 1
			outcomes.push(outcome)
			wakeAll()
		}
		timer = setTimeout(() => release({ kind: 'timeout', candidate }), candidateBudget)
		attemptOne(candidate, () => globallyDone || released)
			.then(result => {
				finishPhysical()
				if (result && result.url) {
					globallyDone = true
					return release({ kind: 'winner', result })
				}
				if (result && result.failed) return release({ kind: 'failed', result, candidate })
				release({ kind: 'skipped', result, candidate })
			})
			.catch(() => {
				finishPhysical()
				release({ kind: 'failed', result: null, candidate })
			})
	}

	const skipRung = quality => {
		while (index < candidates.length && candidates[index].quality === quality) index += 1
		for (let i = pending.length - 1; i >= 0; i -= 1) {
			if (pending[i].quality === quality) pending.splice(i, 1)
		}
		currentRung = null
	}

	const ensureRung = () => {
		while (true) {
			// 候选可能因为“同源并发已满”被暂存到 pending，此时 index 已走完，
			// 仍要按 pending 里最早的档位继续调度，否则会提前判定无源可用。
			const nextQuality = index < candidates.length
				? candidates[index].quality
				: (pending.length ? pending[0].quality : null)
			if (!nextQuality) return false
			if (nextQuality !== currentRung) {
				currentRung = nextQuality
				stageFailures = 0
				rungDeadline = Math.min(deadline, Date.now() + rungBudget)
			}
			const limit = nextQuality === 'atmos' || nextQuality === 'atmos_plus' ? atmosTries : rungFailureLimit
			if (Date.now() > rungDeadline || stageFailures >= limit) {
				if (appConfig.switch.debug) {
					console.log(`[switch] rung ${nextQuality} closed: failures=${stageFailures} elapsed=${Date.now() - (rungDeadline - rungBudget)}ms`)
				}
				skipRung(nextQuality)
				continue
			}
			return true
		}
	}

	const takeNext = () => {
		// 第一优先：pending 里未被冷却、且同源/同格子并发未满的候选。
		for (let i = 0; i < pending.length; i += 1) {
			const candidate = pending[i]
			if (candidate.quality !== currentRung) continue
			const context = candidate.source
			if ((context.platformTries.get(candidate.platform) || 0) >= maxPerPlatform
				|| context.attempts >= maxPerSource) {
				pending.splice(i, 1)
				i -= 1
				continue
			}
			const sourceLeft = (sourceInflight.get(candidate.source.file) || 0)
			const cellLeft = (cellInflight.get(cellKeyOf(candidate)) || 0)
			if (sourceLeft >= perSourceInflight || cellLeft >= perCellInflight) continue
			if (appConfig.switch.cellRouting && cellHealth.cooling(candidate.source.name, candidate.platform, actualQualityOf(candidate.source, candidate.platform, candidate.quality))) continue
			pending.splice(i, 1)
			return candidate
		}
		// 再扫 index。同格子并发已满或处于冷却的候选先移入 pending，
		// 继续找同档位里更健康的候选，而不是被它堵住整个队列。
		while (index < candidates.length && candidates[index].quality === currentRung) {
			const candidate = candidates[index]
			index += 1
			const context = candidate.source
			if ((context.platformTries.get(candidate.platform) || 0) >= maxPerPlatform) continue
			if (context.attempts >= maxPerSource) continue
			if ((sourceInflight.get(context.file) || 0) >= perSourceInflight
				|| (cellInflight.get(cellKeyOf(candidate)) || 0) >= perCellInflight) {
				pending.push(candidate)
				continue
			}
			if (appConfig.switch.cellRouting && cellHealth.cooling(candidate.source.name, candidate.platform, actualQualityOf(candidate.source, candidate.platform, candidate.quality))) {
				pending.push(candidate)
				continue
			}
			return candidate
		}
		// 没有任何健康候选时，才允许把冷却中的格子作为兜底试探一次。
		for (let i = 0; i < pending.length; i += 1) {
			const candidate = pending[i]
			if (candidate.quality !== currentRung) continue
			const context = candidate.source
			if ((context.platformTries.get(candidate.platform) || 0) >= maxPerPlatform
				|| context.attempts >= maxPerSource) {
				pending.splice(i, 1)
				i -= 1
				continue
			}
			const sourceLeft = (sourceInflight.get(candidate.source.file) || 0)
			const cellLeft = (cellInflight.get(cellKeyOf(candidate)) || 0)
			if (sourceLeft >= perSourceInflight || cellLeft >= perCellInflight) continue
			pending.splice(i, 1)
			return candidate
		}
		return null
	}

	const recordTimeout = candidate => {
		runtimeHealth.recordFailure(candidate.source.name, { ms: candidateBudget, error: '候选超时' })
		platformHealth.recordAttempt(candidate.platform, { ok: false, error: '候选超时', ms: candidateBudget })
		recordCell(candidate.source.name, candidate.platform, actualQualityOf(candidate.source, candidate.platform, candidate.quality), {
			ok: false, error: '候选超时', ms: candidateBudget,
		})
	}

	// 把本次请求里失败但未成功的平台统一记一次失败，供下一首调整平台顺序。
	// 成功平台已在 attemptOne 内即时记账，不重复累计。
	const recordPlatformFailures = () => {
		for (const [platform, state] of platformState) {
			if (state.ok) continue
			platformHealth.recordAttempt(platform, {
				ok: false,
				error: state.error,
				ms: state.attempts ? Math.round(state.ms / state.attempts) : 0,
			})
		}
	}

	// 有音源赢下这单时，其他音源的真实失败也要计入熔断；否则只要有别的好源
	// 兜底，坏源永远进不了冷却，会被每一首反复排到前面。
	const recordRuntimeFailures = () => {
		for (const context of sourceList) {
			if (context.attempts > 0 && !context.succeeded) {
				runtimeHealth.recordFailure(context.name, {
					ms: context.firstAttemptAt ? Date.now() - context.firstAttemptAt : Date.now() - startedAt,
					error: context.lastError || '取链失败',
				})
			}
		}
	}

	const drain = () => {
		while (outcomes.length) {
			const outcome = outcomes.shift()
			if (outcome.kind === 'winner' && !winner) {
				winner = outcome.result
				globallyDone = true
				continue
			}
			if (outcome.kind === 'failed') {
				if (outcome.candidate && outcome.candidate.quality === currentRung) stageFailures += 1
				continue
			}
			if (outcome.kind === 'timeout') {
				if (outcome.candidate.quality === currentRung) stageFailures += 1
				recordTimeout(outcome.candidate)
			}
		}
	}

	// 预热候选搜索与音源实例：减少第一首冷启动的串行等待。
	if (appConfig.switch.searchWarm) {
		for (const platform of platformOrder) candidatesOf(platform).catch(() => {})
	}
	for (const context of sourceList.slice(0, Math.min(4, sourceList.length))) ensureReady(context).catch(() => {})

	while (!winner) {
		drain()
		if (winner) break
		if (Date.now() >= deadline || attempts >= maxAttempts) {
			globallyDone = true
			break
		}
		if (!ensureRung() && !inflight) break
		while (inflight < slots) {
			if (Date.now() >= deadline || attempts >= maxAttempts || !ensureRung()) break
			const candidate = takeNext()
			if (!candidate) break
			launch(candidate)
		}
		drain()
		if (winner) break
		if (!inflight) {
			if (index >= candidates.length && !pending.length) break
			// 还有候选被“物理未结束”的慢源挡住：等它真正结束，不要空转。
			await Promise.race([waitSettle(), new Promise(resolve => setTimeout(resolve, 200))])
			continue
		}
		await Promise.race([waitSettle(), new Promise(resolve => setTimeout(resolve, 200))])
	}

	if (winner) {
		recordRuntimeFailures()
		recordPlatformFailures()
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

	globallyDone = true

	recordRuntimeFailures()
	recordPlatformFailures()
	for (const platform of missNotes.keys()) platformHealth.recordAttempt(platform, { miss: true })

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
