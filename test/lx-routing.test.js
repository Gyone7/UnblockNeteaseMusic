const test = require('node:test')
const assert = require('node:assert')
const { planRoutes, tierOf, modeRank, weightOf, sourceTier, platformOrderFor } = require('../src/provider/lx/routing')

const source = name => ({ name })

test('routes a master request to capable sources before a plain flac source', () => {
	const flacOnly = source('flac-only')
	const masterBackup = source('master-backup')
	const masterActive = source('master-active')
	const capability = {
		[flacOnly.name]: { wy: ['320k', 'flac'] },
		[masterBackup.name]: { wy: ['320k', 'flac', 'master'] },
		[masterActive.name]: { wy: ['320k', 'flac', 'master'] },
	}
	const supportOf = (item, platform, quality) => {
		const list = capability[item.name] && capability[item.name][platform]
		if (!list) return null
		if (quality === 'master') return list.includes('master')
		if (quality === 'flac') return list.includes('flac')
		return null
	}

	const routes = planRoutes({
		qualityList: ['master', 'flac'],
		sourceList: [flacOnly, masterBackup, masterActive],
		platforms: ['wy'],
		platformOrder: ['wy'],
		supportOf,
		activeName: masterActive.name,
	})

	assert.equal(routes[0].quality, 'master')
	assert.equal(routes[0].source.name, 'master-active')
	assert.equal(routes[1].source.name, 'master-backup')
	assert.equal(routes[2].source.name, 'flac-only')
	assert.equal(routes[2].capabilityTier, 2)
})

test('keeps unknown capabilities behind known capable sources', () => {
	const known = source('known')
	const unknown = source('unknown')
	const supportOf = (item, platform, quality) => {
		if (item.name === 'unknown') return null
		return quality === 'master'
	}
	const routes = planRoutes({
		qualityList: ['master'],
		sourceList: [unknown, known],
		platforms: ['wy'],
		platformOrder: ['wy'],
		supportOf,
	})
	assert.equal(routes[0].source.name, 'known')
	assert.equal(routes[1].source.name, 'unknown')
})

test('orders the platform that declares the target quality first', () => {
	const item = source('master-source')
	const supportOf = (sourceItem, platform, quality) => {
		if (platform === 'wy') return true
		if (platform === 'tx') return null
		return false
	}
	const routes = planRoutes({
		qualityList: ['master'],
		sourceList: [item],
		platforms: ['tx', 'wy', 'kg'],
		platformOrder: ['tx', 'wy', 'kg'],
		supportOf,
	})
	assert.equal(routes[0].platform, 'wy')
	assert.equal(routes[1].platform, 'tx')
	assert.equal(routes[2].platform, 'kg')
})

test('tierOf normalizes legacy booleans, null, numbers and junk', () => {
	assert.equal(tierOf(true), 0)
	assert.equal(tierOf(null), 1)
	assert.equal(tierOf(false), 2)
	assert.equal(tierOf(undefined), 2)
	assert.equal(tierOf(0), 0)
	assert.equal(tierOf(1), 1)
	assert.equal(tierOf(2), 2)
	assert.equal(tierOf(99), 2)
	assert.equal(tierOf(-1), 0)
	assert.equal(tierOf(1.9), 1)
	assert.equal(tierOf('true'), 2)
})

test('modeRank and weightOf give prefer/avoid soft ordering with a default weight', () => {
	assert.equal(modeRank({ mode: 'prefer' }), 0)
	assert.equal(modeRank({ mode: 'avoid' }), 2)
	assert.equal(modeRank({ mode: 'auto' }), 1)
	assert.equal(modeRank({ mode: 'unknown-mode' }), 1)
	assert.equal(modeRank(null), 1)
	assert.equal(modeRank(undefined), 1)
	assert.equal(weightOf(null), 1)
	assert.equal(weightOf({}), 1)
	assert.equal(weightOf({ weight: 3 }), 3)
	assert.equal(weightOf({ weight: 'nope' }), 1)
})

