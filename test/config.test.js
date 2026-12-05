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

