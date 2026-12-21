'use strict'

const test = require('node:test')
const assert = require('node:assert')
const {parseFlag, patch} = require('../scripts/disable-aegis-encrypt')

const sample = enabled => `{"version":1,"data":{"network#aegisEncryptEnabled":${enabled},"audioPlayer#x":1}}`

test('读取本地配置里的 aegis 开关', () => {
	assert.equal(parseFlag(sample(true)), true)
	assert.equal(parseFlag(sample(false)), false)
	assert.equal(parseFlag('{"data":{}}'), null)
})

test('开着就改成 false，其余字节不动', () => {
	const next = patch(sample(true))
	assert.equal(parseFlag(next), false)
	assert.ok(next.includes('"audioPlayer#x":1'))
	assert.ok(!next.includes('"network#aegisEncryptEnabled":true'))
})

test('已经是 false 时不重复改写，避免无谓落盘', () => {
	assert.equal(patch(sample(false)), null)
	assert.equal(patch('{"data":{}}'), null)
})