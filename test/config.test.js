'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-config-'))
process.env.LX_SOURCES_DIR = dir
process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
const config = require('../src/config')
const routingConfig = require('../src/routing-config')
test.after(() => {
	fs.rmSync(dir, { recursive: true, force: true })
	delete process.env.LX_SOURCES_DIR
	delete process.env.LX_ROUTING_CONFIG_FILE
})

const clear = names => names.forEach(name => delete process.env[name])

test('defaults match the shipped deployment', () => {
	clear([
		'LX_ADMIN_PORT', 'LX_ADMIN_BIND', 'LX_PROXY_PORT',
		'LX_URL_CACHE_MAX', 'LX_RUNTIME_CACHE_MAX', 'LX_CIRCUIT_FAILURES',
		'LX_ROUTE_MAX_ATTEMPTS', 'LX_ROUTE_SOURCE_TRIES',
		'LX_PROBE_HEAD_TIMEOUT_MS', 'LX_PROBE_GET_TIMEOUT_MS',
		'LX_LOG_QUOTA_SOURCE', 'LX_LOG_QUOTA_OTHER', 'LX_UPDATE_CHECK_INTERVAL_MS',
		'LX_ALL_SOURCES_LIMIT', 'LX_GITHUB_AUTO_IMPORT', 'LX_GITHUB_AUTO_REPOS',
		'LX_GITHUB_AUTO_IMPORT_LIMIT', 'LX_GITHUB_AUTO_IMPORT_MIN_SCORE',
		'LX_GITHUB_RATE_LIMIT', 'LX_GITHUB_RATE_WINDOW_MS', 'LX_GITHUB_MIRRORS', 'LX_GITHUB_API_MIRRORS',
	])
	assert.equal(config.admin.port, 8088)
	assert.equal(config.admin.bind, '0.0.0.0')
	assert.equal(config.proxy.port, '8080:8081')
	assert.deepEqual(config.sources.platforms, ['kg', 'kw', 'tx', 'mg', 'wy'])
	assert.equal(config.cache.urlMax, 200)
	assert.equal(config.cache.runtimeMax, 24)
	assert.equal(config.circuit.failures, 3)
	assert.equal(config.route.maxAttempts, 128)
	assert.equal(config.route.sourceTries, 3)
	assert.equal(config.probe.headTimeoutMs, 1800)
	assert.equal(config.probe.getTimeoutMs, 2800)
	assert.equal(config.logs.quotaSource, 300)
	assert.equal(config.logs.quotaOther, 100)
	assert.equal(config.scheduler.intervalMs, 0)
	assert.equal(config.route.hedge, 4)
	assert.equal(config.route.hedgeDelayMs, 600)
	assert.equal(config.route.fastDeliverMs, 3000)
	assert.equal(config.route.searchWarm, false)
	assert.equal(config.route.rungFailures, 2)
	assert.equal(config.route.atmosTries, 2)
	assert.equal(config.route.slots, 6)
	assert.equal(config.route.candidateBudgetMs, 4000)
	assert.equal(config.route.readyTimeoutMs, 3000)
	assert.equal(config.sources.allLimit, 16)
	assert.equal(config.github.autoImport, true)
	assert.equal(config.github.autoAnalyzeRepos, 6)
	assert.equal(config.github.autoImportLimit, 8)
	assert.equal(config.github.autoImportMinScore, 45)
	assert.equal(config.github.rateLimitPerMinute, 60)
	assert.equal(config.github.rateWindowMs, 60000)
	assert.deepEqual(config.github.mirrors, [])
	assert.deepEqual(config.github.apiMirrors, ['https://gh-proxy.com/https://api.github.com'])
	assert.equal(config.admin.maxImportBytes, 8 * 1024 * 1024)
	assert.equal(config.admin.bodyMaxBytes, 9 * 1024 * 1024)
	assert.equal(config.runtime.initTimeoutMs, 20000)
	assert.equal(config.testResults.maxResults, 2000)
	assert.equal(config.testResults.maxSearches, 20)
	assert.equal(config.testResults.saveDelayMs, 200)
})

