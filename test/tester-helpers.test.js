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

test('inspectSource / probeQuality / quickTest 对不存在音源返回失败结果而不抛 500', async () => {
	const missing = '__definitely-missing__.js'
	const inspect = await tester.inspectSource(missing)
	assert.equal(inspect.ok, false)
	assert.match(inspect.error, /音源不存在/)
	assert.equal(inspect.capabilities, null)

	const probe = await tester.probeQuality(missing, 'kg', 'flac')
	assert.equal(probe.ok, false)
	assert.match(probe.error, /音源不存在/)

	const quick = await tester.quickTest(missing)
	assert.equal(quick.ok, false)
	assert.match(quick.error, /音源不存在/)
})


test('isRateLimited matches the common throttle/rate-limit messages', () => {
	assert.equal(t.isRateLimited('请求过于频繁，请稍后重试'), true)
	assert.equal(t.isRateLimited('Error: too many requests'), true)
	assert.equal(t.isRateLimited('HTTP 429'), true)
	assert.equal(t.isRateLimited('音源加载失败'), false)
	assert.equal(t.isRateLimited(null), false)
})

test('classifyFailure separates expected source limits from real source failures', () => {
	const cases = [
		['当前卡密不支持该平台或音质', 'unsupported', true, false],
		['QQ 音乐音源部分时段不可用｜后端失败: 该音源仅支持当前已授权的客户端访问，请使用星海 App 或网页端', 'unsupported', true, false],
		['该音源未声明此平台，已跳过', 'unsupported', true, false],
		['请求过于频繁：每60秒最多50次，稍后重试（约26秒）', 'rate-limit', true, true],
		['测试总预算已用尽', 'budget', true, true],
		['上游返回的是加密容器（mflac/mgg/kgm），客户端无法解码', 'encrypted', false, false],
		['Unknown cipher', 'encrypted', false, false],
		['上游返回的是网页/反爬校验页，不是音频文件', 'html', false, false],
		['防盗打击链（实测 0.07MB）', 'anti-theft', false, false],
		['上游未返回有效文件大小（可能为空响应）', 'non-audio', false, true],
		['音源取链超时（12s）', 'timeout', false, true],
		['探测超时', 'timeout', false, true],
		['后端失败: 统一上游请求失败：upstream HTTP 502', 'http', false, true],
		['后端接口状态403', 'http', false, false],
		['无效重定向（HTTP 302，无 Location）', 'http', false, true],
		['QQ音乐所有接口均无可用地址', 'upstream', false, true],
		['所有后端均失败（共17个）', 'upstream', false, true],
		['音源未返回链接', 'source', false, true],
		['未获取到有效播放链接', 'source', false, true],
		['failed', 'source', false, true],
		['音质不符：声明 hires，实际只有约 49 kbps AAC/M4A', 'quality', false, false],
		['无法匹配任何档位：实测 0.92MB（已验证档位：320k=10.29MB）', 'quality', false, false],
	]
	for (const [message, kind, skipped, retryable] of cases) {
		const result = t.classifyFailure(message)
		assert.equal(result.kind, kind, message)
		assert.equal(result.skipped, skipped, message)
		assert.equal(result.retryable, retryable, message)
		assert.ok(result.hint, `${message} should have an actionable hint`)
	}
	assert.equal(t.classifyFailure('', { stage: 'probe' }).kind, 'probe')
	assert.equal(t.classifyFailure('some unknown source exception').kind, 'source')
})

test('keywordFor uses the separate Netease sample unless overridden', () => {
	assert.equal(t.keywordFor('kg'), '晴天')
	assert.equal(t.keywordFor('wy'), '再也没有')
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

test('probeUrl accepts a playable track instead of mistaking the early socket teardown for an aborted read', async () => {
	const http = require('node:http')
	const size = 4 * 1024 * 1024
	const head = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.alloc(4096, 0)])
	const server = http.createServer((req, res) => {
		if (req.method === 'HEAD') {
			res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(size) })
			res.end()
			return
		}
		if (req.headers.range === 'bytes=0-2047') {
			res.writeHead(206, {
				'Content-Type': 'audio/mpeg',
				'Content-Range': `bytes 0-2047/${size}`,
				'Content-Length': '2048',
			})
			res.write(head)
			res.end()
			return
		}
		res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(size) })
		res.end(head)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	try {
		const url = `http://127.0.0.1:${server.address().port}/track.mp3`
		const result = await tester.probeUrl(url, {
			headTimeout: 5000, sniffTimeout: 5000, deadline: Date.now() + 30000,
		})
		assert.equal(result.ok, true, result.error || 'probe should succeed')
		assert.equal(result.container, 'MP3')
		assert.equal(result.sniffError, null)
	}
	finally {
		await new Promise(resolve => server.close(resolve))
	}
})

