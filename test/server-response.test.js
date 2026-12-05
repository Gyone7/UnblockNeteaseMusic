const test = require('node:test')
const assert = require('node:assert/strict')
const { Writable } = require('node:stream')

const server = require('../src/server')
const proxy = server._internal.proxy

const runResponse = ({ body, readable, headers = {} }) => new Promise((resolve, reject) => {
	const chunks = []
	const res = new Writable({
		write(chunk, encoding, callback) {
			chunks.push(chunk)
			callback()
		},
	})
	res.statusCode = null
	res.headers = null
	res.writeHead = (status, value) => {
		res.statusCode = status
		res.headers = value
	}
	// 模拟被 hook 读取并改写后的 IncomingMessage：body 已缓存、socket 已释放。
	const proxyRes = {
		statusCode: 200,
		headers,
		readable,
		body,
		socket: null,
		on() {},
		setTimeout() {
			throw new TypeError("Cannot read properties of null (reading 'socket')")
		},
	}
	try {
		proxy.mitm.response({res, proxyRes})
	}
	catch (error) {
		reject(error)
		return
	}
	res.on('finish', () => resolve({body: Buffer.concat(chunks), headers: res.headers, status: res.statusCode}))
})

test('patched response is sent even after the upstream socket is released', async () => {
	const result = await runResponse({
		body: Buffer.from('{"code":200}'),
		readable: true,
		headers: {'content-type': 'application/json', 'content-length': '999'},
	})
	assert.equal(result.status, 200)
	assert.equal(result.body.toString(), '{"code":200}')
	assert.equal(result.headers['content-length'], String(Buffer.byteLength('{"code":200}')))
	assert.equal(result.headers['content-type'], 'application/json')
})

test('playback requests wait for source startup instead of failing fast with 503', async () => {
	const proxy = server._internal.proxy
	const previousGuard = process.env.LX_STARTUP_GUARD_WAIT_MS
	process.env.LX_STARTUP_GUARD_WAIT_MS = '3000'
	server.startup.ready = false
	// 1.5s 后音源完成初始化，取链请求应被放行而不是回 503。
	const flip = setTimeout(() => { server.startup.ready = true }, 400)
	try {
		const req = {url: '/api/song/enhance/player/url/v1?ids=%5B186016%5D&level=lossless', headers: {host: 'music.163.com'}}
		await proxy.requireReady({req})
	}
	finally {
		clearTimeout(flip)
		server.startup.ready = true
		if (previousGuard === undefined) delete process.env.LX_STARTUP_GUARD_WAIT_MS
		else process.env.LX_STARTUP_GUARD_WAIT_MS = previousGuard
	}
})

test('the startup guard still answers 503 once the wait budget is exhausted', async () => {
	const proxy = server._internal.proxy
	const previousGuard = process.env.LX_STARTUP_GUARD_WAIT_MS
	process.env.LX_STARTUP_GUARD_WAIT_MS = '150'
	server.startup.ready = false
	const chunks = []
	const socket = {write: chunk => chunks.push(String(chunk)), end() {}}
	try {
		await assert.rejects(
			proxy.requireReady({req: {url: '/api/song/enhance/player/url/v1', headers: {host: 'music.163.com'}}, socket}),
			error => error === 'startup-guard',
		)
		assert.match(chunks.join(''), /503 Service Unavailable/)
	}
	finally {
		server.startup.ready = true
		if (previousGuard === undefined) delete process.env.LX_STARTUP_GUARD_WAIT_MS
		else process.env.LX_STARTUP_GUARD_WAIT_MS = previousGuard
	}
})