test('environment variables are picked up without a restart', () => {
	process.env.LX_ADMIN_PORT = '9099'
	assert.equal(config.admin.port, 9099)

	process.env.LX_SWITCH_DEBUG = 'TRUE'
	assert.equal(config.route.debug, true)

	process.env.LX_PROBE_HEAD_TIMEOUT_MS = '1200'
	assert.equal(config.probe.headTimeoutMs, 1200)

	process.env.LX_SOURCE_PLATFORMS = ' kg , kw '
	assert.deepEqual(config.sources.platforms, ['kg', 'kw'])

	process.env.LX_UPDATE_CHECK_INTERVAL_MS = '3600000'
	assert.equal(config.scheduler.intervalMs, 3600000)

	process.env.LX_GITHUB_API_MIRRORS = 'off'
	assert.deepEqual(config.github.apiMirrors, [])
	process.env.LX_GITHUB_API_MIRRORS = ' https://mirror.example/gh , https://mirror2.example/gh '
	assert.deepEqual(config.github.apiMirrors, ['https://mirror.example/gh', 'https://mirror2.example/gh'])

	clear([
		'LX_ADMIN_PORT', 'LX_SWITCH_DEBUG', 'LX_PROBE_HEAD_TIMEOUT_MS',
		'LX_SOURCE_PLATFORMS', 'LX_UPDATE_CHECK_INTERVAL_MS', 'LX_GITHUB_API_MIRRORS',
	])
	assert.equal(config.admin.port, 8088)
	assert.equal(config.route.debug, false)
	assert.equal(config.scheduler.intervalMs, 0)
})

test('v1 持久化默认预算迁移到 v2，但保留自定义值', () => {
	const file = path.join(dir, 'legacy-routing.json')
	fs.writeFileSync(file, JSON.stringify({
		preset: 'custom',
		budgets: {
			slots: 6, sourceTries: 8, timeoutMs: 20000, maxAttempts: 32,
			candidates: 2, rungFailures: 8, candidateBudgetMs: 1234,
		},
	}))
	const script = `const r=require(${JSON.stringify(require.resolve('../src/routing-config'))}); console.log(JSON.stringify({version:r.value('version'),slots:r.value('budgets.slots'),sourceTries:r.value('budgets.sourceTries'),timeoutMs:r.value('budgets.timeoutMs'),maxAttempts:r.value('budgets.maxAttempts'),candidates:r.value('budgets.candidates'),rungFailures:r.value('budgets.rungFailures'),candidateBudgetMs:r.value('budgets.candidateBudgetMs')}))`
	const result = spawnSync(process.execPath, ['-e', script], {
		env: Object.assign({}, process.env, { LX_ROUTING_CONFIG_FILE: file, LX_SOURCES_DIR: dir }),
		encoding: 'utf8',
	})
	assert.equal(result.status, 0, result.stderr)
	assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').pop()), {
		version: 2, slots: 6, sourceTries: 3, timeoutMs: 15000,
		maxAttempts: 128, candidates: 1, rungFailures: 2, candidateBudgetMs: 1234,
	})
})

test('invalid or out-of-range values fall back to the default', () => {
	process.env.LX_ADMIN_PORT = 'abc'
	assert.equal(config.admin.port, 8088)

	process.env.LX_ADMIN_PORT = '99999'
	assert.equal(config.admin.port, 8088)

	// 0 is below the minimum, so it falls back instead of being clamped to 1.
	process.env.LX_ADMIN_PORT = '0'
	assert.equal(config.admin.port, 8088)

	process.env.LX_SWITCH_CANDIDATES = '5'
	assert.equal(config.route.candidates, 1)

	process.env.LX_UPDATE_CHECK_INTERVAL_MS = '30000'
	assert.equal(config.scheduler.intervalMs, 0)

	clear(['LX_ADMIN_PORT', 'LX_SWITCH_CANDIDATES', 'LX_UPDATE_CHECK_INTERVAL_MS'])
})

test('boolean flags accept common truthy spellings only', () => {
	process.env.LX_CIRCUIT_ENABLED = 'no'
	assert.equal(config.circuit.enabled, false)

	process.env.LX_CIRCUIT_ENABLED = 'yes'
	assert.equal(config.circuit.enabled, true)

	process.env.LX_CIRCUIT_ENABLED = '1'
	assert.equal(config.circuit.enabled, true)

	clear(['LX_CIRCUIT_ENABLED'])
	assert.equal(config.circuit.enabled, false)
})