test('prefer/avoid/weight only reorder within the same capability tier', () => {
	const list = [
		source('plain'),          // tier 2, no policy
		source('avoid-exact'),    // tier 0, avoid
		source('prefer-exact'),   // tier 0, prefer
		source('prefer-unknown'), // tier 1, prefer (must stay behind tier 0)
	]
	const capability = {
		plain: { wy: false },
		'plain-exact': { wy: true },
		'prefer-exact': { wy: true },
		'avoid-exact': { wy: true },
		'prefer-unknown': { wy: null },
	}
	const supportOf = (item, platform) => capability[item.name] && capability[item.name][platform]
	const sourcePolicy = name => {
		if (name === 'prefer-exact' || name === 'prefer-unknown') return { mode: 'prefer', weight: 1 }
		if (name === 'avoid-exact') return { mode: 'avoid', weight: 1 }
		return null
	}
	const routes = planRoutes({
		qualityList: ['flac'],
		sourceList: list,
		platforms: ['wy'],
		platformOrder: ['wy'],
		supportOf,
		sourcePolicy,
	})
	assert.deepEqual(routes.map(route => route.source.name), [
		'prefer-exact', 'avoid-exact', 'prefer-unknown', 'plain',
	])
})

test('weight orders sources within the same capability tier and policy mode', () => {
	const capability = { low: { wy: true }, high: { wy: true }, neutral: { wy: true } }
	const supportOf = (item, platform) => capability[item.name][platform]
	const routes = planRoutes({
		qualityList: ['flac'],
		sourceList: [source('low'), source('high'), source('neutral')],
		platforms: ['wy'],
		platformOrder: ['wy'],
		supportOf,
		sourcePolicy: name => name === 'neutral' ? null : { mode: 'auto', weight: name === 'high' ? 9 : 1 },
	})
	assert.deepEqual(routes.map(route => route.source.name), ['high', 'low', 'neutral'])
})

test('supportOf is called once per source×platform and capabilityTier is normalized', () => {
	const calls = []
	const items = [source('a'), source('b')]
	const supportOf = (item, platform) => {
		calls.push(`${item.name}:${platform}`)
		return platform === 'wy' ? true : null
	}
	const routes = planRoutes({
		qualityList: ['flac'],
		sourceList: items,
		platforms: ['wy', 'kg'],
		platformOrder: ['kg', 'wy'],
		supportOf,
		// Non-deterministic callback would break ranking if values weren't cached.
	})
	assert.equal(calls.length, 4)
	assert.deepEqual(calls.sort(), ['a:kg', 'a:wy', 'b:kg', 'b:wy'])
	assert.ok(routes.every(route => Number.isInteger(route.capabilityTier)))
	assert.equal(routes.filter(route => route.platform === 'wy')[0].capabilityTier, 0)
	assert.equal(routes.filter(route => route.platform === 'kg')[0].capabilityTier, 1)
})

test('sourceTier/platformOrderFor accept optional args without throwing', () => {
	assert.equal(sourceTier(source('x'), 'flac'), 2)
	const order = platformOrderFor(source('x'), 'flac', ['kg', 'wy'])
	assert.deepEqual(order, ['kg', 'wy'])
})

test('isBlocked cells are skipped from the final route list', () => {
	const routes = planRoutes({
		qualityList: ['flac'],
		sourceList: [source('kg-source'), source('other')],
		platforms: ['kg', 'wy'],
		platformOrder: ['kg', 'wy'],
		supportOf: () => true,
		isBlocked: (name, platform) => name === 'kg-source' && platform === 'kg',
	})
	assert.equal(routes.some(route => route.source.name === 'kg-source' && route.platform === 'kg'), false)
	assert.equal(routes.length, 3)
})

test('puts an exact spatial source before a same-family 24-bit fallback', () => {
	const fallback = source('24bit-only')
	const exact = source('jyeffect-source')
	const supportOf = (item, platform, quality) => {
		if (item.name === exact.name) return 0
		if (item.name === fallback.name) return 1
		return null
	}
	const routes = planRoutes({
		qualityList: ['jyeffect'],
		sourceList: [fallback, exact],
		platforms: ['wy'],
		platformOrder: ['wy'],
		supportOf,
	})
	assert.equal(routes[0].source.name, exact.name)
	assert.equal(routes[0].capabilityTier, 0)
	assert.equal(routes[1].source.name, fallback.name)
	assert.equal(routes[1].capabilityTier, 1)
})
