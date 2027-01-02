// 酷狗歌词：移植 LX Music 的做法——用「歌名 + hash + 时长」搜索候选，
// 候选声明 KRC 时先解密 KRC（带逐字/翻译/罗马音），否则取 LRC；失败重试。
// 参考 lx-music-desktop 的 kg/lyric.js 与 common/utils/lyricUtils/kg.js（MIT）。
const zlib = require('zlib')
const request = require('../../request')

const HEADERS = {
	'KG-RC': '1',
	'KG-THash': 'expand_search_manager.cpp:852736169:451',
	'user-agent': 'KuGou2012-9020-ExpandSearchManager',
}
const KRC_KEY = Buffer.from([0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69])

const intervalSeconds = value => {
	if (value == null || value === '') return 0
	if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : 0
	const parts = String(value).split(':').map(part => parseInt(part, 10))
	if (parts.some(part => !Number.isFinite(part))) return 0
	let total = 0
	let unit = 1
	while (parts.length) {
		total += parts.pop() * unit
		unit *= 60
	}
	return total
}

const msToLrcTime = ms => {
	const value = Math.max(0, Number(ms) || 0)
	const minutes = Math.floor(value / 60000)
	const seconds = Math.floor((value % 60000) / 1000)
	const millis = Math.floor(value % 1000)
	return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}

const decodeKrc = content => {
	const raw = Buffer.from(String(content || ''), 'base64').subarray(4)
	const output = Buffer.from(raw)
	for (let index = 0; index < output.length; index++) output[index] ^= KRC_KEY[index % 16]
	return zlib.inflateSync(output).toString('utf8')
}

// KRC 结构：[id:$xxx] 头、[language:base64] 翻译/罗马音、每行 `[start,dur]<wstart,wdur,0>字`。
const parseKrc = text => {
	const lines = []
	let roma = null
	let translation = null
	let body = String(text || '').replace(/\r/g, '').replace(/^.*\[id:\$\w+\]\n/, '')
	const language = /\[language:([\w=\\/+]+)\]/.exec(body)
	if (language) {
		body = body.replace(/\[language:[\w=\\/+]+\]\n?/, '')
		try {
			const json = JSON.parse(Buffer.from(language[1], 'base64').toString())
			for (const item of json.content || []) {
				if (item.type === 0) roma = item.lyricContent
				else if (item.type === 1) translation = item.lyricContent
			}
		}
		catch (error) { /* 翻译结构异常时忽略，只保留主歌词 */ }
	}
	const lrc = []
	const yrc = []
	for (const rawLine of body.split('\n')) {
		const head = /^\s*\[(\d+),(\d+)\](.*)$/.exec(rawLine)
		if (!head) continue
		const start = parseInt(head[1], 10)
		const duration = parseInt(head[2], 10)
		const content = head[3]
		const words = []
		const wordExp = /<(\d+),(\d+),\d+>([^<]*)/g
		let word
		while ((word = wordExp.exec(content))) {
			const text = word[3]
			if (!text) continue
			words.push({ start: parseInt(word[1], 10), dur: parseInt(word[2], 10), text })
		}
		const plain = content.replace(/<[^>]*>/g, '').trim()
		if (!plain && !words.length) continue
		// KRC 的逐字时间是相对行首的偏移，转成绝对时间再输出（网易 yrc 要绝对时间）。
		const absolute = words.map(item => ({ start: start + item.start, dur: item.dur, text: item.text }))
		const lineEnd = absolute.reduce((max, item) => Math.max(max, item.start + item.dur), start + duration)
		lrc.push(`[${msToLrcTime(start)}]${plain}`)
		if (absolute.length) {
			yrc.push(`[${start},${Math.max(0, lineEnd - start)}]` + absolute.map(item => `(${item.start},${item.dur},0)${item.text}`).join(''))
		}
		else {
			yrc.push(`[${start},${Math.max(0, duration)}](${start},${Math.max(0, duration)},0)${plain}`)
		}
	}
	const joinLines = arr => (Array.isArray(arr) ? arr.map(parts => (Array.isArray(parts) ? parts.join('') : String(parts || ''))).filter(Boolean) : [])
	const attachTime = lines => lines.map((line, index) => {
		const tag = timeOf(lrc[index])
		return tag ? `${tag}${line}` : ''
	}).filter(Boolean)
	const tlyricLines = joinLines(translation)
	const romaLines = joinLines(roma)
	return {
		lrc: lrc.join('\n'),
		yrc: yrc.join('\n'),
		tlyric: tlyricLines.length ? attachTime(tlyricLines).join('\n') : '',
		romalrc: romaLines.length ? attachTime(romaLines).join('\n') : '',
	}
}

const timeOf = lrcLine => {
	const match = /^(\[[^\]]+\])/.exec(String(lrcLine || ''))
	return match ? match[1] : ''
}

const fetchJson = async (url, retries = 2) => {
	let lastError = null
	for (let attempt = 0; attempt <= retries; attempt++) {
		const response = await request('GET', url, HEADERS)
		if (response && response.statusCode === 200) {
			try { return await response.json() }
			catch (error) { lastError = error }
		}
		else lastError = new Error('HTTP ' + (response && response.statusCode))
	}
	throw lastError || new Error('酷狗歌词请求失败')
}

const fetchLyric = async track => {
	if (!track || !track.name) throw new Error('酷狗歌词缺少歌曲信息')
	const seconds = intervalSeconds(track.interval)
	const searchUrl = 'http://lyrics.kugou.com/search?ver=1&man=yes&client=pc'
		+ '&keyword=' + encodeURIComponent(track.name)
		+ '&hash=' + encodeURIComponent(track.hash || '')
		+ '&timelength=' + seconds * 1000
		+ '&lrctxt=1'
	const search = await fetchJson(searchUrl)
	const candidate = (search && Array.isArray(search.candidates) ? search.candidates : [])[0]
	if (!candidate) throw new Error('酷狗没有匹配的歌词')
	const format = Number(candidate.krctype) === 1 && Number(candidate.contenttype) !== 1 ? 'krc' : 'lrc'
	const downloadUrl = 'http://lyrics.kugou.com/download?ver=1&client=pc'
		+ '&id=' + encodeURIComponent(candidate.id)
		+ '&accesskey=' + encodeURIComponent(candidate.accesskey)
		+ '&fmt=' + format + '&charset=utf8'
	const payload = await fetchJson(downloadUrl)
	if (!payload || !payload.content) throw new Error('酷狗歌词下载为空')
	const fmt = String(payload.fmt || format).toLowerCase()
	const lyrics = fmt === 'krc'
		? parseKrc(decodeKrc(payload.content))
		: { lrc: Buffer.from(payload.content, 'base64').toString('utf8'), yrc: '', tlyric: '', romalrc: '' }
	if (!lyrics.lrc || !/\[\d{1,3}:\d{1,2}/.test(lyrics.lrc)) throw new Error('酷狗歌词没有时间轴')
	return lyrics
}

module.exports = { fetchLyric, decodeKrc, parseKrc }