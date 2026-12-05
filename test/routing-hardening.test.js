'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-routing-hardening-'))
const env = {
	LX_SOURCES_DIR: dir,
	LX_ROUTING_CONFIG_FILE: path.join(dir, '.routing-config.json'),
	LX_SOURCE_PLATFORMS: 'wy',
	LX_SEARCH_WARM: '0',
	LX_ROUTE_SLOTS: '8',
	LX_ROUTE_SOURCE_TRIES: '16',
	LX_ROUTE_QUALITY_TRIES: '8',
	LX_ROUTE_MAX_ATTEMPTS: '32',
	LX_ROUTE_TIMEOUT_MS: '3000',
	LX_ROUTE_CANDIDATE_BUDGET_MS: '1000',
	LX_ROUTE_RUNG_BUDGET_MS: '1000',
	LX_ROUTE_RUNG_FAILURES: '8',
	LX_ROUTE_SOURCE_INFLIGHT: '4',
	LX_CIRCUIT_ENABLED: 'true',
	LX_CIRCUIT_FAILURES: '2',
	LX_CIRCUIT_COOLDOWN_MS: '1000',
}
const previousEnv = {}
for (const [key, value] of Object.entries(env)) {
	previousEnv[key] = process.env[key]
	process.env[key] = value
}

const routing = require('../src/routing-config')
const sources = require('../src/admin/sources')
const logs = require('../src/admin/logs')
const runtimeHealth = require('../src/provider/lx/runtime-health')
const qualityHealth = require('../src/provider/lx/quality-health')
const urlCache = require('../src/provider/lx/url-cache')
const sourceRuntime = require('../src/provider/lx/source-runtime')
const attemptModule = require('../src/provider/lx/attempt')
const providerPath = require.resolve('../src/provider/lx')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async predicate => {
	const limit = Date.now() + 1000
	while (!predicate()) {
		if (Date.now() > limit) throw new Error('condition timeout')
		await sleep(5)
	}
}
const setEnv = values => Object.entries(values).forEach(([key, value]) => { process.env[key] = String(value) })
const sourceFile = name => {
	const file = path.join(dir, name)
	fs.writeFileSync(file, '// test source\n')
	return file
}
const loadProvider = (t, capabilities, implementation) => {
	t.mock.method(sources, 'readCapabilities', () => capabilities)
	t.mock.method(sources, 'readHealth', () => ({}))
	t.mock.method(logs, 'add', () => {})
	t.mock.method(logs, 'appendMatch', () => {})
	t.mock.method(attemptModule, 'ensureReady', async context => {
		context.instance = { sources: {} }
		return context.instance
	})
	t.mock.method(attemptModule, 'attempt', implementation)
	delete require.cache[providerPath]
	return require(providerPath)
}

test.beforeEach(() => {
	for (const file of fs.readdirSync(dir)) {
		if (file.endsWith('.js')) fs.rmSync(path.join(dir, file), { force: true })
	}
	runtimeHealth.reset()
	for (const name of Object.keys(runtimeHealth.snapshot())) runtimeHealth.remove(name)
	qualityHealth.reset()
	urlCache.clear()
	sourceRuntime.runtimeCache.clear()
	routing.reset()
	setEnv(env)
})

test.after(() => {
	fs.rmSync(dir, { recursive: true, force: true })
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
})

