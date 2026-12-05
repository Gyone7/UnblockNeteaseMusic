'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const healthPath = require.resolve('../src/provider/lx/quality-health')
const sourcesPath = require.resolve('../src/admin/sources')
const routingPath = require.resolve('../src/provider/lx/routing')
const testerPath = require.resolve('../src/admin/tester')

const setup = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-quality-health-'))
	const previous = {
		LX_SOURCES_DIR: process.env.LX_SOURCES_DIR,
		LX_QUALITY_BAN_FAILURES: process.env.LX_QUALITY_BAN_FAILURES,
	}
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_QUALITY_BAN_FAILURES = '3'
	for (const file of [healthPath, sourcesPath, routingPath, testerPath]) delete require.cache[file]
	return {
		dir,
		previous,
		health: require(healthPath),
		sources: require(sourcesPath),
		routing: require(routingPath),
	}
}

const teardown = ctx => {
	try {
		ctx.health.reset()
		ctx.health.flush()
	}
	finally {
		for (const file of [healthPath, sourcesPath, routingPath, testerPath]) delete require.cache[file]
		fs.rmSync(ctx.dir, { recursive: true, force: true })
		for (const [key, value] of Object.entries(ctx.previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	}
}

const withContext = fn => async () => {
	const ctx = setup()
	try { await fn(ctx) }
	finally { teardown(ctx) }
}

test('bans a source×platform×quality cell only after 3 failures and clears on exact success', withContext(ctx => {
	const { health } = ctx
	assert.equal(health.failureLimit(), 3)
	health.recordFailure('a.js', 'kg', 'flac', { error: 'no-url' })
	health.recordFailure('a.js', 'kg', 'flac', { error: 'no-url' })
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), false)
	assert.equal(health.getEntry('a.js', 'kg', 'flac').consecutiveFailures, 2)
	health.recordFailure('a.js', 'kg', 'flac', { error: 'no-url' })
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), true)
	assert.equal(health.getEntry('a.js', 'kg', 'flac').platform, 'kg')
	assert.equal(health.getEntry('a.js', 'kg', 'flac').banCount, 1)
	// A different platform and a different quality are independent.
	assert.equal(health.isBanned('a.js', 'kw', 'flac'), false)
	assert.equal(health.isBanned('a.js', 'kg', 'master'), false)
	health.recordSuccess('a.js', 'kg', 'flac')
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), false)
	assert.equal(health.getEntry('a.js', 'kg', 'flac').consecutiveFailures, 0)
	assert.equal(health.snapshot().pairs.length, 0)
}))

test('failed probes keep only the exact cell banned and successful probes clear it', withContext(ctx => {
	const { health } = ctx
	for (let i = 0; i < 3; i += 1) health.recordFailure('a.js', 'kg', 'jymaster', { error: 'down' })
	for (let i = 0; i < 2; i += 1) health.recordFailure('a.js', 'kw', 'jymaster', { error: 'down' })
	assert.equal(health.isBanned('a.js', 'kg', 'jymaster'), true)
	assert.equal(health.isBanned('a.js', 'kw', 'jymaster'), false)
	health.recordFailure('a.js', 'kg', 'jymaster', { error: 'probe timeout', probe: true })
	assert.equal(health.isBanned('a.js', 'kg', 'jymaster'), true, '无响应继续封禁')
	assert.equal(health.getEntry('a.js', 'kg', 'jymaster').probeAttempts, 1)
	health.recordSuccess('a.js', 'kg', 'jymaster')
	assert.equal(health.isBanned('a.js', 'kg', 'jymaster'), false)
	assert.equal(health.isBanned('a.js', 'kw', 'jymaster'), false)
	assert.equal(health.getEntry('a.js', 'kw', 'jymaster').consecutiveFailures, 2, '其他平台不受影响')
}))

test('route planning excludes only the banned platform cell', withContext(ctx => {
	const { health, routing } = ctx
	for (let i = 0; i < 3; i += 1) health.recordFailure('a.js', 'kg', 'flac', { error: 'down' })
	health.recordSuccess('b.js', 'kg', 'flac')
	const routes = routing.planRoutes({
		qualityList: ['flac', 'master'],
		sourceList: [{ name: 'a.js' }, { name: 'b.js' }],
		platforms: ['wy', 'kg'],
		supportOf: () => true,
		isBlocked: (name, platform, quality) => health.isBanned(name, platform, quality),
	})
	const aFlac = routes.filter(route => route.source.name === 'a.js' && route.quality === 'flac')
	const aMaster = routes.filter(route => route.source.name === 'a.js' && route.quality === 'master')
	const bFlac = routes.filter(route => route.source.name === 'b.js' && route.quality === 'flac')
	assert.equal(aFlac.length, 1, '只封 kg，同音源 wy 的 flac 仍参与')
	assert.equal(aFlac[0].platform, 'wy')
	assert.equal(aMaster.length, 2, '同音源其他音质不受影响')
	assert.equal(bFlac.length, 2)
}))

