'use strict'

// Unit tests for the pure helpers in the 音源测试模块. The module requires the
// LX runtime, sources and request stack at load time, but none of these helpers
// touch the network or the filesystem — they only manipulate values.

const test = require('node:test')
const assert = require('node:assert/strict')
const tester = require('../src/admin/tester')
const { __testing: t } = tester

test('containerOf sniffs real audio bytes and rejects HTML wrappers', () => {
	assert.equal(t.containerOf(Buffer.from('fLaC........')), 'FLAC')
	assert.equal(t.containerOf(Buffer.from('RIFF....WAVE')), 'WAV')
	assert.equal(t.containerOf(Buffer.from('OggS........')), 'OGG/OPUS')
	assert.equal(t.containerOf(Buffer.from('ID3.........')), 'MP3')
	assert.equal(t.containerOf(Buffer.from([0xff, 0xfb, 0x90, 0x64])), 'MP3')
	assert.equal(t.containerOf(Buffer.from([0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70])), 'AAC/M4A')
	assert.equal(t.containerOf(Buffer.from('<html><body>anti-bot</body></html>')), 'HTML')
	assert.equal(t.containerOf(Buffer.from('abc')), null)
	assert.equal(t.containerOf(null), null)
})

test('formatOf prefers a sniffed container over lying Content-Type/URL hints', () => {
	assert.equal(t.formatOf({ container: 'FLAC', type: 'audio/mpeg', url: 'https://x/a.mp3' }), 'FLAC')
	assert.equal(t.formatOf({ type: 'audio/mpeg', url: 'https://x/a.mp3?token=1' }), 'MP3')
	assert.equal(t.formatOf({ type: 'audio/flac' }), 'FLAC')
	assert.equal(t.formatOf({ url: 'https://x/a.flac' }), 'FLAC')
	assert.equal(t.formatOf({ url: 'https://x/a.m4a' }), 'AAC/M4A')
	assert.equal(t.formatOf({ type: 'audio/ogg; codecs=opus' }), 'OGG/OPUS')
	assert.equal(t.formatOf({ type: '' }), '未知')
})

test('kbpsOf computes stable bitrate and ignores missing duration/size', () => {
	assert.equal(t.kbpsOf({ size: 4 * 1024 * 1024 }, 240), 140)
	assert.equal(t.kbpsOf({ size: 1024 }, 0), 0)
	assert.equal(t.kbpsOf({}, 100), 0)
})

test('isAudioType accepts audio/video/octet-stream and tolerates missing header', () => {
	assert.equal(t.isAudioType(''), true)
	assert.equal(t.isAudioType('audio/mpeg'), true)
	assert.equal(t.isAudioType('video/mp4'), true)
	assert.equal(t.isAudioType('application/octet-stream'), true)
	assert.equal(t.isAudioType('text/html'), false)
})

test('isEncryptedMediaUrl rejects encrypted container extensions but allows normal audio', () => {
	assert.equal(t.isEncryptedMediaUrl('https://cdn/x.mflac?token=1'), true)
	assert.equal(t.isEncryptedMediaUrl('https://cdn/x.MGG0'), true)
	assert.equal(t.isEncryptedMediaUrl('https://cdn/x.kgm'), true)
	assert.equal(t.isEncryptedMediaUrl('https://cdn/x.flac'), false)
	assert.equal(t.isEncryptedMediaUrl(''), false)
})

test('isRateLimited matches the common throttle/rate-limit messages', () => {
	assert.equal(t.isRateLimited('请求过于频繁，请稍后重试'), true)
	assert.equal(t.isRateLimited('Error: too many requests'), true)
	assert.equal(t.isRateLimited('HTTP 429'), true)
	assert.equal(t.isRateLimited('音源加载失败'), false)
	assert.equal(t.isRateLimited(null), false)
})

test('keywordFor uses the separate Netease sample unless overridden', () => {
	assert.equal(t.keywordFor('kg'), '晴天')
	assert.equal(t.keywordFor('wy'), '十年')
	assert.equal(t.keywordFor('kg', { keyword: '稻香' }), '稻香')
	assert.equal(t.keywordFor('wy', { keywordWy: '晴天', keyword: '稻香' }), '晴天')
})

test('rangeOf resolves aliases to a documented bitrate window', () => {
	assert.deepEqual(t.rangeOf('128k'), [96, 192])
	assert.deepEqual(t.rangeOf('24bit'), [700, 4500])  // 24bit → flac24bit
	assert.deepEqual(t.rangeOf('master'), [1200, 12000])
	assert.equal(t.rangeOf('unknown'), null)
})

