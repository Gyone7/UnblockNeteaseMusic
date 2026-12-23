// 咪咕歌词：移植 LX Music 的做法——MRC（逐字，TEA 加密）优先，缺失时用 lrcUrl；
// 翻译取 trcUrl。MRC 解密参考 lx-music-desktop 的 mg/utils/mrc.js（MIT）。
const request = require('../../request')

const RESOURCE_URL = 'https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?resourceType=2'
const HEADERS = {
	referer: 'https://app.c.nf.migu.cn/',
	channel: '0146921',
	'user-agent': 'Mozilla/5.0 (Linux; Android 5.1.1; Nexus 6 Build/LYZ28E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/59.0.3071.115 Mobile Safari/537.36',
}

const KEYS = [27303562373562475n, 18014862372307051n, 22799692160172081n, 34058940340699235n, 30962724186095721n, 27303523720101991n, 27303523720101998n, 31244139033526382n, 28992395054481524n]
const DELTA = 2654435769n
const MAX = 9223372036854775807n
const MIN = -9223372036854775808n

const toLong = value => {
	let num = typeof value === 'string' ? BigInt('0x' + value) : value
	while (num > MAX) num -= (1n << 64n)
	while (num < MIN) num += (1n << 64n)
	return num
}

const decryptMrc = data => {
	if (!data || data.length < 32) return data
	const length = Math.floor(data.length / 16)
	const words = []
	for (let index = 0; index < length; index++) words.push(toLong(data.substring(index * 16, index * 16 + 16)))
	let previous = words[0]
	let sum = toLong((6n + (52n / BigInt(length))) * DELTA)
	while (true) {
		const delta = sum
		if (delta === 0n) break
		const mix = toLong(3n & toLong(delta >> 2n))
		let cursor = BigInt(length)
		while (true) {
			cursor--
			if (cursor <= 0n) break
			const before = words[Number(cursor) - 1]
			const index = Number(cursor)
			previous = toLong(words[index] - (toLong(toLong(previous ^ delta) + toLong(before ^ KEYS[Number(toLong(toLong(3n & cursor) ^ mix))])) ^ toLong(toLong(toLong(before >> 5n) ^ toLong(previous << 2n)) + toLong(toLong(previous >> 3n) ^ toLong(before << 4n)))))
			words[index] = previous
		}
		const last = words[length - 1]
		previous = toLong(words[0] - toLong(toLong(toLong(KEYS[Number(mix)] ^ last) + toLong(previous ^ delta)) ^ toLong(toLong(toLong(last >> 5n) ^ toLong(previous << 2n)) + toLong(toLong(previous >> 3n) ^ toLong(last << 4n)))))
		words[0] = previous
		sum = toLong(delta - DELTA)
	}
	return words.map(value => {
		const buffer = Buffer.alloc(8)
		let rest = value
		for (let index = 0; index < 8; index++) {
			buffer[index] = Number(rest & 0xFFn)
			rest >>= 8n
		}
		return buffer.toString('utf16le')
	}).join('')
}

const msToLrcTime = ms => {
	const value = Math.max(0, Number(ms) || 0)
	const minutes = Math.floor(value / 60000)
	const seconds = Math.floor((value % 60000) / 1000)
	const millis = Math.floor(value % 1000)
	return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}

// MRC 行格式：`[开始ms,时长ms](字开始ms,字时长)...`，同时产出整行 LRC 与逐字 YRC。
const mrcToLyrics = text => {
	const lrc = []
	const yrc = []
	for (const rawLine of String(text || '').replace(/\r/g, '').split('\n')) {
		const head = /^\s*\[(\d+),(\d+)\](.*)$/.exec(rawLine)
		if (!head) continue
		const start = parseInt(head[1], 10)
		const duration = parseInt(head[2], 10)
		const content = head[3]
		const words = []
		const wordExp = /\((\d+),(\d+)\)([^(]*)/g
		let word
		while ((word = wordExp.exec(content))) {
			const text = word[3]
			if (!text) continue
			words.push({ start: parseInt(word[1], 10), dur: parseInt(word[2], 10), text })
		}
		const plain = content.replace(/\(\d+,\d+\)/g, '').trim()
		if (!plain && !words.length) continue
		lrc.push(`[${msToLrcTime(start)}]${plain}`)
		const lineEnd = words.reduce((max, item) => Math.max(max, item.start + item.dur), start + duration)
		const body = words.length
			? words.map(item => `(${item.start},${item.dur},0)${item.text}`).join('')
			: `(${start},${Math.max(0, duration)},0)${plain}`
		yrc.push(`[${start},${Math.max(0, lineEnd - start)}]${body}`)
	}
	return { lrc: lrc.join('\n'), yrc: yrc.join('\n') }
}

// 兼容旧调用：只取整行歌词。
const mrcToLrc = text => mrcToLyrics(text).lrc

const fetchText = async (url, retries = 2) => {
	let lastError = null
	for (let attempt = 0; attempt <= retries; attempt++) {
		const response = await request('GET', url, HEADERS)
		if (response && response.statusCode === 200) return response.body()
		lastError = new Error('HTTP ' + (response && response.statusCode))
	}
	throw lastError || new Error('咪咕歌词请求失败')
}

const fetchLyric = async track => {
	const songId = track && (track.songmid || track.songId || track.id)
	if (!songId) throw new Error('咪咕歌词缺少 songId')
	const response = await request('POST', RESOURCE_URL, Object.assign({}, HEADERS, { 'content-type': 'application/x-www-form-urlencoded' }), 'resourceId=' + encodeURIComponent(songId))
	if (!response || response.statusCode !== 200) throw new Error('咪咕歌词请求失败：HTTP ' + (response && response.statusCode))
	const json = await response.json()
	const info = json && Array.isArray(json.resource) ? json.resource[0] : null
	if (!info) throw new Error('咪咕歌词资源为空')
	let lyrics = null
	if (info.mrcUrl) {
		lyrics = mrcToLyrics(decryptMrc(await fetchText(info.mrcUrl)))
	}
	else if (info.lrcUrl) {
		lyrics = { lrc: await fetchText(info.lrcUrl), yrc: '' }
	}
	if (!lyrics || !lyrics.lrc || !/\[\d{1,3}:\d{1,2}/.test(lyrics.lrc)) throw new Error('咪咕歌词没有时间轴')
	let tlyric = ''
	if (info.trcUrl) {
		try { tlyric = await fetchText(info.trcUrl) }
		catch (error) { tlyric = '' }
	}
	return { lrc: lyrics.lrc, yrc: lyrics.yrc || '', tlyric, romalrc: '' }
}

module.exports = { fetchLyric, decryptMrc, mrcToLyrics, mrcToLrc }