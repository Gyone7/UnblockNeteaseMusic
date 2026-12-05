const test = require('node:test')
const assert = require('node:assert')
const { planRoutes, tierOf, sourceTier } = require('../src/provider/lx/routing')

const source = name => ({ name })

test('routes a master request to capable sources before a plain flac source', () => {
	const flacOnly = source('flac-only')
	const masterBackup = source('master-backup')
	const masterSecond = source('master-second')
	const capability = {
		[flacOnly.name]: { wy: ['320k', 'flac'] },
		[masterBackup.name]: { wy: ['320k', 'flac', 'master'] },
		[masterSecond.name]: { wy: ['320k', 'flac', 'master'] },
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
		sourceList: [flacOnly, masterBackup, masterSecond],
		platforms: ['wy'],
		platformOrder: ['wy'],
		supportOf,
	})

	assert.equal(routes[0].quality, 'master')
	assert.equal(routes[0].source.name, 'master-backup')
	assert.equal(routes[1].source.name, 'master-second')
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

test('keeps the configured platform order and ignores capability-based platform ranking', () => {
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
	assert.deepEqual(routes.map(route => route.platform), ['tx', 'wy', 'kg'])
	assert.deepEqual(routes.map(route => route.capabilityTier), [1, 0, 2])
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

test('sourcePolicy and weights no longer affect route order', () => {
	const list = [source('plain'), source('prefer-exact'), source('avoid-exact')]
	const supportOf = () => true
	const routes = planRoutes({
		qualityList: ['flac'],
		sourceList: list,
		platforms: ['wy'],
		platformOrder: ['wy'],
		supportOf,
		sourcePolicy: name => name === 'prefer-exact'
			? { mode: 'prefer', weight: 9 }
			: (name === 'avoid-exact' ? { mode: 'avoid', weight: 1 } : null),
	})
	assert.deepEqual(routes.map(route => route.source.name), ['plain', 'prefer-exact', 'avoid-exact'])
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

test('sourceTier accepts optional args without throwing', () => {
	assert.equal(sourceTier(source('x'), 'flac'), 2)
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
