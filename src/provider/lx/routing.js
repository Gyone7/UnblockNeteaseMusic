// Pure route planning: decide which source/platform to try for each quality
// stage. There is deliberately no platform priority/health ranking and no
// user-level "fetch strategy": platforms keep the configured order, and the
// only hard exclusions are the source×platform×quality bans supplied by the caller.
// Capability is still resolved before runtime health so a source that actually
// declares the target quality is not starved by a lower-quality source.

const tierOf = support => {
	// supportOf 可以返回 true/false/null（老逻辑），也可以返回 0/1/2：
	// 0=精确声明目标档位，1=同族可回退，2=不支持，null=未知。
	if (typeof support === 'number' && Number.isFinite(support))
		return Math.max(0, Math.min(2, Math.trunc(support)))
	if (support === true) return 0
	if (support === null) return 1
	return 2
}

// Resolve (and cache) the normalized capability tier for one source×platform×quality
// cell. `supportOf` is only ever called once per cell per quality stage, so an
// expensive/imperfect callback cannot make source ranking and the emitted
// capabilityTier disagree with each other.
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

const planRoutes = ({
	qualityList,
	sourceList,
	platforms,
	supportOf,
	isBlocked = null,
}) => {
	const routes = []
	const qualityStages = qualityList || []
	const platformList = platforms || []
	for (const quality of qualityStages) {
		const rankedSources = (sourceList || [])
			.map((source, index) => {
				// One normalized-tier cache per source×quality stage.
				const tierCache = new Map()
				const tierOfCell = (item, platform, q) => tierFor(item, platform, q, supportOf, tierCache)
				return {
					source,
					index,
					tier: sourceTier(source, quality, platformList, tierOfCell),
					tierCache,
					tierOfCell,
				}
			})
			// Capability order only. No source policy, weight or platform ranking.
			.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.index - b.index))

		for (const entry of rankedSources) {
			// Platform order is exactly the configured order; no dynamic sort.
			for (const platform of platformList) {
				if (isBlocked && isBlocked(entry.source.name, platform, quality)) continue
				const capabilityTier = entry.tierOfCell(entry.source, platform, quality)
				// 严格按列：只把“确实声明了这一档”的单元格放进本列。
				// 声明 flac24bit 的源不应出现在 master 列里被当成 master 试，
				// 否则同一列会混入不同实际音质，也会把慢请求拖满整列。
				if (capabilityTier !== 0) continue
				routes.push({
					source: entry.source,
					platform,
					quality,
					capabilityTier,
				})
			}
		}
	}
	return routes
}

module.exports = { planRoutes, sourceTier, tierOf }
