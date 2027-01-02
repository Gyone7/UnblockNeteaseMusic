// QQ 音乐歌词：fcg_query_lyric_new 直接返回 base64 的 LRC/翻译/罗马音。
// 逐字 QRC 需要 musicu + DES 解码，这里先用官方 LRC（整行时间轴，足够同步）。
// 参考 lx-music-desktop 的 QQ 歌词实现（MIT）。
const request = require('../../request')

const URL_OF = songmid => `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(songmid)}&format=json&nobase64=0&g_tk=5381`

const decode = value => {
	if (!value || typeof value !== 'string') return ''
	try { return Buffer.from(value, 'base64').toString('utf8') }
	catch (error) { return '' }
}

const fetchLyric = async track => {
	const songmid = track && (track.songmid || track.id)
	if (!songmid) throw new Error('QQ 歌词缺少 songmid')
	const response = await request('GET', URL_OF(songmid), {
		referer: 'https://y.qq.com/',
		'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
	})
	if (!response || response.statusCode !== 200) throw new Error('QQ 歌词请求失败：HTTP ' + (response && response.statusCode))
	let json = null
	try { json = await response.json() }
	catch (error) {
		const text = await response.body()
		const start = text.indexOf('{')
		const end = text.lastIndexOf('}')
		if (start >= 0 && end > start) json = JSON.parse(text.slice(start, end + 1))
	}
	if (!json) throw new Error('QQ 歌词解析失败')
	if (Number(json.retcode) !== 0 && Number(json.code) !== 0) throw new Error('QQ 歌词返回异常：' + json.retcode)
	const lrc = decode(json.lyric)
	if (!/\[\d{1,3}:\d{1,2}/.test(lrc)) throw new Error('QQ 歌词没有时间轴')
	return {
		lrc,
		yrc: '',
		tlyric: decode(json.trans),
		romalrc: decode(json.roma),
	}
}

module.exports = { fetchLyric }