test('withTimeout rejects on deadline and clears its timer on success', async () => {
	await assert.rejects(
		() => t.withTimeout(new Promise(() => {}), 10, '超时了'),
		/超时了/,
	)
	await assert.equal(await t.withTimeout(Promise.resolve('ok'), 1000, 'never'), 'ok')
})

test('mapLimit preserves input order and bounds concurrency', async () => {
	let active = 0
	let peak = 0
	const results = await t.mapLimit([100, 0, 30, 10, 20], 2, async (delay, index) => {
		active += 1
		peak = Math.max(peak, active)
		await new Promise(resolve => setTimeout(resolve, delay))
		active -= 1
		return index * 10
	})
	assert.deepEqual(results, [0, 10, 20, 30, 40])
	assert.ok(peak <= 2, `peak concurrency ${peak} exceeded limit 2`)
})

test('mapLimit rejects on a worker failure without leaking unhandled rejections', async () => {
	const observed = []
	const onReject = error => observed.push(error)
	process.on('unhandledRejection', onReject)
	try {
		const order = []
		await assert.rejects(
			() => t.mapLimit([0, 1, 2, 3], 2, async index => {
				if (index === 0) throw new Error('worker failed')
				await new Promise(resolve => setTimeout(resolve, 10))
				order.push(index)
			}),
			/worker failed/,
		)
		await new Promise(resolve => setTimeout(resolve, 50))
		assert.deepEqual(observed, [], 'no worker rejection should escape unhandled')
	}
	finally {
		process.off('unhandledRejection', onReject)
	}
})

test('probeUrl aborts stalled sockets when its timeout expires', async () => {
	const http = require('node:http')
	const sockets = new Set()
	const server = http.createServer(() => {})
	server.on('connection', socket => {
		sockets.add(socket)
		socket.on('close', () => sockets.delete(socket))
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	try {
		const url = `http://127.0.0.1:${server.address().port}/stall`
		const result = await tester.probeUrl(url, { headTimeout: 30, getTimeout: 30, sniffTimeout: 30 })
		assert.equal(result.ok, false)
		await new Promise(resolve => setTimeout(resolve, 80))
		assert.equal(sockets.size, 0, 'timed-out probe sockets must be destroyed')
	}
	finally {
		for (const socket of sockets) socket.destroy()
		await new Promise(resolve => server.close(resolve))
	}
})

test('failed runtime initialization can be evicted for a later retry', () => {
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const file = '/nonexistent/source.js'
	sourceRuntime.runtimeCache.set(`${file}:1`, {})
	sourceRuntime.runtimeCache.set(`${file}:2`, {})
	assert.equal(sourceRuntime.forgetRuntime(file), true)
	assert.equal(sourceRuntime.runtimeCache.has(`${file}:1`), false)
	assert.equal(sourceRuntime.runtimeCache.has(`${file}:2`), false)
	assert.equal(sourceRuntime.forgetRuntime(file), false)
})

test('qualitiesFor expands all declared qualities or maps a requested one', () => {
	const runtime = {
		sources: {
			kg: { qualitys: ['128k', '320k', 'flac'], actions: ['musicUrl'] },
			tx: { qualitys: ['320k'], actions: ['search'] },
		},
	}
	assert.deepEqual(t.qualitiesFor(runtime, 'kg', 'all'), {
		declared: ['128k', '320k', 'flac'],
		qualities: ['128k', '320k', 'flac'],
		supported: true,
	})
	assert.deepEqual(t.qualitiesFor(runtime, 'kg', '320k'), {
		declared: ['128k', '320k', 'flac'],
		qualities: ['320k'],
		supported: true,
	})
	assert.deepEqual(t.qualitiesFor(runtime, 'tx', '320k'), {
		declared: ['320k'],
		qualities: [],
		supported: false,
	})
	assert.deepEqual(t.qualitiesFor(runtime, 'wy', 'all'), {
		declared: [], qualities: [], supported: false,
	})
})

test('callSource serializes calls per source without delaying healthy requests', async () => {
	const calls = []
	const context = { queue: Promise.resolve(), lastCall: 0 }
	const runtime = { getMusicUrl: async () => { calls.push(Date.now()); return 'https://x/a.mp3' } }
	await Promise.all([
		t.callSource(context, runtime, 'kg', {}, '320k', 1000),
		t.callSource(context, runtime, 'kg', {}, '320k', 1000),
	])
	assert.equal(calls.length, 2)
	assert.ok(calls[1] >= calls[0])
})

test('callSource applies backoff only after a real rate limit', async () => {
	const context = { queue: Promise.resolve(), nextCallAt: Date.now() + 30, lastCall: 0 }
	const runtime = { getMusicUrl: async () => 'https://x/a.mp3' }
	const started = Date.now()
	await t.callSource(context, runtime, 'kg', {}, '320k', 1000)
	assert.ok(Date.now() - started >= 20)
})
