'use strict'

// A/B 探针：直接向代理发一次 Aegis 公钥交换请求，对比压制前后的回包。
// 用法：node scripts/ab-aegis-probe.js [proxyHost] [proxyPort]

const http = require('http')
const crypto = require('../src/crypto')
const parse = require('url').parse

const host = process.argv[2] || '127.0.0.1'
const port = Number(process.argv[3] || 8080)
const target = 'http://music.163.com/api/gorilla/anti/crawler/security/key/get'

const query = crypto.eapi.encryptRequest(target, {})
const url = parse(query.url)

const request = http.request({
	host,
	port,
	method: 'POST',
	path: query.url,
	headers: {
		host: 'music.163.com',
		'content-type': 'application/x-www-form-urlencoded',
		'content-length': Buffer.byteLength(query.body),
		'user-agent': 'NeteaseMusic/3.1.45.204449 (202612041545)',
	},
}, response => {
	const chunks = []
	response.on('data', chunk => chunks.push(chunk))
	response.on('end', () => {
		const buffer = Buffer.concat(chunks)
		let plain = null
		try { plain = crypto.eapi.decrypt(buffer).toString() }
		catch (error) { plain = buffer.toString('utf8') }
		let parsed = null
		try { parsed = JSON.parse(plain) } catch (error) {}
		console.log(JSON.stringify({
			proxy: `${host}:${port}`,
			path: url.pathname,
			status: response.statusCode,
			aegisHeader: response.headers['x-unblock-aegis'] || null,
			bytes: buffer.length,
			hasEncryptedData: Boolean(parsed && parsed.data && parsed.data.encryptedData),
			bodyPrefix: plain ? plain.slice(0, 160) : null,
		}, null, 2))
	})
})
request.on('error', error => {
	console.error('probe failed:', error.message)
	process.exitCode = 1
})
request.end(query.body)