test('half-open permits are token-bound and stale results cannot change a newer probe', t => {
	let now = Date.now()
	t.mock.method(Date, 'now', () => now)
	runtimeHealth.recordFailure('source.js', { error: 'timeout' })
	runtimeHealth.recordFailure('source.js', { error: 'timeout' })
	now += 1001
	const first = runtimeHealth.canAttempt('source.js')
	assert.equal(first.halfOpen, true)
	assert.equal(runtimeHealth.releaseHalfOpen('source.js', { id: 'wrong' }), false)
	assert.equal(runtimeHealth.releaseHalfOpen('source.js', first.token), true)
	const second = runtimeHealth.canAttempt('source.js')
	assert.equal(second.ok, true)
	runtimeHealth.recordFailure('source.js', { error: 'late', token: first.token })
	assert.equal(runtimeHealth.snapshotOne('source.js').circuit, 'half-open')
	runtimeHealth.recordSuccess('source.js', { ms: 20, token: second.token })
	assert.equal(runtimeHealth.snapshotOne('source.js').circuit, 'closed')
	const explained = runtimeHealth.snapshotOne('source.js')
	for (const key of ['successRate', 'prior', 'latencyPenalty', 'recencyWeight']) assert.equal(typeof explained[key], 'number')
})

test('index ignores an open runtime circuit instead of returning a half-open skip', async t => {
	// Two failures are enough to open the legacy circuit under this env.
	runtimeHealth.recordFailure('only.js', { error: 'timeout' })
	runtimeHealth.recordFailure('only.js', { error: 'timeout' })
	assert.equal(runtimeHealth.snapshotOne('only.js').circuit, 'open')
	sourceFile('only.js')
	let calls = 0
	const provider = loadProvider(t, {
		'only.js': { platforms: { wy: { qualitys: ['flac'] } } },
	}, async (context, platform, quality) => {
		calls += 1
		return { url: `https://cdn.example/${quality}.flac`, platform, quality }
	})
	assert.equal(await provider.check({ id: 'open-circuit', name: 'song' }, { level: 'lossless' }), 'https://cdn.example/flac.flac')
	assert.ok(calls >= 1)
})

test('reset invalidates outstanding normal permits', () => {
	const permit = runtimeHealth.canAttempt('source.js')
	assert.equal(permit.ok, true)
	runtimeHealth.reset('source.js')
	runtimeHealth.recordSuccess('source.js', { ms: 20, token: permit.token })
	assert.equal(runtimeHealth.snapshotOne('source.js').successes, 0)
	assert.equal(runtimeHealth.snapshotOne('source.js').failures, 0)
})

test('unsupported high-quality candidates do not consume the fallback attempt budget', async t => {
	setEnv({ LX_ROUTE_MAX_ATTEMPTS: '1' })
	sourceFile('flac-only.js')
	let calls = 0
	const provider = loadProvider(t, {
		'flac-only.js': { platforms: { wy: { qualitys: ['flac'] } } },
	}, async (context, platform, quality) => {
		calls += 1
		if (quality !== 'flac') return { skip: true, reason: '音质未声明' }
		return { url: 'https://cdn.example/fallback.flac', platform, quality: 'flac' }
	})
	assert.equal(await provider.check({ id: 'unsupported-high', name: 'song' }, { level: 'hires' }), 'https://cdn.example/fallback.flac')
	assert.equal(calls, 1, '不支持的阶梯在规划期过滤，只调用可用的 FLAC 档')
})

test('failed high label is not retried without resolution evidence', async t => {
	sourceFile('hires-stage.js')
	sourceFile('flac-fallback.js')
	const calls = []
	const provider = loadProvider(t, {
		'hires-stage.js': { platforms: { wy: { qualitys: ['hires'] } } },
		'flac-fallback.js': { platforms: { wy: { qualitys: ['flac'] } } },
	}, async (context, platform, quality) => {
		calls.push(`${context.name}:${quality}`)
		if (context.name === 'hires-stage.js')
			return { error: '音质不符：声明 hires，实际只有约 128 kbps MP3', quality: 'hires' }
		return { url: 'https://cdn.example/fallback.flac', platform, quality: 'flac' }
	})
	const url = await provider.check({ id: 'quality-key', name: 'song' }, { level: 'hires' })
	assert.equal(url, 'https://cdn.example/fallback.flac')
	assert.deepEqual(calls, ['hires-stage.js:hires', 'flac-fallback.js:flac'])
	const hires = qualityHealth.getEntry('hires-stage.js', 'wy', 'hires')
	assert.equal(hires && hires.consecutiveFailures, 1)
	assert.equal(qualityHealth.getEntry('hires-stage.js', 'wy', 'flac24bit'), null)
})