test('probeUrl keeps its per-step timeouts when no shared deadline is provided', async () => {
	const http = require('node:http')
	const server = http.createServer((req, res) => {
		// 60ms is far below the configured budget but far above a 1ms glitch.
		setTimeout(() => {
			res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': '4096' })
			res.end(Buffer.concat([Buffer.from('fLaC\x00\x00\x00\x22', 'latin1'), Buffer.alloc(4096, 0)]))
		}, 60)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	try {
		const url = `http://127.0.0.1:${server.address().port}/track.flac`
		const result = await tester.probeUrl(url, { headTimeout: 5000, getTimeout: 5000, sniffTimeout: 5000 })
		assert.equal(result.ok, true, result.error || 'probe should succeed without a deadline')
		assert.equal(result.container, 'FLAC')
	}
	finally {
		await new Promise(resolve => server.close(resolve))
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

test('qualitiesFor expands the full tier table or maps a requested one', () => {
	const runtime = {
		sources: {
			kg: { qualitys: ['128k', '320k', 'flac'], actions: ['musicUrl'] },
			tx: { qualitys: ['320k'], actions: ['search'] },
		},
	}
	// “全部音质”按客户端 5 档对应的实际取链档位展开（master / hires /
	// flac / 320k / 128k），与桌面客户端 3.1.43 的菜单同口径；
	// atmos/atmos_plus 仍只作为音源侧审计档位，不混进测试下拉。
	assert.deepEqual(t.qualitiesFor(runtime, 'kg', 'all'), {
		declared: ['128k', '320k', 'flac'],
		qualities: ['master', 'hires', 'flac', '320k', '128k'],
		supported: true,
	})
	assert.deepEqual(t.qualitiesFor(runtime, 'kg', '320k'), {
		declared: ['128k', '320k', 'flac'],
		qualities: ['320k'],
		supported: true,
	})
	// 未声明的单档也要实际测一次，结果里显示失败而不是直接消失。
	assert.deepEqual(t.qualitiesFor(runtime, 'kg', 'master'), {
		declared: ['128k', '320k', 'flac'],
		qualities: ['master'],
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

test('qualityPlan probes only declared tiers for the all sweep', () => {
	const all = ['master', 'atmos_plus', 'atmos', 'hires', 'jyeffect', 'flac24bit', 'flac', '320k', '128k']
	assert.deepEqual(t.qualityPlan(['128k', '320k', 'flac'], all, 'all'), {
		probe: ['flac', '320k', '128k'],
		skip: ['master', 'atmos_plus', 'atmos', 'hires', 'jyeffect', 'flac24bit'],
	})
	// An explicitly requested unsupported tier is still a diagnostic probe.
	assert.deepEqual(t.qualityPlan(['128k', '320k'], ['master'], 'master'), {
		probe: ['master'], skip: [],
	})
})

test('rateLimitCooldownMs reads the wait announced by the source', () => {
	assert.equal(t.rateLimitCooldownMs('请求过于频繁：每60秒最多50次，稍后重试（约26秒）'), 26000)
	assert.equal(t.rateLimitCooldownMs('请求过于频繁，请稍后重试'), 30000)
	assert.equal(t.rateLimitCooldownMs('HTTP 429 retry-after: 12'), 12000)
	assert.equal(t.rateLimitCooldownMs(''), 30000)
})

test('callSource paces every source call when a minimum interval is set', async () => {
	const calls = []
	const context = { queue: Promise.resolve(), lastCall: 0, minIntervalMs: 60 }
	const runtime = { getMusicUrl: async () => { calls.push(Date.now()); return 'https://x/a.mp3' } }
	await Promise.all([
		t.callSource(context, runtime, 'kg', {}, '320k', 1000),
		t.callSource(context, runtime, 'kg', {}, '320k', 1000),
		t.callSource(context, runtime, 'kg', {}, '320k', 1000),
	])
	assert.equal(calls.length, 3)
	assert.ok(calls[1] - calls[0] >= 45, `first gap ${calls[1] - calls[0]}ms`)
	assert.ok(calls[2] - calls[1] >= 45, `second gap ${calls[2] - calls[1]}ms`)
})

test('combo does not retry a rate-limited source call', async () => {
	const context = { queue: Promise.resolve(), lastCall: 0, minIntervalMs: 0 }
	let calls = 0
	const runtime = {
		getMusicUrl: async () => {
			calls += 1
			throw new Error('请求过于频繁：每60秒最多50次，稍后重试（约26秒）')
		},
	}
	const result = await t.combo(context, runtime, 'kg', { hash: 'demo', name: '晴天' }, '128k', 0, {
		sourceTimeout: 1000,
	})
	assert.equal(calls, 1, 'a throttled request must not be retried')
	assert.equal(result.failureKind, 'rate-limit')
	assert.equal(result.skipped, true)
	assert.ok(context.nextCallAt >= Date.now() + 25000, 'remaining cells must wait out the announced cooldown')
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

test('callSource overlaps slow calls up to maxInflight while pacing starts', async () => {
	const starts = []
	const events = []
	let active = 0
	let peak = 0
	const context = {
		queue: Promise.resolve(), lastCall: 0, minIntervalMs: 35, maxInflight: 2,
		maxRateLimitWaitMs: 1500, nextCallAt: 0, nextCallAtByPlatform: new Map(),
		sourcePending: [], sourceInflight: 0,
	}
	const runtime = {
		getMusicUrl: async platform => {
			starts.push(Date.now())
			active += 1
			peak = Math.max(peak, active)
			events.push(`start:${platform}`)
			await new Promise(resolve => setTimeout(resolve, 90))
			active -= 1
			events.push(`end:${platform}`)
			return `https://x/${platform}.mp3`
		},
	}
	await Promise.all([
		t.callSource(context, runtime, 'kg', {}, '320k', 1000),
		t.callSource(context, runtime, 'kw', {}, '320k', 1000),
		t.callSource(context, runtime, 'wy', {}, '320k', 1000),
	])
	assert.equal(starts.length, 3)
	assert.ok(starts[1] - starts[0] >= 25, `starts must still be paced: ${starts[1] - starts[0]}ms`)
	assert.ok(starts[2] - starts[1] >= 25, `starts must still be paced: ${starts[2] - starts[1]}ms`)
	assert.equal(peak, 2, 'two source calls may overlap, never more than maxInflight')
	assert.ok(events.indexOf('start:kw') < events.indexOf('end:kg'), 'second call overlaps the first instead of waiting for it')
})

test('callSource short-circuits a long platform cooldown instead of sleeping', async () => {
	const context = {
		queue: Promise.resolve(), lastCall: 0, minIntervalMs: 0, maxInflight: 1,
		maxRateLimitWaitMs: 100, nextCallAt: 0,
		nextCallAtByPlatform: new Map([['kg', Date.now() + 60000]]),
		sourcePending: [], sourceInflight: 0,
	}
	let calls = 0
	const runtime = { getMusicUrl: async () => { calls += 1; return 'https://x/a.mp3' } }
	const started = Date.now()
	await assert.rejects(() => t.callSource(context, runtime, 'kg', {}, '128k', 1000), /请求过于频繁/)
	assert.ok(Date.now() - started < 100, 'must not wait out the 60s cooldown')
	assert.equal(calls, 0, 'throttled cell must not call the source')
	// 另一个平台不受 kg 冷却影响
	await t.callSource(context, runtime, 'kw', {}, '128k', 1000)
	assert.equal(calls, 1)
})

test('resolveTargets supports explicit source lists and rejects unknown entries', () => {
	assert.throws(() => t.resolveTargets([]), /没有可用音源/)
	assert.throws(() => t.resolveTargets(['definitely-missing.js']), /音源不存在: definitely-missing\.js/)
})
