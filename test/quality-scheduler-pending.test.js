'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-scheduler-pending-'))
process.env.LX_SOURCES_DIR = dir
process.env.LX_SEARCH_WARM = 'false'

const servers = []

const listen = handler => new Promise(resolve => {
	const server = http.createServer(handler)
	server.listen(0, '127.0.0.1', () => {
		servers.push(server)
		resolve(server.address().port)
	})
})

test.after(async() => {
	for (const server of servers) await new Promise(resolve => server.close(resolve))
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	sourceRuntime.runtimeCache.clear()
	fs.rmSync(dir, { recursive: true, force: true })
})

test('a candidate deferred by a busy source is retried and lower stage can win', async() => {
	const port = await listen((req, res) => {
		if (req.url === '/ok.mp3') {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(2856149) })
			res.end()
			return
		}
		res.writeHead(404, { 'content-type': 'text/plain' })
		res.end('not found')
	})

	fs.writeFileSync(path.join(dir, 'fake-source.js'), `
globalThis.lx.on('request', ({ source, action }) => {
	if (action !== 'musicUrl') return null
	if (source === 'wy') return 'http://127.0.0.1:${port}/ok.mp3'
	if (source === 'tx') return 'http://127.0.0.1:${port}/bad.mp3'
	return 'http://127.0.0.1:${port}/bad.mp3'
})
globalThis.lx.send('inited', {
	status: true,
	sources: {
		tx: { name: 'tx', actions: ['musicUrl'], qualitys: ['192k'] },
		wy: { name: 'wy', actions: ['musicUrl'], qualitys: ['128k'] },
	},
})
`, 'utf8')

	fs.writeFileSync(path.join(dir, '.capabilities.json'), JSON.stringify({
		'fake-source.js': {
			platforms: {
				tx: { qualitys: ['192k'] },
				wy: { qualitys: ['128k'] },
			},
		},
	}), 'utf8')

	const lx = require('../src/provider/lx')
	const info = { id: 123, name: 'Scheduler Test', duration: 178000, album: { name: 'Album' }, artists: [{ name: 'Singer' }] }
	const url = await lx.check(info, { level: 'higher', path: '/api/song/enhance/player/url/v1' })

	assert.match(url, /\/ok\.mp3$/)
})
