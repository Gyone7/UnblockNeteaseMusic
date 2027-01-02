process.env.LX_LYRIC_PERSIST = 'false'
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')

const kw = require('../src/provider/lyrics/kw')
const kg = require('../src/provider/lyrics/kg')
const mg = require('../src/provider/lyrics/mg')
const match = require('../src/provider/lyrics/match')
const fallback = require('../src/provider/lyrics/fallback')
const lyrics = require('../src/provider/lyrics')
const hook = require('../src/hook/lyric')
const crypto = require('../src/crypto')

test('酷我 lrcx：逐字时间、翻译拆分、LRC/YRC 生成', () => {
	const raw = [
		'[kuwo:115]',
		'[ti:测试]',
		'[00:00.000]<2604,-2604>可<5208,0>爱',
		'[00:05.960]<8344,-8344>词<16688,0>：<25032,8344>徐',
		'[00:05.960]translation line',
	].join('\n')
	const parsed = kw.parseLrcx(raw)
	assert.equal(parsed.lines.length, 2)
	assert.equal(parsed.lines[0].text, '可爱')
	assert.equal(parsed.lines[0].words.length, 2)
	assert.deepEqual(parsed.translations.get(5960), ['translation line'])

	const built = kw.buildLyrics(raw)
	assert.match(built.lrc, /\[00:00\.000\]可爱/)
	assert.match(built.lrc, /\[00:05\.960\]词：徐/)
	assert.match(built.yrc, /^\[0,\d+\]\(0,\d+,0\)可/)
	assert.match(built.tlyric, /\[00:05\.960\]translation line/)
	assert.equal(built.romalrc, '')
})

test('咪咕 MRC 行转 LRC', () => {
	const lrc = mg.mrcToLrc('[1000,500](1000,100)你(1100,100)好\n[2000,300](2000,300)再见')
	assert.match(lrc, /\[00:01\.000\]你好/)
	assert.match(lrc, /\[00:02\.000\]再见/)
})

test('咪咕 MRC 同时产出逐字 YRC', () => {
	const lyrics = mg.mrcToLyrics('[1000,500](1000,100)你(1100,100)好')
	assert.equal(lyrics.lrc, '[00:01.000]你好')
	assert.equal(lyrics.yrc, '[1000,500](1000,100,0)你(1100,100,0)好')
})

test('酷狗 KRC 文本解析出整行、逐字与翻译', () => {
	const parsed = kg.parseKrc('[0,1000]<0,500,0>你<500,500,0>好\n[1000,800]<1000,400,0>再<1400,400,0>见')
	assert.equal(parsed.lrc, '[00:00.000]你好\n[00:01.000]再见')
	assert.equal(parsed.yrc, '[0,1000](0,500,0)你(500,500,0)好\n[1000,1800](2000,400,0)再(2400,400,0)见')
})

test('跨平台选条：忽略错歌手/错时长，接受同名同歌手同长度', () => {
	const info = { name: '打上花火', singer: 'DAOKO、米津玄師', interval: 289 }
	const list = [
		{ name: '打上花火', singer: '奔腾的倍革胡', interval: 289 },
		{ name: '打上花火 (Live)', singer: 'DAOKO、米津玄師', interval: 289 },
		{ name: '打上花火', singer: '米津玄師、DAOKO', interval: 289 },
	]
	const best = match.pickBest(info, list)
	assert.ok(best)
	assert.equal(best.singer, '米津玄師、DAOKO')
	assert.equal(match.pickBest({ name: '打上花火', singer: 'DAOKO', interval: 200 }, list), null)
})

test('歌词兜底：主平台失败后按 LX 规则换源取词', async () => {
	const searchers = require('../src/provider/lx/searchers')
	const originalSearch = searchers.kg
	searchers.kg = async () => [{ name: '晴天', singer: '周杰伦', interval: 269, hash: 'h' }]
	const fetchers = {
		kw: { fetchLyric: async () => { throw new Error('kw 无词') } },
		kg: { fetchLyric: async () => ({ lrc: '[00:00.00]kg 歌词', yrc: '', tlyric: '', romalrc: '' }) },
	}
	try {
		const result = await fallback.resolve({
			platform: 'kw',
			track: { songmid: '1' },
			song: { name: '晴天', singer: '周杰伦', albumName: '', interval: 269 },
		}, fetchers)
		assert.equal(result.platform, 'kg')
		assert.match(result.lyric.lrc, /kg 歌词/)
	}
	finally {
		searchers.kg = originalSearch
	}
})