test('hedge limits concurrent attempts within each quality stage', async t => {
	setEnv({ LX_ROUTE_HEDGE: '1' })
	for (const name of ['one.js', 'two.js', 'three.js', 'four.js']) sourceFile(name)
	let active = 0
	const activeByQuality = new Map()
	const maxByQuality = new Map()
	const capabilities = {}
	for (const name of ['one.js', 'two.js', 'three.js', 'four.js']) {
		capabilities[name] = { platforms: { wy: { qualitys: ['flac'] } } }
	}
	const provider = loadProvider(t, capabilities, async (context, platform, quality) => {
		active += 1
		activeByQuality.set(quality, (activeByQuality.get(quality) || 0) + 1)
		maxByQuality.set(quality, Math.max(maxByQuality.get(quality) || 0, activeByQuality.get(quality)))
		await sleep(30)
		active -= 1
		activeByQuality.set(quality, activeByQuality.get(quality) - 1)
		return { url: `https://cdn.example/${context.name}.flac`, platform, quality }
	})
	await provider.check({ id: 'hedge-limit', name: 'song' }, { level: 'lossless' })
	assert.ok(maxByQuality.size > 0)
	for (const [quality, count] of maxByQuality) assert.ok(count <= 1, `${quality} 并发超过 hedge 上限`)
})

test('cache hits revalidate quality floor, blacklist, platform switch and source mtime', () => {
	const file = sourceFile('cached.js')
	const mtime = fs.statSync(file).mtimeMs
	sourceRuntime.runtimeCache.set(`${file}:${mtime}`, {})
	const info = { id: 'cached-song' }
	const value = { url: 'https://cdn.example/a.flac', source: 'cached.js', sourceFile: file, platform: 'wy', quality: 'flac' }
	urlCache.set(info, 'hires', value)
	assert.equal(urlCache.get(info, 'hires', { minQuality: 'hires' }), null)
	urlCache.set(info, 'hires', Object.assign({}, value, { quality: 'hires' }))
	assert.equal(urlCache.get(info, 'hires').url, value.url)
	routing.update({ blocked: ['cached.js|wy'] })
	assert.equal(urlCache.get(info, 'hires', { minQuality: 'hires' }), null)
	routing.update({ blocked: [], platforms: { wy: false } })
	assert.equal(urlCache.get(info, 'hires', { minQuality: 'hires' }), null)
	routing.reset()
	urlCache.set(info, 'hires', Object.assign({}, value, { quality: 'hires' }))
	const changed = new Date(mtime + 5000)
	fs.utimesSync(file, changed, changed)
	assert.equal(urlCache.get(info, 'hires', { minQuality: 'hires' }), null)
})

test('lower stages cannot start before the current stage is decided', async t => {
	sourceFile('a-high.js')
	sourceFile('b-low.js')
	let resolveHigh
	let lowFinished = false
	const provider = loadProvider(t, {
		'a-high.js': { platforms: { wy: { qualitys: ['hires', 'flac'] } } },
		'b-low.js': { platforms: { wy: { qualitys: ['flac', '320k'] } } },
	}, async (context, platform, quality) => {
		if (context.name === 'a-high.js' && quality === 'hires') {
			return new Promise(resolve => { resolveHigh = resolve })
		}
		if (context.name === 'b-low.js' && quality === 'flac') {
			lowFinished = true
			return { url: 'https://cdn.example/low.flac', platform, quality: 'flac' }
		}
		return { skip: true }
	})
	const pending = provider.check({ id: 'barrier', name: 'song' }, { level: 'hires' })
	await waitFor(() => Boolean(resolveHigh))
	await new Promise(resolve => setTimeout(resolve, 30))
	assert.equal(lowFinished, false, '下一档不能在高档仍等待时提前启动')
	resolveHigh({ url: 'https://cdn.example/high.flac', platform: 'wy', quality: 'hires' })
	assert.equal(await pending, 'https://cdn.example/high.flac')
	assert.equal(lowFinished, false)
})