test('routing policy overrides defaults and environment variables take precedence', () => {
	routingConfig.update({ preset: 'speed' })
	assert.equal(config.route.slots, 4)
	assert.equal(config.route.candidateBudgetMs, 2500)
	assert.equal(config.circuit.failures, 2)

	process.env.LX_ROUTE_SLOTS = '5'
	assert.equal(config.route.slots, 5)

	clear(['LX_ROUTE_SLOTS'])
	routingConfig.reset()
	assert.equal(config.route.slots, 6)
})

test('routing updates are atomic when a later field is invalid', () => {
	routingConfig.update({preset: 'speed'})
	const before = routingConfig.exportPolicy()
	assert.throws(() => routingConfig.update({
		preset: 'quality',
		budgets: {slots: 4},
		quality: {floor: 'not-a-quality'},
	}), /未知的最低音质/)
	assert.deepEqual(routingConfig.exportPolicy(), before)
	assert.deepEqual(routingConfig.value('budgets.slots'), 4)
	routingConfig.reset()
})

test('routing rejects non-boolean platform switches and prototype keys', () => {
	const before = routingConfig.exportPolicy()
	assert.throws(() => routingConfig.update({platforms: {kg: 'false'}}), /布尔值/)
	assert.throws(() => routingConfig.update({budgets: {slots: true}}), /参数必须是数字/)
	assert.throws(() => routingConfig.update({sources: JSON.parse('{"__proto__":{"mode":"avoid"}}')}), /非法音源名称/)
	assert.throws(() => routingConfig.replaceConfig({preset: 'typo'}), /未知的策略预设/)
	assert.deepEqual(routingConfig.exportPolicy(), before)
	assert.deepEqual(routingConfig.sourcePolicy('__proto__'), {mode: 'auto', weight: 1})
	assert.equal({}.mode, undefined)
})

test('非法路由配置归类为 BAD_REQUEST(400)，不再冒泡成 500 INTERNAL', () => {
	const before = routingConfig.exportPolicy()
	const cases = [
		() => routingConfig.update({ platforms: { kg: 'false' } }),
		() => routingConfig.update({ budgets: { slots: true } }),
		() => routingConfig.replaceConfig({ preset: 'typo' }),
	]
	for (const run of cases) {
		let caught
		try { run() } catch (error) { caught = error }
		assert.ok(caught, '预期抛出错误')
		assert.equal(caught.code, 'BAD_REQUEST')
		assert.equal(caught.status, 400)
	}
	assert.deepEqual(routingConfig.exportPolicy(), before, '非法导入不得改写当前配置')
})

test('unbounded timeout settings reject values that overflow timers', () => {
	process.env.LX_RUNTIME_INIT_TIMEOUT_MS = '999999999999'
	process.env.LX_SWITCH_REQUEST_TIMEOUT_MS = '999999999999'
	assert.equal(config.runtime.initTimeoutMs, 20000)
	assert.equal(config.route.requestTimeoutMs, 8000)
	clear(['LX_RUNTIME_INIT_TIMEOUT_MS', 'LX_SWITCH_REQUEST_TIMEOUT_MS'])
})

test('explicit TLS paths fail closed instead of silently falling back', () => {
	const previous = process.env.LX_TLS_KEY
	try {
		process.env.LX_TLS_KEY = path.join(dir, 'missing.key')
		assert.deepEqual(require('../src/certificate').candidates('key'), [process.env.LX_TLS_KEY])
	}
	finally {
		if (previous === undefined) delete process.env.LX_TLS_KEY
		else process.env.LX_TLS_KEY = previous
	}
})

test('local vip uids stay numeric so the owner still matches', () => {
	process.env.LOCAL_VIP_UID = '10001, 42'
	assert.deepEqual(config.vip.uids, [10001, 42])
	assert.ok(config.vip.uids.includes(10001))

	delete process.env.LOCAL_VIP_UID
	assert.deepEqual(config.vip.uids, [])
})

