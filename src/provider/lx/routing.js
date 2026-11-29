// Pure route planning: decide which source/platform to try for each quality
// stage. Capability is intentionally resolved before runtime health so a
// source that actually declares the target quality is never starved by a
// lower-quality source that can answer faster.

const tierOf = support => {
	// supportOf 可以返回 true/false/null（老逻辑），也可以返回 0/1/2：
	// 0=精确声明目标档位，1=同族可回退，2=不支持，null=未知。
	if (typeof support === 'number' && Number.isFinite(support))
		return Math.max(0, Math.min(2, Math.trunc(support)))
	if (support === true) return 0
	if (support === null) return 1
	return 2
}

// 用户策略只做“软排序”：prefer 在同能力层里靠前，avoid 靠后，
// 不会因为某个音源被置顶就跳过能力更强/更健康的音源。
const modeRank = policy => {
	const mode = policy && policy.mode
	if (mode === 'prefer') return 0
	if (mode === 'avoid') return 2
	return 1
}

const weightOf = policy => {
	const raw = policy && policy.weight
	if (raw === undefined || raw === null || raw === '') return 1
	const value = Number(raw)
	return Number.isFinite(value) ? value : 1
}

// Resolve (and cache) the normalized capability tier for one source×platform×quality
// cell. `supportOf` is only ever called once per cell per quality stage, so an
// expensive/imperfect callback cannot make source ranking, platform ordering and
// the final capabilityTier disagree with each other.
const tierFor = (source, platform, quality, supportOf, cache) => {
	if (cache && cache.has(platform)) return cache.get(platform)
	const tier = tierOf(supportOf(source, platform, quality))
	if (cache) cache.set(platform, tier)
	return tier
}

const sourceTier = (source, quality, platforms, supportOf, cache) => {
	let best = 2
	const resolve = supportOf || (() => null)
	for (const platform of platforms || []) {
		const tier = tierFor(source, platform, quality, resolve, cache)
		if (tier < best) best = tier
		if (best === 0) break
	}
	return best
}

const platformOrderFor = (source, quality, platforms, platformOrder, supportOf, cache) => {
	const order = new Map((platformOrder || []).map((platform, index) => [platform, index]))
	const resolve = supportOf || (() => null)
	return (platforms || []).slice().sort((a, b) => {
		const ta = tierFor(source, a, quality, resolve, cache)
		const tb = tierFor(source, b, quality, resolve, cache)
		if (ta !== tb) return ta - tb
		return (order.get(a) ?? platforms.length) - (order.get(b) ?? platforms.length)
	})
}

const planRoutes = ({
	qualityList,
	sourceList,
	platforms,
	platformOrder,
	supportOf,
	activeName = null,
	sourcePolicy = null,
	isBlocked = null,
}) => {
	const routes = []
	const qualityStages = qualityList || []
	const platformList = platforms || []
	for (const quality of qualityStages) {
		const rankedSources = (sourceList || [])
			.map((source, index) => {
				const policy = sourcePolicy ? sourcePolicy(source.name) : null
				// One normalized-tier cache per source×quality stage: sourceTier,
				// platformOrderFor and the emitted capabilityTier all read from it.
				const tierCache = new Map()
				const tierOfCell = (item, platform, q) => tierFor(item, platform, q, supportOf, tierCache)
				return {
					source,
					index,
					tier: sourceTier(source, quality, platformList, tierOfCell),
					mode: modeRank(policy),
					weight: weightOf(policy),
					tierCache,
					tierOfCell,
				}
			})
			.sort((a, b) => {
				if (a.tier !== b.tier) return a.tier - b.tier
				if (a.mode !== b.mode) return a.mode - b.mode
				if (a.weight !== b.weight) return b.weight - a.weight
				if (activeName) {
					const aActive = a.source.name === activeName
					const bActive = b.source.name === activeName
					if (aActive !== bActive) return aActive ? -1 : 1
				}
				return a.index - b.index
			})

		for (const entry of rankedSources) {
			const orderedPlatforms = platformOrderFor(
				entry.source,
				quality,
				platformList,
				platformOrder,
				entry.tierOfCell,
			)
			for (const platform of orderedPlatforms) {
				if (isBlocked && isBlocked(entry.source.name, platform)) continue
				routes.push({
					source: entry.source,
					platform,
					quality,
					// Capability tier is per source×platform, not the source's
					// best platform. Otherwise every platform of a source that
					// declares jyeffect looks exact, and a failed exact cell can
					// be sorted behind an untested fallback platform.
					capabilityTier: entry.tierOfCell(entry.source, platform, quality),
				})
			}
		}
	}
	return routes
}

module.exports = { planRoutes, sourceTier, platformOrderFor, tierOf, modeRank, weightOf }
