'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-speed-'))
const saved = {}
const env = {
	LX_SOURCES_DIR: dir,
	LX_ROUTING_CONFIG_FILE: path.join(dir, '.routing-config.json'),
	LX_SOURCE_PLATFORMS: 'wy',
	LX_SOURCE_FOLLOW_LEVEL: 'true',
	LX_ROUTE_TIMEOUT_MS: '3000',
	LX_ROUTE_MAX_ATTEMPTS: '12',
	LX_ROUTE_SOURCE_TRIES: '3',
	LX_ROUTE_QUALITY_TRIES: '1',
	LX_ROUTE_RUNG_FAILURES: '2',
	LX_ROUTE_SLOTS: '2',
	LX_ROUTE_HEDGE: '2',
	LX_ROUTE_HEDGE_DELAY_MS: '120',
	LX_SWITCH_INTERACTIVE_TIMEOUT_MS: '3000',
	LX_SWITCH_FAST_DELIVER_MS: '1000',
	LX_SEARCH_WARM: '0',
}
for (const [key, value] of Object.entries(env)) { saved[key] = process.env[key]; process.env[key] = value }

const sources = require('../src/admin/sources')
const logs = require('../src/admin/logs')
const runtimeHealth = require('../src/provider/lx/runtime-health')
const qualityHealth = require('../src/provider/lx/quality-health')
const urlCache = require('../src/provider/lx/url-cache')
const runtime = require('../src/provider/lx/source-runtime')
const attempt = require('../src/provider/lx/attempt')
const providerPath = require.resolve('../src/provider/lx')
const matchModule = require('../src/provider/match')

const sourceCap = (...names) => {
	const capabilities = {}
	for (const name of names) capabilities[name] = { platforms: { wy: { qualitys: ['flac'] } } }
	return capabilities
}

const writeSource = name => {
	const file = path.join(dir, name)
	fs.writeFileSync(file, `// ${name}\n`)
	return file
}

const loadProvider = (t, capabilities, implementation) => {
	t.mock.method(sources, 'readCapabilities', () => capabilities)
	t.mock.method(sources, 'readHealth', () => ({}))
	t.mock.method(logs, 'add', () => {})
	t.mock.method(logs, 'appendMatch', () => {})
	t.mock.method(attempt, 'ensureReady', async context => {
		context.instance = { sources: {} }
		return context.instance
	})
	t.mock.method(attempt, 'attempt', implementation)
	delete require.cache[providerPath]
	return require(providerPath)
}

const flacDetail = (overrides = {}) => Object.assign({
	url: 'https://cdn.example/song.flac',
	platform: 'wy',
	quality: 'flac',
	spec: '16bit/44.1kHz',
	specTier: 'flac',
	codec: 'flac',
	type: 'audio/flac',
	size: 30 * 1024 * 1024,
	br: 1000000,
	sampleRate: 44100,
	bitsPerSample: 16,
	channels: 2,
}, overrides)

test.beforeEach(() => {
	for (const file of fs.readdirSync(dir)) {
		if (file.endsWith('.js') || file.startsWith('.url-cache')) fs.rmSync(path.join(dir, file), { force: true })
	}
	runtimeHealth.reset()
	for (const name of Object.keys(runtimeHealth.snapshot())) runtimeHealth.remove(name)
	qualityHealth.reset()
	urlCache.clear()
	runtime.runtimeCache.clear()
	require('../src/routing-config').reset()
})

test.after(() => {
	fs.rmSync(dir, { recursive: true, force: true })
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
})

test('detailed LX metadata builds the same FLAC response without a second probe', () => {
	const detailed = flacDetail({ size: 35 * 1024 * 1024, sampleRate: 192000, bitsPerSample: 24, spec: '24bit/192kHz', specTier: 'jymaster' })
	const master = matchModule.fromDetailed(detailed, 240000, { level: 'jymaster' })
	assert.ok(master)
	assert.equal(master.codec, 'flac')
	assert.equal(master.level, 'jymaster')
	assert.equal(master.sampleRate, 192000)
	assert.equal(master.bitsPerSample, 24)
	assert.equal(master.channels, 2)
	assert.ok(master.br > 0)

	const lossless = matchModule.fromDetailed(detailed, 240000, { level: 'lossless' })
	assert.equal(lossless.level, 'lossless')

	const downgraded = matchModule.fromDetailed(flacDetail(), 240000, { level: 'jymaster' })
	assert.equal(downgraded.level, 'lossless')

	const mp3 = matchModule.fromDetailed({
		url: 'https://cdn.example/song.mp3', quality: '320k', codec: 'mp3', type: 'audio/mpeg',
		size: 9 * 1024 * 1024,
	}, 240000, { level: 'exhigh' })
	assert.equal(mp3.level, '320k')
	assert.equal(mp3.br, 320000)

	// 跨档缓存复用：请求 higher(192k) 命中 320k 缓存时，响应档位可以封顶为
	// 请求档位，但码率应按缓存实际 320k 标注，不能按文件大小算成 321k。
	const reused = matchModule.fromDetailed({
		url: 'https://cdn.example/song.mp3', quality: '192k', actualQuality: '320k', codec: 'mp3', type: 'audio/mpeg',
		size: 10792943,
	}, 269000, { level: 'higher' })
	assert.equal(reused.level, '320k')
	assert.equal(reused.br, 320000)

	assert.equal(matchModule.fromDetailed(flacDetail({ sampleRate: 0 }), 240000, { level: 'lossless' }), null)
})

