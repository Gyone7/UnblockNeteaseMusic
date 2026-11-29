'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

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
		'LX_ADMIN_PORT', 'LX_ADMIN_BIND', 'LX_PROXY_PORT', 'LX_FAILOVER_SOURCES',
		'LX_URL_CACHE_MAX', 'LX_RUNTIME_CACHE_MAX', 'LX_CIRCUIT_FAILURES',
		'LX_PLATFORM_FAILURES', 'LX_SWITCH_MAX_ATTEMPTS', 'LX_SWITCH_SOURCE_TRIES',
		'LX_PROBE_HEAD_TIMEOUT_MS', 'LX_PROBE_GET_TIMEOUT_MS',
		'LX_LOG_QUOTA_SOURCE', 'LX_LOG_QUOTA_OTHER', 'LX_UPDATE_CHECK_INTERVAL_MS',
		'LX_ALL_SOURCES_LIMIT', 'LX_GITHUB_AUTO_IMPORT', 'LX_GITHUB_AUTO_REPOS',
		'LX_GITHUB_AUTO_IMPORT_LIMIT', 'LX_GITHUB_AUTO_IMPORT_MIN_SCORE',
	])
	assert.equal(config.admin.port, 8088)
	assert.equal(config.admin.bind, '0.0.0.0')
	assert.equal(config.proxy.port, '8080:8081')
	assert.equal(config.sources.failover, true)
	assert.equal(config.sources.failoverLimit, 2)
	assert.deepEqual(config.sources.platforms, ['kg', 'kw', 'tx', 'mg', 'wy'])
	assert.equal(config.cache.urlMax, 200)
	assert.equal(config.cache.runtimeMax, 24)
	assert.equal(config.circuit.failures, 3)
	assert.equal(config.platform.failures, 6)
	assert.equal(config.switch.maxAttempts, 32)
	assert.equal(config.switch.sourceTries, 8)
	assert.equal(config.probe.headTimeoutMs, 1800)
	assert.equal(config.probe.getTimeoutMs, 2800)
	assert.equal(config.logs.quotaSource, 300)
	assert.equal(config.logs.quotaOther, 100)
	assert.equal(config.scheduler.intervalMs, 0)
	assert.equal(config.switch.hedge, 3)
	assert.equal(config.switch.searchWarm, true)
	assert.equal(config.switch.rungFailures, 8)
	assert.equal(config.switch.atmosTries, 3)
	assert.equal(config.switch.slots, 6)
	assert.equal(config.switch.candidateBudgetMs, 4000)
	assert.equal(config.switch.readyTimeoutMs, 3000)
	assert.equal(config.switch.cellRouting, true)
	assert.equal(config.switch.cellFailures, 3)
	assert.equal(config.switch.cellCooldownMs, 60000)
	assert.equal(config.switch.cellRateMax, 8)
	assert.equal(config.sources.allLimit, 16)
	assert.equal(config.github.autoImport, true)
	assert.equal(config.github.autoAnalyzeRepos, 6)
	assert.equal(config.github.autoImportLimit, 8)
	assert.equal(config.github.autoImportMinScore, 45)
	assert.equal(config.admin.maxImportBytes, 8 * 1024 * 1024)
	assert.equal(config.admin.bodyMaxBytes, 9 * 1024 * 1024)
	assert.equal(config.runtime.initTimeoutMs, 20000)
	assert.equal(config.testResults.maxResults, 800)
	assert.equal(config.testResults.maxSearches, 20)
	assert.equal(config.testResults.saveDelayMs, 200)
})

test('environment variables are picked up without a restart', () => {
	process.env.LX_ADMIN_PORT = '9099'
	assert.equal(config.admin.port, 9099)

	process.env.LX_SWITCH_DEBUG = 'TRUE'
	assert.equal(config.switch.debug, true)

	process.env.LX_PROBE_HEAD_TIMEOUT_MS = '1200'
	assert.equal(config.probe.headTimeoutMs, 1200)

	process.env.LX_SOURCE_PLATFORMS = ' kg , kw '
	assert.deepEqual(config.sources.platforms, ['kg', 'kw'])

	process.env.LX_UPDATE_CHECK_INTERVAL_MS = '3600000'
	assert.equal(config.scheduler.intervalMs, 3600000)

	clear([
		'LX_ADMIN_PORT', 'LX_SWITCH_DEBUG', 'LX_PROBE_HEAD_TIMEOUT_MS',
		'LX_SOURCE_PLATFORMS', 'LX_UPDATE_CHECK_INTERVAL_MS',
	])
	assert.equal(config.admin.port, 8088)
	assert.equal(config.switch.debug, false)
	assert.equal(config.scheduler.intervalMs, 0)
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
	assert.equal(config.switch.candidates, 2)

	process.env.LX_UPDATE_CHECK_INTERVAL_MS = '30000'
	assert.equal(config.scheduler.intervalMs, 0)

	clear(['LX_ADMIN_PORT', 'LX_SWITCH_CANDIDATES', 'LX_UPDATE_CHECK_INTERVAL_MS'])
})

test('boolean flags accept common truthy spellings only', () => {
	process.env.LX_FAILOVER = 'no'
	assert.equal(config.sources.failover, false)

	process.env.LX_FAILOVER = 'yes'
	assert.equal(config.sources.failover, true)

	process.env.LX_FAILOVER = '1'
	assert.equal(config.sources.failover, true)

	clear(['LX_FAILOVER'])
	assert.equal(config.sources.failover, true)
})

test('routing policy overrides defaults and environment variables take precedence', () => {
	routingConfig.update({ preset: 'speed' })
	assert.equal(config.switch.slots, 8)
	assert.equal(config.switch.candidateBudgetMs, 2500)
	assert.equal(config.circuit.failures, 2)

	process.env.LX_SWITCH_SLOTS = '5'
	process.env.LX_CELL_FAILURES = '4'
	assert.equal(config.switch.slots, 5)
	assert.equal(config.switch.cellFailures, 4)

	clear(['LX_SWITCH_SLOTS', 'LX_CELL_FAILURES'])
	routingConfig.reset()
	assert.equal(config.switch.slots, 6)
	assert.equal(config.switch.cellFailures, 3)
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
	assert.deepEqual(routingConfig.value('budgets.slots'), 8)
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

test('unbounded timeout settings reject values that overflow timers', () => {
	process.env.LX_RUNTIME_INIT_TIMEOUT_MS = '999999999999'
	process.env.LX_SWITCH_REQUEST_TIMEOUT_MS = '999999999999'
	assert.equal(config.runtime.initTimeoutMs, 20000)
	assert.equal(config.switch.requestTimeoutMs, 8000)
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
