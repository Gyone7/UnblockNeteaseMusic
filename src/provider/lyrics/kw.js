// 酷我歌词抓取：酷我返回的是 `TP=content` 包裹的 deflate 数据，解压后再按
// `yeelion` 循环异或。解码结果里每个字带 `<a,b>` 两个偏移量，按 [kuwo:x] 里的
// 八进制参数还原成毫秒时间，才能和音频对上。
// 参考 lx-music-desktop 的酷我歌词实现（MIT）。

const zlib = require('zlib')
const request = require('../../request')
const { swallow } = require('../../util/swallow')

const KEY = Buffer.from('yeelion')
const LRCX_URL = songmid => `http://mlyric.kuwo.cn/mobi.s?f=web&type=lyric&lrcx=1&rid=${encodeURIComponent(songmid)}&encode=utf8`

const inflate = buffer => new Promise((resolve, reject) => {
	zlib.inflate(buffer, (error, result) => error ? reject(error) : resolve(result))
})

const decodeLrcx = async raw => {
	const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || '')
	if (buffer.length < 12 || buffer.toString('utf8', 0, 10).toLowerCase() !== 'tp=content') return ''
	const separator = buffer.indexOf('\r\n\r\n')
	if (separator < 0) return ''
	const inflated = await inflate(buffer.subarray(separator + 4))
	const coded = Buffer.from(inflated.toString(), 'base64')
	const decoded = Buffer.alloc(coded.length)
	for (let index = 0; index < coded.length; index++) decoded[index] = coded[index] ^ KEY[index % KEY.length]
	return decoded.toString('utf8')
}

const timeToMs = (minutes, seconds, fraction) => {
	const ms = Number(String(fraction || '0').padEnd(3, '0').slice(0, 3))
	return (Number(minutes) * 60 + Number(seconds)) * 1000 + (Number.isFinite(ms) ? ms : 0)
}

const msToLrcTime = ms => {
	const value = Math.max(0, Number(ms) || 0)
	const minutes = Math.floor(value / 60000)
	const seconds = Math.floor((value % 60000) / 1000)
	const millis = Math.floor(value % 1000)
	return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}

// 解析 lrcx 文本：返回按行的时间轴、逐字时间与翻译行。
const parseLrcx = raw => {
	const lines = String(raw || '').replace(/\r/g, '').split('\n')
	let offset = 1
	let offset2 = 1
	const parsed = []
	const translations = new Map()
	for (const line of lines) {
		const trimmed = line.trim()
		if (!trimmed) continue
		const kuwoTag = /^\[kuwo:([^\]]+)\]/.exec(trimmed)
		if (kuwoTag) {
			const value = parseInt(kuwoTag[1], 8)
			if (Number.isFinite(value)) {
				const next = Math.trunc(value / 10)
				const next2 = Math.trunc(value % 10)
				if (next > 0 && next2 > 0) {
					offset = next
					offset2 = next2
				}
			}
			continue
		}
		const time = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\](.*)$/.exec(trimmed)
		if (!time) continue
		const start = timeToMs(time[1], time[2], time[3])
		const body = time[4] || ''
		const words = []
		const wordExp = /<(-?\d+),(-?\d+)(?:,-?\d+)?>([^<]*)/g
		let match
		while ((match = wordExp.exec(body))) {
			const first = parseInt(match[1], 10)
			const second = parseInt(match[2], 10)
			const wordStart = Math.trunc(Math.abs((first + second) / (offset * 2)))
			const wordEnd = Math.trunc(Math.abs((first - second) / (offset2 * 2))) + wordStart
			words.push({ start: Math.max(0, wordStart), end: Math.max(wordStart, wordEnd), text: match[3] })
		}
		const text = body.replace(/<[^>]*>/g, '').trim()
		if (!text && !words.length) continue
		const entry = { start, text, words }
		if (parsed.length && parsed[parsed.length - 1].start === start) {
			// 同一时间戳的第二行是翻译，不参与主歌词和逐字。
			const list = translations.get(start) || []
			list.push(text)
			translations.set(start, list)
			continue
		}
		parsed.push(entry)
	}
	parsed.sort((a, b) => a.start - b.start)
	return { lines: parsed, translations }
}

const buildLyrics = raw => {
	const { lines, translations } = parseLrcx(raw)
	if (!lines.length) return null
	const lrc = []
	const yrc = []
	lines.forEach((line, index) => {
		lrc.push(`[${msToLrcTime(line.start)}]${line.text}`)
		const nextStart = index + 1 < lines.length ? lines[index + 1].start : 0
		const words = []
		let cursor = 0
		line.words.forEach(word => {
			const start = Math.max(cursor, Math.min(word.start, Math.max(0, (nextStart || line.start + 60000) - line.start - 1)))
			const end = Math.max(start, word.end)
			const text = word.text
			if (!text) return
			words.push({ start, dur: Math.max(0, end - start), text })
			cursor = end
		})
		if (!words.length && line.text) words.push({ start: 0, dur: 0, text: line.text })
		const end = words.reduce((max, word) => Math.max(max, word.start + word.dur), 0)
		const lineDur = Math.max(0, (nextStart ? nextStart - line.start : end))
		const body = words.length
			? words.map(word => `(${line.start + word.start},${word.dur},0)${word.text}`).join('')
			: ''
		yrc.push(`[${line.start},${lineDur}]${body || `(${line.start},${lineDur},0)${line.text}`}`)
	})
	const tlyric = []
	if (translations.size) {
		lines.forEach(line => {
			const list = translations.get(line.start)
			if (list && list.length) tlyric.push(`[${msToLrcTime(line.start)}]${list.join(' / ')}`)
		})
	}
	return {
		lrc: lrc.join('\n'),
		yrc: yrc.join('\n'),
		tlyric: tlyric.join('\n'),
		romalrc: '',
	}
}

// track 是取链命中时记录下来的平台歌曲信息（酷我用 songmid）。
const fetchLyric = async track => {
	const songmid = track && (track.songmid || track.songId || track.id)
	if (!songmid) throw new Error('酷我歌词缺少 songmid')
	const response = await request('GET', LRCX_URL(songmid), {
		referer: 'http://www.kuwo.cn/',
		'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
	})
	if (!response || response.statusCode !== 200) throw new Error('酷我歌词请求失败：HTTP ' + (response && response.statusCode))
	let raw = null
	try { raw = await response.body(true, 512 * 1024) }
	catch (error) { swallow('provider/lyrics/kw.js#body', error) }
	if (!raw) throw new Error('酷我歌词响应为空')
	const text = await decodeLrcx(raw)
	if (!text) throw new Error('酷我歌词解码失败')
	const lyrics = buildLyrics(text)
	if (!lyrics || !/\[\d{1,2}:\d{2}/.test(lyrics.lrc)) throw new Error('酷我歌词没有时间轴')
	return lyrics
}

module.exports = { fetchLyric, decodeLrcx, parseLrcx, buildLyrics }