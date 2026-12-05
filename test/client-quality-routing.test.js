'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-client-quality-'))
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
	LX_ROUTE_CANDIDATE_BUDGET_MS: '500',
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

test('客户端每个档位都从自己的精确阶梯开始，不二次升级', async t => {
	fs.writeFileSync(path.join(dir, 'all-quality.js'), '// test source\n')
	const calls = []
	const provider = loadProvider(t, {
		'all-quality.js': { platforms: { wy: { qualitys: ['master', 'hires', 'flac24bit', 'flac', '320k', 'jyeffect', 'sky', 'vivid', 'atmos', 'atmos_plus'] } } },
	}, async (context, platform, quality) => {
		calls.push(quality)
		return { url: `https://cdn.example/${quality}`, platform, quality }
	})
	const cases = [
		['jymaster', 'master'], ['hires', 'hires'], ['lossless', 'flac'],
		['jyeffect', 'jyeffect'], ['sky', 'sky'], ['vivid', 'vivid'],
		['atmos', 'atmos'], ['atmos_plus', 'atmos_plus'], ['exhigh', '320k'],
	]
	for (const [level, expected] of cases) {
		const before = calls.length
		const url = await provider.check({ id: `switch-${level}`, name: 'song' }, { level })
		assert.equal(url, `https://cdn.example/${expected}`)
		assert.deepEqual(calls.slice(before), [expected], `${level} must start at ${expected}`)
	}
})

test('没有能力声明的旧脚本只在最终保底档尝试', async t => {
	fs.writeFileSync(path.join(dir, 'legacy.js'), '// legacy source\n')
	const calls = []
	const provider = loadProvider(t, {}, async (context, platform, quality) => {
		if (quality !== '320k') return { skip: true, reason: '音质未声明' }
		calls.push(quality)
		return { url: `https://cdn.example/${quality}`, platform, quality }
	})
	const url = await provider.check({ id: 'legacy-song', name: 'song' }, { level: 'hires' })
	assert.equal(url, 'https://cdn.example/320k')
	assert.deepEqual(calls, ['320k'])
})

test('真实 FLAC 分辨率满足下一档时允许一次降级重试', async t => {
	fs.writeFileSync(path.join(dir, 'flac24.js'), '// test source\n')
	const calls = []
	const provider = loadProvider(t, {
		'flac24.js': { platforms: { wy: { qualitys: ['jyeffect', 'hires'] } } },
	}, async (context, platform, quality) => {
		calls.push(quality)
		if (quality === 'jyeffect') return {
			error: '音质不符：空间音频要求 24bit/48kHz，实际 24bit/44100Hz FLAC',
			quality: 'jyeffect',
			probe: { flac: true, bitsPerSample: 24, sampleRate: 44100 },
		}
		return { url: 'https://cdn.example/24bit.flac', platform, quality: 'hires' }
	})
	const url = await provider.check({ id: 'flac24-song', name: 'song' }, { level: 'jyeffect' })
	assert.equal(url, 'https://cdn.example/24bit.flac')
	assert.deepEqual(calls, ['jyeffect', 'flac24bit'])
})