test('source display names come from @name, not the file name', withContext(ctx => {
	const { sources } = ctx
	sources.save('friendly-file.js', '/**\n * @name 星海音乐源\n */\nglobalThis.lx = {}\n')
	assert.equal(sources.displayNameOf('friendly-file.js'), '星海音乐源')
	fs.writeFileSync(path.join(ctx.dir, 'no-name.js'), '// no header\nglobalThis.lx = {}\n')
	assert.equal(sources.displayNameOf('no-name.js'), 'no-name.js')
}))

test('reset can clear one platform without touching the other platform or quality', withContext(ctx => {
	const { health } = ctx
	for (const platform of ['kg', 'kw']) {
		for (let i = 0; i < 3; i += 1) health.recordFailure('a.js', platform, 'flac', { error: 'down' })
	}
	for (let i = 0; i < 3; i += 1) health.recordFailure('a.js', 'kg', 'master', { error: 'down' })
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), true)
	assert.equal(health.isBanned('a.js', 'kw', 'flac'), true)
	health.reset('a.js', 'kg')
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), false)
	assert.equal(health.isBanned('a.js', 'kg', 'master'), false)
	assert.equal(health.isBanned('a.js', 'kw', 'flac'), true)
}))

test('tester outcomes are written per platform, not aggregated across platforms', withContext(ctx => {
	const { health } = ctx
	const tester = require('../src/admin/tester')
	tester.__testing.recordQualityOutcomes('a.js', 'flac', [
		{ platform: 'kg', ok: false, url: null, error: 'kg failed' },
		{ platform: 'kw', ok: true, url: 'https://example.test/a.flac' },
	])
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), false)
	assert.equal(health.getEntry('a.js', 'kg', 'flac').consecutiveFailures, 1)
	assert.equal(health.getEntry('a.js', 'kw', 'flac').consecutiveFailures, 0)
	assert.equal(health.getEntry('a.js', 'kw', 'flac').lastSuccessAt > 0, true)
}))

test('tester outcomes for an undeclared tier do not create a ban', withContext(ctx => {
	const { health } = ctx
	const tester = require('../src/admin/tester')
	tester.__testing.recordQualityOutcomes('a.js', 'flac24bit', [
		{ platform: 'kg', ok: false, url: null, error: '音质不符' },
	], { declared: ['hires'] })
	assert.equal(health.getEntry('a.js', 'kg', 'flac24bit'), null)
	tester.__testing.recordQualityOutcomes('a.js', 'flac24bit', [
		{ platform: 'kg', ok: false, url: null, error: '音质不符' },
	], { declared: ['flac24bit'] })
	assert.equal(health.getEntry('a.js', 'kg', 'flac24bit').consecutiveFailures, 1)
}))

test('background probe calls the exact platform cell and unbans only that cell', withContext(async ctx => {
	const { health } = ctx
	const tester = require('../src/admin/tester')
	const probe = require('../src/admin/quality-probe')
	const originalProbe = tester.probeQuality
	for (let i = 0; i < 3; i += 1) health.recordFailure('a.js', 'kg', 'flac', { error: 'down' })
	for (let i = 0; i < 2; i += 1) health.recordFailure('a.js', 'kw', 'flac', { error: 'down' })
	const calls = []
	tester.probeQuality = async (source, platform, quality) => {
		calls.push(`${source}|${platform}|${quality}`)
		health.recordSuccess(source, platform, quality)
		return { source: '友好名', ok: true, platform, quality }
	}
	try {
		const result = await probe.runNow({ limit: 1 })
		assert.deepEqual(calls, ['a.js|kg|flac'])
		assert.equal(result.tested, 1)
		assert.equal(health.isBanned('a.js', 'kg', 'flac'), false)
		assert.equal(health.isBanned('a.js', 'kw', 'flac'), false)
		assert.equal(health.getEntry('a.js', 'kw', 'flac').consecutiveFailures, 2, '其他平台记录不变')
	}
	finally {
		tester.probeQuality = originalProbe
	}
}))

test('legacy source×quality state is dropped instead of banning every platform', withContext(ctx => {
	const { health } = ctx
	const legacy = {
		version: 1,
		pairs: {
			'a.js|flac': {
				source: 'a.js',
				quality: 'flac',
				consecutiveFailures: 3,
				banned: true,
				banCount: 1,
			},
		},
	}
	fs.writeFileSync(path.join(ctx.dir, '.quality-health.json'), JSON.stringify(legacy), 'utf8')
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), false)
	assert.deepEqual(health.snapshot().pairs, [])
}))

test('expired bans release themselves so a transient failure does not strand a cell', withContext(ctx => {
	const { health } = ctx
	process.env.LX_QUALITY_BAN_TTL_MS = '25'
	health.reset()
	health.recordFailure('a.js', 'kg', 'master', { error: 'timeout' })
	health.recordFailure('a.js', 'kg', 'master', { error: 'timeout' })
	health.recordFailure('a.js', 'kg', 'master', { error: 'timeout' })
	assert.equal(health.isBanned('a.js', 'kg', 'master'), true)
	return new Promise(resolve => setTimeout(() => {
		// 超过 TTL 后自动解封，并清零连续失败计数，重新参与候选。
		assert.equal(health.isBanned('a.js', 'kg', 'master'), false)
		assert.equal(health.getEntry('a.js', 'kg', 'master').consecutiveFailures, 0)
		assert.equal(health.snapshot().banned, 0)
		resolve()
	}, 40))
}))