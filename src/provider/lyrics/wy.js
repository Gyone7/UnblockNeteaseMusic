// 网易云歌词：直接用官方接口，字段与客户端需要的 lrc/yrc/tlyric/romalrc 一一对应。
// 网易云本身就是客户端默认歌词源，这里主要给“按实际来源平台取词”提供统一入口。
const request = require('../../request')

const URL_OF = id => `http://music.163.com/api/song/lyric?id=${encodeURIComponent(id)}&lv=1&kv=1&tv=-1&yv=1`

const fetchLyric = async track => {
	const id = track && (track.id || track.songmid || track.songId)
	if (!id) throw new Error('网易云歌词缺少歌曲 id')
	const response = await request('GET', URL_OF(id), {
		referer: 'http://music.163.com/',
		'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
	})
	if (!response || response.statusCode !== 200) throw new Error('网易云歌词请求失败：HTTP ' + (response && response.statusCode))
	const json = await response.json()
	if (!json || json.code !== 200) throw new Error('网易云歌词返回异常：code ' + (json && json.code))
	const pick = value => (value && typeof value === 'object' && typeof value.lyric === 'string' ? value.lyric : '')
	return {
		lrc: pick(json.lrc),
		yrc: pick(json.yrc),
		tlyric: pick(json.tlyric),
		romalrc: pick(json.romalrc),
	}
}

module.exports = { fetchLyric }