test('provider.match skips the old Range probe when LX returns complete metadata', async () => {
	const findPath = require.resolve('../src/provider/find')
	const requestPath = require.resolve('../src/request')
	const lxPath = require.resolve('../src/provider/lx')
	const matchPath = require.resolve('../src/provider/match')
	const savedModules = {}
	for (const key of [findPath, requestPath, lxPath, matchPath]) savedModules[key] = require.cache[key]
	let probeCalls = 0
	const detailed = flacDetail({ size: 35 * 1024 * 1024, sampleRate: 192000, bitsPerSample: 24, spec: '24bit/192kHz', specTier: 'jymaster' })
	try {
		require.cache[findPath] = { id: findPath, filename: findPath, loaded: true, exports: async () => ({ id: 1, name: 'song', duration: 240000 }) }
		require.cache[lxPath] = {
			id: lxPath, filename: lxPath, loaded: true,
			exports: { check: async () => detailed.url, checkDetailed: async () => detailed },
		}
		require.cache[requestPath] = {
			id: requestPath, filename: requestPath, loaded: true,
			exports: (...args) => { probeCalls += 1; return Promise.reject(new Error('unexpected probe ' + JSON.stringify(args))) },
		}
		delete require.cache[matchPath]
		const freshMatch = require(matchPath)
		const song = await freshMatch(1, ['lx'], { level: 'jymaster' })
		assert.equal(probeCalls, 0)
		assert.equal(song.url, detailed.url)
		assert.equal(song.level, 'jymaster')
		assert.equal(song.codec, 'flac')
	}
	finally {
		for (const [key, value] of Object.entries(savedModules)) {
			if (value) require.cache[key] = value
			else delete require.cache[key]
		}
		delete require.cache[matchPath]
	}
})

test('fresh URL cache hit returns audio metadata without calling any source', async t => {
	const file = writeSource('cached.js')
	const provider = loadProvider(t, sourceCap('cached.js'), async () => { throw new Error('source should not be called') })
	const info = { id: 'cache-song-1', name: 'cached song', duration: 240000 }
	urlCache.set(info, 'flac', Object.assign(flacDetail(), {
		source: 'cached.js', sourceFile: file, size: 30000000,
	}))
	const result = await provider.checkDetailed(info, { level: 'lossless' })
	assert.equal(result.url, 'https://cdn.example/song.flac')
	assert.equal(result.codec, 'flac')
	assert.equal(result.size, 30000000)
	assert.equal(result.sampleRate, 44100)
	assert.equal(result.bitsPerSample, 16)
	assert.equal(result.channels, 2)
})

test('interactive quality switch launches a delayed hedge from a different source', async t => {
	writeSource('a.js')
	writeSource('b.js')
	writeSource('c.js')
	const calls = []
	const provider = loadProvider(t, sourceCap('a.js', 'b.js', 'c.js'), async (context, platform, quality) => {
		calls.push({ source: context.name, at: Date.now() })
		if (calls.length === 1) {
			await new Promise(resolve => setTimeout(resolve, 600))
			return flacDetail({ url: 'https://cdn.example/first.flac', platform, quality })
		}
		return flacDetail({ url: 'https://cdn.example/second.flac', platform, quality })
	})
	const startedAt = Date.now()
	const result = await provider.checkDetailed({ id: 'hedge-song-1', name: 'hedge song' }, { level: 'lossless' })
	const elapsed = Date.now() - startedAt
	assert.equal(result.url, 'https://cdn.example/second.flac')
	assert.equal(calls.length, 2)
	assert.ok(calls[1].at - calls[0].at >= 100, `second attempt launched too early: ${calls[1].at - calls[0].at}ms`)
	assert.notEqual(calls[0].source, calls[1].source, 'hedge should prefer a different source')
	assert.ok(elapsed < 550, `hedged switch took ${elapsed}ms`)
})

test('fast first attempt does not trigger an unnecessary hedge', async t => {
	writeSource('a.js')
	writeSource('b.js')
	writeSource('c.js')
	let calls = 0
	const provider = loadProvider(t, sourceCap('a.js', 'b.js', 'c.js'), async (context, platform, quality) => {
		calls += 1
		await new Promise(resolve => setTimeout(resolve, 20))
		return flacDetail({ url: 'https://cdn.example/fast.flac', platform, quality })
	})
	const result = await provider.checkDetailed({ id: 'hedge-song-2', name: 'fast song' }, { level: 'lossless' })
	assert.equal(result.url, 'https://cdn.example/fast.flac')
	assert.equal(calls, 1)
})