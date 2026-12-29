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

test('excludes a source×platform×quality cell on the first failure and clears on exact success', withContext(ctx => {
	const { health } = ctx
	health.recordFailure('a.js', 'kg', 'flac', { error: 'no-url', reason: 'request' })
	assert.equal(health.isExcluded('a.js', 'kg', 'flac'), true)
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), true)
	assert.equal(health.getEntry('a.js', 'kg', 'flac').consecutiveFailures, 1)
	assert.equal(health.getEntry('a.js', 'kg', 'flac').platform, 'kg')
	assert.equal(health.getEntry('a.js', 'kg', 'flac').banCount, 1)
	assert.equal(health.getEntry('a.js', 'kg', 'flac').excludeReason, 'request')
	// A different platform and a different quality are independent.
	assert.equal(health.isExcluded('a.js', 'kw', 'flac'), false)
	assert.equal(health.isExcluded('a.js', 'kg', 'master'), false)
	const excluded = health.snapshot().excluded
	assert.equal(excluded.length, 1)
	assert.equal(excluded[0].source, 'a.js')
	assert.equal(excluded[0].reason, 'request')
	health.recordSuccess('a.js', 'kg', 'flac')
	assert.equal(health.isExcluded('a.js', 'kg', 'flac'), false)
	assert.equal(health.getEntry('a.js', 'kg', 'flac').consecutiveFailures, 0)
	assert.equal(health.snapshot().pairs.length, 0)
	assert.equal(health.snapshot().excluded.length, 0)
}))

test('test outcomes exclude failed / degraded / unsupported cells with reason and alias handling', withContext(ctx => {
	const { health } = ctx
	health.recordFailure('a.js', 'kg', 'flac', { error: 'down', reason: 'failed', by: 'test' })
	health.recordFailure('a.js', 'kw', '320k', { error: '降级：请求 320k，实际 128k', reason: 'degraded', by: 'test' })
	health.recordUnsupported('a.js', 'wy', 'hires', { error: '音源未声明该音质', by: 'test' })
	health.recordFailure('a.js', 'tx', 'jymaster', { error: 'down', reason: 'failed', by: 'test' })
	const excluded = health.snapshot().excluded
	const byCell = Object.fromEntries(excluded.map(item => [`${item.platform}|${item.quality}`, item]))
	assert.equal(byCell['kg|flac'].reason, 'failed')
	assert.equal(byCell['kg|flac'].by, 'test')
	assert.equal(byCell['kw|320k'].reason, 'degraded')
	assert.equal(byCell['wy|hires'].reason, 'unsupported')
	assert.ok(byCell['wy|hires'].ttlMs >= 24 * 60 * 60 * 1000)
	// master 与 jymaster 是同一档位的两种叫法：记录在 jymaster 也要拦 master 列。
	assert.equal(health.isExcluded('a.js', 'tx', 'master'), true)
	assert.equal(health.isExcluded('a.js', 'tx', 'jymaster'), true)
	// 探测失败不延长已剔除格的 TTL
	const before = health.getEntry('a.js', 'kg', 'flac').bannedAt
	health.recordFailure('a.js', 'kg', 'flac', { error: 'probe timeout', probe: true })
	assert.equal(health.getEntry('a.js', 'kg', 'flac').bannedAt, before)
	// 能力变化时清掉旧的“不支持”剔除
	health.clearUnsupported('a.js')
	assert.equal(health.isExcluded('a.js', 'wy', 'hires'), false)
	assert.equal(health.isExcluded('a.js', 'kg', 'flac'), true)
}))

test('failed probes keep only the exact cell excluded and successful probes clear it', withContext(ctx => {
	const { health } = ctx
	health.recordFailure('a.js', 'kg', 'jymaster', { error: 'down' })
	assert.equal(health.isExcluded('a.js', 'kg', 'jymaster'), true)
	assert.equal(health.isExcluded('a.js', 'kw', 'jymaster'), false)
	health.recordFailure('a.js', 'kw', 'jymaster', { error: 'down' })
	assert.equal(health.isExcluded('a.js', 'kw', 'jymaster'), true)
	health.recordFailure('a.js', 'kg', 'jymaster', { error: 'probe timeout', probe: true })
	assert.equal(health.isExcluded('a.js', 'kg', 'jymaster'), true, '无响应继续剔除')
	assert.equal(health.getEntry('a.js', 'kg', 'jymaster').probeAttempts, 1)
	health.recordSuccess('a.js', 'kg', 'jymaster')
	assert.equal(health.isExcluded('a.js', 'kg', 'jymaster'), false)
	assert.equal(health.isExcluded('a.js', 'kw', 'jymaster'), true)
	assert.equal(health.getEntry('a.js', 'kw', 'jymaster').consecutiveFailures, 1, '其他平台不受影响')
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
	// 现在一次失败就会把单元格剔除出路由。
	assert.equal(health.isBanned('a.js', 'kg', 'flac'), true)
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

test('full run() writes per-cell outcomes with platform metadata', withContext(async ctx => {
	const http = require('node:http')
	const { health, sources } = ctx
	const size = 10 * 1024 * 1024
	const mp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.alloc(65536, 0)])
	const server = http.createServer((req, res) => {
		if (req.method === 'HEAD') {
			res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(size) })
			res.end()
			return
		}
		if (req.headers.range === 'bytes=0-2047') {
			res.writeHead(206, {
				'Content-Type': 'audio/mpeg',
				'Content-Range': `bytes 0-2047/${size}`,
				'Content-Length': '2048',
			})
			res.end(mp3.subarray(0, 2048))
			return
		}
		res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(size) })
		res.end(mp3)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	try {
		const url = `http://127.0.0.1:${server.address().port}/a.mp3`
		sources.save('run-fixture.js', `/** @name 体检测试源 */
globalThis.lx.on('request', async ({ action }) => (action === 'musicUrl' ? ${JSON.stringify(url)} : ''))
globalThis.lx.send('inited', { status: true, sources: { kg: { name: '酷狗音乐', type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } })
`)
		const tester = require('../src/admin/tester')
		const done = []
		await tester.run(
			{ scope: 'run-fixture.js', platform: 'kg', quality: '320k', keyword: '晴天', totalTimeout: 15000, loadTimeout: 5000, __searchMusicInfo: async () => ({ name: '晴天', singer: '测试', interval: 240, songmid: '1', hash: '1' }) },
			(event, payload) => { if (event === 'done') done.push(payload) },
		)
		assert.equal(done.length, 1)
		const entry = health.getEntry('run-fixture.js', 'kg', '320k')
		assert.ok(entry, 'run() 必须把带 platform 的结果写进单元格账本')
		assert.ok(entry.lastSuccessAt > 0, '成功结果应写入 lastSuccessAt')
		assert.equal(entry.consecutiveFailures, 0)
	}
	finally {
		await new Promise(resolve => server.close(resolve))
	}
}))

test('background probe calls the exact platform cell and unbans only that cell', withContext(async ctx => {
	const { health } = ctx
	const tester = require('../src/admin/tester')
	const probe = require('../src/admin/quality-probe')
	const originalProbe = tester.probeQuality
	health.recordFailure('a.js', 'kg', 'flac', { error: 'down' })
	health.recordFailure('a.js', 'kw', 'flac', { error: 'down', at: Date.now() - 1000 })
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
		assert.equal(health.isBanned('a.js', 'kw', 'flac'), true)
		assert.equal(health.getEntry('a.js', 'kw', 'flac').consecutiveFailures, 1, '其他平台记录不变')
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
