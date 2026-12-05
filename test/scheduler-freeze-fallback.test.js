'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-scheduler-freeze-'))
process.env.LX_SOURCES_DIR = dir
process.env.LX_SEARCH_WARM = 'false'
process.env.LX_ROUTE_SLOTS = '2'
process.env.LX_ROUTE_HEDGE = '1'

let server
const hits = { flac: 0, mp3_320: 0 }

const flacHeader = () => {
	const buffer = Buffer.alloc(8192)
	buffer.write('fLaC', 0, 'ascii')
	// 16bit/44.1kHz FLAC：满足普通无损，不满足 Hi-Res。
	buffer[18] = 0x0A
	buffer[19] = 0xC4
	buffer[20] = 0x02
	buffer[21] = 0x70
	return buffer
}

test.before(async() => {
	server = http.createServer((req, res) => {
		if (req.url === '/ok.flac') {
			hits.flac += 1
			if (req.method === 'HEAD') {
				res.writeHead(200, { 'content-type': 'audio/x-flac', 'content-length': '25300000' })
				res.end()
				return
			}
			res.writeHead(206, {
				'content-type': 'audio/x-flac',
				'content-length': '8192',
				'content-range': 'bytes 0-8191/25300000',
			})
			res.end(flacHeader())
			return
		}
		if (req.url === '/320k.mp3') {
			hits.mp3_320 += 1
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': '9700000' })
			res.end()
			return
		}
		res.writeHead(404, { 'content-type': 'text/plain' })
		res.end('not found')
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	const port = server.address().port

	const writeSource = (file, quality, body) => {
		fs.writeFileSync(path.join(dir, file), `
globalThis.lx.on('request', ({ action }) => {
	if (action !== 'musicUrl') return null
	${body}
})
globalThis.lx.send('inited', {
	status: true,
	sources: {
		wy: { name: 'wy', actions: ['musicUrl'], qualitys: ['${quality}'] },
	},
})
`, 'utf8')
	}

	// 高一级的 Hi-Res 源故意慢且失败，让下面的 flac 先拿到结果并等待屏障。
	writeSource('slow-hires.js', 'hires', `
	return new Promise(resolve => setTimeout(() => resolve('http://127.0.0.1:${port}/bad.flac'), 350))
`)
	writeSource('flac.js', 'flac', `return 'http://127.0.0.1:${port}/ok.flac'`)
	writeSource('mp3-320.js', '320k', `return 'http://127.0.0.1:${port}/320k.mp3'`)

	fs.writeFileSync(path.join(dir, '.capabilities.json'), JSON.stringify({
		'slow-hires.js': { platforms: { wy: { qualitys: ['hires'] } } },
		'flac.js': { platforms: { wy: { qualitys: ['flac'] } } },
		'mp3-320.js': { platforms: { wy: { qualitys: ['320k'] } } },
	}), 'utf8')
})

test.after(async() => {
	if (server) await new Promise(resolve => server.close(resolve))
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	sourceRuntime.runtimeCache.clear()
	fs.rmSync(dir, { recursive: true, force: true })
})

test('a waiting fallback winner freezes deeper stages instead of launching them', async t => {
	const logs = require('../src/admin/logs')
	let final = null
	t.mock.method(logs, 'appendMatch', (rid, payload) => { final = payload })

	const lx = require('../src/provider/lx')
	const info = {
		id: 2, name: 'Freeze Test', duration: 242000,
		album: { name: 'Album' }, artists: [{ name: 'Singer' }],
	}
	const url = await lx.check(info, {
		rid: 'scheduler-freeze-test',
		level: 'hires',
		path: '/api/song/enhance/player/url/v1',
	})

	assert.match(url, /\/ok\.flac$/)
	assert.equal(final.requestedQuality, 'hires')
	assert.equal(final.quality, 'flac')
	assert.equal(final.attempts, 2)
	assert.equal(hits.mp3_320, 0)
})
