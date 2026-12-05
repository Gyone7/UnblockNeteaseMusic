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