test('the absolute deadline releases a slow high tier and accepts the waiting low tier', async t => {
	setEnv({ LX_ROUTE_TIMEOUT_MS: '1000', LX_ROUTE_CANDIDATE_BUDGET_MS: '1000', LX_ROUTE_RUNG_BUDGET_MS: '1000' })
	sourceFile('a-high.js')
	sourceFile('b-low.js')
	let lowFinished = false
	const provider = loadProvider(t, {
		'a-high.js': { platforms: { wy: { qualitys: ['hires', 'flac'] } } },
		'b-low.js': { platforms: { wy: { qualitys: ['flac', '320k'] } } },
	}, async (context, platform, quality) => {
		if (context.name === 'a-high.js' && quality === 'hires') return new Promise(() => {})
		if (context.name === 'b-low.js' && quality === 'flac') {
			lowFinished = true
			return { url: 'https://cdn.example/low.flac', platform, quality: 'flac' }
		}
		return { skip: true }
	})
	const started = Date.now()
	const url = await provider.check({ id: 'deadline', name: 'song' }, { level: 'hires' })
	await waitFor(() => lowFinished)
	assert.equal(url, 'https://cdn.example/low.flac')
	assert.ok(Date.now() - started < 1800)
})

test('parallel launches cannot exceed maxAttempts', async t => {
	setEnv({ LX_ROUTE_MAX_ATTEMPTS: '2' })
	for (const name of ['a.js', 'b.js', 'c.js']) sourceFile(name)
	let calls = 0
	const provider = loadProvider(t, Object.fromEntries(['a.js', 'b.js', 'c.js'].map(name => [name, {
		platforms: { wy: { qualitys: ['flac'] } },
	}])), async () => {
		calls += 1
		await sleep(20)
		return { error: 'failed' }
	})
	await assert.rejects(provider.check({ id: 'budget', name: 'song' }, { level: 'lossless' }))
	assert.equal(calls, 2)
})

test('concurrent requests both reach the source', async t => {
	sourceFile('only.js')
	let calls = 0
	const provider = loadProvider(t, {
		'only.js': { platforms: { wy: { qualitys: ['flac'] } } },
	}, async (context, platform, quality) => {
		calls += 1
		await sleep(25)
		return { error: 'failed' }
	})
	const results = await Promise.allSettled([
		provider.check({ id: 'rate-a', name: 'song' }, { level: 'lossless' }),
		provider.check({ id: 'rate-b', name: 'song' }, { level: 'lossless' }),
	])
	assert.ok(results.every(result => result.status === 'rejected'))
	assert.ok(calls >= 2, `both requests should reach the source; calls=${calls}`)
})

test('ready/search/probe honor an absolute deadline', async t => {
	const past = Date.now() - 1
	const context = { file: 'ready.js', ready: Promise.resolve({ sources: { wy: { qualitys: ['flac'] } } }) }
	await assert.rejects(attemptModule.attempt(context, 'wy', 'flac', { id: 'x' }, () => new Promise(() => {}), new Set(), past, {}), /超时/)

	const requestPath = require.resolve('../src/request')
	const probePath = require.resolve('../src/provider/lx/probe')
	const originalRequest = require.cache[requestPath].exports
	require.cache[requestPath].exports = () => new Promise(() => {})
	delete require.cache[probePath]
	try {
		const { probe } = require(probePath)
		const started = Date.now()
		const result = await probe('https://cdn.example/song.flac', { deadline: started + 30 })
		assert.equal(result.ok, false)
		assert.equal(result.error, '探测超时')
		assert.ok(Date.now() - started < 300)
	}
	finally {
		require.cache[requestPath].exports = originalRequest
		delete require.cache[probePath]
	}
})
