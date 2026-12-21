'use strict'

const test = require('node:test')
const assert = require('node:assert')
const crypto = require('../src/crypto')
const aegis = require('../src/hook/aegis')
const server = require('../src/server')._internal.proxy

const KEY_PATH = '/api/gorilla/anti/crawler/security/key/get'

const withMode = (value, fn) => {
	const previous = process.env.LX_AEGIS_KEY_MODE
	if (value == null) delete process.env.LX_AEGIS_KEY_MODE
	else process.env.LX_AEGIS_KEY_MODE = value
	try {
		return fn()
	}
	finally {
		if (previous == null) delete process.env.LX_AEGIS_KEY_MODE
		else process.env.LX_AEGIS_KEY_MODE = previous
	}
}

test('公钥交换接口按路径识别，兼容尾号与别名', () => {
	assert.equal(aegis.isKeyExchange(KEY_PATH), true)
	assert.equal(aegis.isKeyExchange(KEY_PATH + '/123'), true)
	assert.equal(aegis.isKeyExchange('/api/gorilla/anti/crawler/security/key/getx'), false)
	assert.equal(aegis.isKeyExchange('/api/song/enhance/player/url/v1'), false)
	assert.equal(aegis.isKeyExchange(''), false)
})

test('默认 pass：公钥交换原样放行，代理不干预', () => {
	withMode(null, () => {
		const ctx = {}
		assert.equal(aegis.handle(ctx, {path: KEY_PATH}), false)
		assert.equal(ctx.localResponse, undefined)
	})
})

test('LX_AEGIS_KEY_MODE=fail：直接 404', () => {
	withMode('fail', () => {
		const ctx = {}
		const handled = aegis.handle(ctx, {path: KEY_PATH})
		assert.equal(handled, true)
		assert.equal(ctx.localResponse.statusCode, 404)
		assert.equal(ctx.localResponse.headers['x-unblock-aegis'], 'key-blocked')
		assert.equal(JSON.parse(ctx.localResponse.body.toString()).code, 404)
	})
})

test('LX_AEGIS_KEY_MODE=reject：非 2xx 且非 JSON，让 SDK 初始化失败', () => {
	withMode('reject', () => {
		const ctx = {}
		assert.equal(aegis.handle(ctx, {path: KEY_PATH}), true)
		assert.equal(ctx.localResponse.statusCode, 502)
		assert.equal(ctx.localResponse.headers['x-unblock-aegis'], 'key-rejected')
		assert.match(ctx.localResponse.headers['content-type'], /text\/html/)
	})
})

test('LX_AEGIS_KEY_MODE=block：返回 200 密文，里面没有可用的公钥', () => {
	withMode('block', () => {
		const ctx = {}
		const handled = aegis.handle(ctx, {path: KEY_PATH})
		assert.equal(handled, true)
		assert.equal(ctx.localResponse.statusCode, 200)
		assert.equal(ctx.localResponse.headers['x-unblock-aegis'], 'key-suppressed')
		// 客户端按 eapi 解密，拿到的必须是合法 JSON，但不再带 encryptedData。
		const plain = crypto.eapi.decrypt(ctx.localResponse.body).toString()
		const parsed = JSON.parse(plain)
		assert.equal(parsed.code, 200)
		assert.equal(parsed.data.encryptedData, undefined)
		assert.deepEqual(parsed.data, {})
	})
})

test('LX_AEGIS_KEY_MODE=pass 时完全放行，不生成回包', () => {
	withMode('pass', () => {
		const ctx = {}
		assert.equal(aegis.handle(ctx, {path: KEY_PATH}), false)
		assert.equal(ctx.localResponse, undefined)
	})
})

test('linuxapi 转发请求用明文回包，避免客户端再解一层', () => {
	withMode('block', () => {
		const ctx = {}
		assert.equal(aegis.handle(ctx, {path: KEY_PATH, forward: true}), true)
		assert.equal(JSON.parse(ctx.localResponse.body.toString()).code, 200)
	})
})

test('非公钥接口不受影响', () => {
	withMode(null, () => {
		const ctx = {}
		assert.equal(aegis.handle(ctx, {path: '/api/song/enhance/player/url/v1'}), false)
		assert.equal(ctx.localResponse, undefined)
	})
})

test('本地回包跳过上游请求，产出的 proxyRes 可直接发送', async () => {
	const payload = Buffer.from(JSON.stringify({code: 200, message: 'success', data: {}}))
	const ctx = {
		localResponse: {
			statusCode: 200,
			headers: {'x-unblock-aegis': 'key-suppressed'},
			body: payload,
		},
	}
	const proxyRes = await server.mitm.request(ctx)
	assert.equal(proxyRes.statusCode, 200)
	assert.equal(proxyRes.readable, false)
	assert.equal(proxyRes.body.toString(), payload.toString())
	assert.equal(proxyRes.headers['content-length'], String(payload.length))
	assert.equal(proxyRes.headers['x-unblock-aegis'], 'key-suppressed')
	assert.equal(ctx.proxyReq, undefined)
})