test('歌词回写：替换 lrc/yrc/tlyric，清空旧 klyric，保留其它字段', () => {
	const base = {
		sgc: false,
		code: 200,
		lrc: { version: 47, lyric: '[00:01.00]旧歌词' },
		tlyric: { version: 3, lyric: '[00:01.00]old' },
		yrc: { version: 48, lyric: '[1000,500](1000,500,0)旧' },
		klyric: { version: 1, lyric: '[0,0]old' },
	}
	const next = hook.rewrite(base, {
		platform: 'kw',
		lrc: '[00:00.000]新歌词\n[00:05.000]第二行',
		yrc: '[0,1000](0,500,0)新',
		tlyric: '[00:00.000]new',
		romalrc: '',
	})
	assert.equal(next.code, 200)
	assert.equal(next.sgc, false)
	assert.equal(next.lrc.lyric, '[00:00.000]新歌词\n[00:05.000]第二行')
	assert.equal(next.lrc.version, 47)
	assert.equal(next.yrc.lyric, '[0,1000](0,500,0)新')
	assert.equal(next.tlyric.lyric, '[00:00.000]new')
	assert.equal(next.klyric.lyric, '')
	assert.equal(next.romalrc, undefined)
})

test('歌词回写：明文与 eapi 加密的响应都能解开', () => {
	const plain = Buffer.from(JSON.stringify({ code: 200, lrc: { lyric: '[00:01.00]x' } }))
	const parsedPlain = hook.readJson(plain)
	assert.equal(parsedPlain.encrypted, false)
	assert.equal(parsedPlain.json.lrc.lyric, '[00:01.00]x')

	const encrypted = crypto.eapi.encrypt(Buffer.from(JSON.stringify({ code: 200, lrc: { lyric: '[00:02.00]y' } })))
	const parsedEncrypted = hook.readJson(encrypted)
	assert.equal(parsedEncrypted.encrypted, true)
	assert.equal(parsedEncrypted.json.lrc.lyric, '[00:02.00]y')
})

test('歌词来源表：按 trackId 记住平台并缓存解析结果', async () => {
	const original = lyrics.fetchers.kw.fetchLyric
	let calls = 0
	lyrics.fetchers.kw.fetchLyric = async () => {
		calls += 1
		return { lrc: '[00:00.000]a\n[00:03.000]b', yrc: '', tlyric: '', romalrc: '' }
	}
	try {
		lyrics.clear()
		lyrics.remember('abc', { platform: 'kw', track: { songmid: '1' } })
		assert.equal(lyrics.deliveryOf('abc').platform, 'kw')
		const first = await lyrics.resolve('abc')
		assert.equal(first.platform, 'kw')
		assert.match(first.lrc, /\[00:03\.000\]b/)
		const second = await lyrics.resolve('abc')
		assert.equal(second.lrc, first.lrc)
		assert.equal(calls, 1, '同一首歌第二次解析应该命中缓存')
		assert.equal(await lyrics.resolve('missing'), null)
	}
	finally {
		lyrics.fetchers.kw.fetchLyric = original
		lyrics.clear()
	}
})

test('歌词回写入口：命中来源时改写响应体，未命中时原样透传', async () => {
	const original = lyrics.fetchers.kw.fetchLyric
	lyrics.fetchers.kw.fetchLyric = async () => ({ lrc: '[00:00.000]代理歌词', yrc: '', tlyric: '', romalrc: '' })
	const makeRes = body => {
		const stream = new PassThrough()
		stream.headers = { 'content-type': 'application/json' }
		stream.statusCode = 200
		stream.end(body)
		return stream
	}
	try {
		lyrics.clear()
		lyrics.remember('186145', { platform: 'kw', track: { songmid: '215258' } })
		const body = Buffer.from(JSON.stringify({ code: 200, lrc: { version: 47, lyric: '[00:01.00]官方歌词' } }))
		const proxyRes = makeRes(body)
		const applied = await hook.handle({ netease: { path: '/api/song/lyric/v1', param: { id: '186145' } }, proxyRes, log: null })
		assert.equal(applied, true)
		const parsed = hook.readJson(Buffer.isBuffer(proxyRes.body) ? proxyRes.body : Buffer.from(String(proxyRes.body)))
		assert.match(parsed.json.lrc.lyric, /代理歌词/)

		const untouched = makeRes(Buffer.from(JSON.stringify({ code: 200, lrc: { lyric: '[00:01.00]官方' } })))
		const applied2 = await hook.handle({ netease: { path: '/api/song/lyric/v1', param: { id: 'no-such-track' } }, proxyRes: untouched, log: null })
		assert.equal(applied2, false)
	}
	finally {
		lyrics.fetchers.kw.fetchLyric = original
		lyrics.clear()
	}
})

test('fromDetailed 保留平台与平台条目，供歌词绑定', () => {
	const providerMatch = require('../src/provider/match')
	const song = providerMatch.fromDetailed({
		url: 'http://example.com/a.flac',
		platform: 'kg',
		quality: 'flac',
		track: { name: '晴天', singer: '周杰伦', hash: 'ABC', interval: 269 },
		size: 1234,
		codec: 'flac',
		sampleRate: 44100,
		bitsPerSample: 16,
		channels: 2,
		br: 800000,
	}, 269000, { level: 'lossless' })
	assert.ok(song)
	assert.equal(song.platform, 'kg')
	assert.equal(song.track.hash, 'ABC')
})
