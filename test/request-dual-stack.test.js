'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('os')
const dns = require('dns')
const request = require('../src/request')

const MIXED = [
	{ address: '183.2.175.120', family: 4 },
	{ address: '240e:97c:39:f80::d00:12', family: 6 },
]

const lookupAll = options => new Promise((resolve, reject) => {
	request.lookup('music.163.com', options, (error, value, family) => {
		if (error) reject(error)
		else resolve({ value, family })
	})
})

test('本机无全局 IPv6 时，解析结果剔除 AAAA，只走 IPv4', t => {
	t.mock.method(os, 'networkInterfaces', () => ({
		eth0: [{ address: '172.17.0.2', family: 'IPv4', internal: false }],
		lo: [{ address: '::1', family: 'IPv6', internal: true }],
	}))
	request.__resetNetworkCache()
	t.mock.method(dns, 'lookup', (hostname, options, callback) => callback(null, MIXED))

	return Promise.resolve()
		.then(async () => {
			assert.equal(request.hasGlobalIPv6(), false)
			const all = await lookupAll({ all: true })
			assert.deepEqual(all.value, [{ address: '183.2.175.120', family: 4 }])
			const single = await lookupAll({})
			assert.equal(single.value, '183.2.175.120')
			assert.equal(single.family, 4)
		})
})

test('双栈主机保留 AAAA，不改变原有解析顺序', t => {
	t.mock.method(os, 'networkInterfaces', () => ({
		eth0: [
			{ address: '172.17.0.2', family: 'IPv4', internal: false },
			{ address: '240e:97c:39:f80::12', family: 'IPv6', internal: false },
		],
	}))
	request.__resetNetworkCache()
	t.mock.method(dns, 'lookup', (hostname, options, callback) => callback(null, MIXED))

	return Promise.resolve()
		.then(async () => {
			assert.equal(request.hasGlobalIPv6(), true)
			const all = await lookupAll({ all: true })
			assert.deepEqual(all.value, MIXED)
		})
})

test('v4 也被剔除后回 ENETUNREACH，而不是静默返回空地址', t => {
	t.mock.method(os, 'networkInterfaces', () => ({
		lo: [{ address: '::1', family: 'IPv6', internal: true }],
	}))
	request.__resetNetworkCache()
	t.mock.method(dns, 'lookup', (hostname, options, callback) =>
		callback(null, [{ address: '240e:97c:39:f80::d00:12', family: 6 }]))

	return assert.rejects(() => lookupAll({ all: true }), error => error.code === 'ENETUNREACH')
})
