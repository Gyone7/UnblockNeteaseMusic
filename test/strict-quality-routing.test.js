'use strict'

// 严格取链回归：
// 1. 没有声明当前档位/平台的格子不能进入候选；
// 2. 当前列所有支持该档位的格子都要依次尝试，全部失败后才进入下一档；
// 3. 每档候选不再只截取前 12 个。

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-strict-route-'))
const saved = {}
const env = {
	LX_SOURCES_DIR: dir,
	LX_ROUTING_CONFIG_FILE: path.join(dir, '.routing-config.json'),
	LX_SOURCE_PLATFORMS: 'kg,wy',
	LX_SOURCE_FOLLOW_LEVEL: 'true',
	LX_ROUTE_TIMEOUT_MS: '3000',
	LX_ROUTE_MAX_ATTEMPTS: '24',
	LX_ROUTE_SOURCE_TRIES: '8',
	LX_ROUTE_QUALITY_TRIES: '2',
	LX_ROUTE_RUNG_FAILURES: '2',
	LX_ROUTE_CANDIDATE_BUDGET_MS: '300',
	LX_ROUTE_HEDGE_DELAY_MS: '20',
	LX_ROUTE_SLOTS: '4',
	LX_ROUTE_HEDGE: '4',
	LX_SWITCH_INTERACTIVE_TIMEOUT_MS: '3000',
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

test.beforeEach(() => {
	for (const file of fs.readdirSync(dir)) if (file.endsWith('.js')) fs.rmSync(path.join(dir, file), { force: true })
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

test('未声明母带的平台不会进入候选，所有支持的母带格子都失败后才降到 Hi-Res', async t => {
	for (const name of ['master-a.js', 'master-b.js', 'wrong-platform.js', 'hires.js']) {
		fs.writeFileSync(path.join(dir, name), `// ${name}\n`)
	}
	const calls = []
	const provider = loadProvider(t, {
		'master-a.js': { platforms: { wy: { qualitys: ['master', 'hires'] } } },
		'master-b.js': { platforms: { wy: { qualitys: ['master', 'hires'] } } },
		'wrong-platform.js': { platforms: { kg: { qualitys: ['master'] }, wy: { qualitys: ['320k'] } } },
		'hires.js': { platforms: { wy: { qualitys: ['hires', 'flac'] } } },
	}, async (context, platform, quality) => {
		calls.push(`${context.name}:${platform}:${quality}`)
		if (quality === 'master') return { error: '音质不符：未达母带', platform, quality }
		return { url: 'https://cdn.example/hires.flac', platform, quality: 'hires' }
	})
	const result = await provider.checkDetailed({ id: 'strict-1', name: 'song', duration: 200000 }, { level: 'jymaster' })
	assert.equal(result.quality, 'hires')
	assert.ok(!calls.includes('wrong-platform.js:wy:master'), '未声明 wy/master 的格子不能进入候选')
	const firstHires = calls.findIndex(item => item.endsWith(':hires'))
	assert.ok(firstHires > 0)
	const masterCalls = calls.slice(0, firstHires)
	assert.ok(masterCalls.includes('master-a.js:wy:master'))
	assert.ok(masterCalls.includes('master-b.js:wy:master'))
	assert.ok(masterCalls.includes('wrong-platform.js:kg:master'))
	assert.ok(masterCalls.every(item => item.endsWith(':master')), '必须先把当前母带列所有支持格子试完才降级')
})

test('当前档位候选超过 12 个时不被截断，全部尝试完才降级', async t => {
	const capabilities = {}
	const names = []
	for (let i = 0; i < 13; i += 1) {
		const name = `s${String(i).padStart(2, '0')}.js`
		names.push(name)
		fs.writeFileSync(path.join(dir, name), `// ${name}\n`)
		capabilities[name] = { platforms: { wy: { qualitys: ['master'] } } }
	}
	capabilities['fallback.js'] = { platforms: { wy: { qualitys: ['hires'] } } }
	fs.writeFileSync(path.join(dir, 'fallback.js'), '// fallback.js\n')
	const masterCalls = []
	const provider = loadProvider(t, capabilities, async (context, platform, quality) => {
		if (quality === 'master') {
			masterCalls.push(context.name)
			return { error: 'failed', platform, quality }
		}
		return { url: 'https://cdn.example/hires.flac', platform, quality: 'hires' }
	})
	const result = await provider.checkDetailed({ id: 'strict-2', name: 'song', duration: 200000 }, { level: 'jymaster' })
	assert.equal(result.quality, 'hires')
	assert.equal(masterCalls.length, 13, '13 个支持的母带格子都应被尝试，不能被 12 个上限截断')
	assert.deepEqual([...masterCalls].sort(), names.sort())
})

test('母带列拿到的低档兜底不能跳过 Hi-Res 列', async t => {
	for (const name of ['master-a.js', 'master-b.js', 'hires.js']) fs.writeFileSync(path.join(dir, name), `// ${name}\n`)
	const calls = []
	const provider = loadProvider(t, {
		'master-a.js': { platforms: { wy: { qualitys: ['master', 'hires'] } } },
		'master-b.js': { platforms: { wy: { qualitys: ['master', 'hires'] } } },
		'hires.js': { platforms: { wy: { qualitys: ['hires', 'flac'] } } },
	}, async (context, platform, quality) => {
		calls.push(`${context.name}:${quality}`)
		if (quality === 'master') return { url: 'https://cdn.example/flac.flac', platform, quality: 'flac' }
		if (quality === 'hires') return { url: 'https://cdn.example/hires.flac', platform, quality: 'hires' }
		return { url: 'https://cdn.example/low.flac', platform, quality: 'flac' }
	})
	const result = await provider.checkDetailed({ id: 'strict-3', name: 'song', duration: 200000 }, { level: 'jymaster' })
	assert.equal(result.quality, 'hires')
	const firstHires = calls.findIndex(item => item.endsWith(':hires'))
	assert.ok(firstHires > 0)
	assert.ok(calls.slice(0, firstHires).every(item => item.endsWith(':master')), '母带列低档结果不能提前结束取链')
	assert.ok(calls.slice(0, firstHires).includes('master-a.js:master'))
	assert.ok(calls.slice(0, firstHires).includes('master-b.js:master'))
})

test('请求失败的单元格被剔除，下一次请求不再尝试它', async t => {
	fs.writeFileSync(path.join(dir, 's.js'), '// s.js\n')
	let masterCalls = 0
	let flacCalls = 0
	const provider = loadProvider(t, {
		's.js': { platforms: { wy: { qualitys: ['master', 'flac'] } } },
	}, async (context, platform, quality) => {
		if (quality === 'master') {
			masterCalls += 1
			return { error: 'failed', platform, quality }
		}
		flacCalls += 1
		return { url: 'https://cdn.example/low.flac', platform, quality: 'flac' }
	})
	const info = { id: 'strict-4', name: 'song', duration: 200000 }
	const first = await provider.checkDetailed(info, { level: 'jymaster' })
	assert.equal(first.quality, 'flac')
	assert.equal(masterCalls, 1)
	assert.equal(qualityHealth.isExcluded('s.js', 'wy', 'master'), true)
	assert.equal(qualityHealth.snapshot().excluded.some(item => item.source === 's.js' && item.platform === 'wy' && item.quality === 'master' && item.reason === 'request'), true)
	urlCache.clear()
	const result = await provider.checkDetailed(info, { level: 'jymaster' })
	assert.equal(result.quality, 'flac')
	assert.equal(masterCalls, 1, '已剔除的母带单元格不再参与下一次取链')
	assert.equal(flacCalls, 2)
})

test('测试判定的降级与不支持单元格同样不参与取链', async t => {
	fs.writeFileSync(path.join(dir, 's.js'), '// s.js\n')
	const calls = []
	const provider = loadProvider(t, {
		's.js': { platforms: { wy: { qualitys: ['master', 'hires', 'flac'] } } },
	}, async (context, platform, quality) => {
		calls.push(quality)
		if (quality === 'flac') return { url: 'https://cdn.example/low.flac', platform, quality: 'flac' }
		return { error: 'failed', platform, quality }
	})
	qualityHealth.recordFailure('s.js', 'wy', 'master', { error: '降级', reason: 'degraded', by: 'test' })
	qualityHealth.recordUnsupported('s.js', 'wy', 'hires', { error: '未声明', by: 'test' })
	const result = await provider.checkDetailed({ id: 'strict-7', name: 'song', duration: 200000 }, { level: 'jymaster' })
	assert.equal(result.quality, 'flac')
	assert.deepEqual(calls, ['flac'], '已剔除的降级/不支持档位不能被再次尝试')
})

test('母带列成功回显 jymaster 时也记到当前列成功排序', async t => {
	fs.writeFileSync(path.join(dir, 's.js'), '// s.js\n')
	const provider = loadProvider(t, {
		's.js': { platforms: { wy: { qualitys: ['master', 'hires', 'flac'] } } },
	}, async (context, platform, quality) => {
		if (quality === 'master') return { url: 'https://cdn.example/master.flac', platform, quality: 'jymaster' }
		return { error: 'failed', platform, quality }
	})
	const info = { id: 'strict-6', name: 'song', duration: 200000 }
	const result = await provider.checkDetailed(info, { level: 'jymaster' })
	assert.equal(result.quality, 'jymaster')
	const entry = qualityHealth.getEntry('s.js', 'wy', 'master')
	assert.ok(entry && entry.lastSuccessAt > 0, 'master 列应记录这次成功，下一次才能排到前面')
})

test('同音质并发先成功先交付，下次请求成功格排到前面', async t => {
	fs.writeFileSync(path.join(dir, 'a-slow.js'), '// a-slow.js\n')
	fs.writeFileSync(path.join(dir, 'b-fast.js'), '// b-fast.js\n')
	const calls = []
	const provider = loadProvider(t, {
		'a-slow.js': { platforms: { wy: { qualitys: ['master', 'flac'] } } },
		'b-fast.js': { platforms: { wy: { qualitys: ['master', 'flac'] } } },
	}, async (context, platform, quality) => {
		calls.push(`${context.name}:${quality}`)
		if (context.name === 'a-slow.js') {
			await new Promise(resolve => setTimeout(resolve, 200))
			return { error: 'slow failed', platform, quality }
		}
		if (quality === 'master') return { url: 'https://cdn.example/fast-master.flac', platform, quality: 'master' }
		return { error: 'failed', platform, quality }
	})
	const info = { id: 'strict-5', name: 'song', duration: 200000 }
	const startedAt = Date.now()
	const first = await provider.checkDetailed(info, { level: 'jymaster' })
	const elapsed = Date.now() - startedAt
	assert.equal(first.url, 'https://cdn.example/fast-master.flac')
	assert.ok(elapsed < 150, `应先交付先成功的 fast 结果，实际等待 ${elapsed}ms`)
	assert.deepEqual(calls.slice(0, 2), ['a-slow.js:master', 'b-fast.js:master'])
	// 清掉直链缓存，模拟下一次新请求：上次成功的 fast 格应排到第一位。
	urlCache.clear()
	calls.length = 0
	await provider.checkDetailed(info, { level: 'jymaster' })
	assert.equal(calls[0], 'b-fast.js:master', '上次成功的格子应排在列首')
})