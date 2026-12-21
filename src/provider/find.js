const cache = require('../cache')
const request = require('../request')

const filter = (object, keys) => Object.keys(object || {}).reduce((result, key) => Object.assign(result, keys.includes(key) && {[key]: object[key]}), {})
// Object.keys(object).filter(key => !keys.includes(key)).forEach(key => delete object[key])

const limit = text => {
	const output = [text[0]]
	const length = () => output.reduce((sum, token) => sum + token.length, 0)
	text.slice(1).some(token => length() > 15 ? true : (output.push(token), false))
	return output
}

const detailUrl = id => 'https://music.163.com/api/song/detail?ids=[' + id + ']'
const v3DetailUrl = id => 'https://music.163.com/api/v3/song/detail?c=' + encodeURIComponent(JSON.stringify([{id: Number(id) || id}]))

const normalize = song => {
	const info = filter(song, ['id', 'name', 'alias', 'duration'])
	info.name = (info.name || '')
		.replace(/（\s*cover[:：\s][^）]+）/i, '')
		.replace(/\(\s*cover[:：\s][^\)]+\)/i, '')
		.replace(/（\s*翻自[:：\s][^）]+）/, '')
		.replace(/\(\s*翻自[:：\s][^\)]+\)/, '')
	info.album = filter(song.album, ['id', 'name'])
	info.artists = (song.artists || []).map(artist => filter(artist, ['id', 'name']))
	info.keyword = info.name + ' - ' + limit(info.artists.map(artist => artist.name)).join(' / ')
	return info.name ? info : Promise.reject(new Error('歌曲信息为空'))
}

const fromV3 = id => request('GET', v3DetailUrl(id))
	.then(response => response.json())
	.then(jsonBody => {
		const song = jsonBody && Array.isArray(jsonBody.songs) && jsonBody.songs[0]
		if (!song) throw new Error('歌曲信息查询失败')
		return {
			id: song.id,
			name: song.name,
			alias: song.alia || song.alias || [],
			duration: song.dt || song.duration,
			album: song.al || song.album || {},
			artists: song.ar || song.artists || [],
		}
	})

const find = id => request('GET', detailUrl(id))
	.then(response => response.json())
	.then(jsonBody => {
		const song = jsonBody && Array.isArray(jsonBody.songs) && jsonBody.songs[0]
		// 主接口被频控时会返回 HTTP 200 + { code: 405, msg: '操作频繁' }，没有 songs。
		// 改用 v3 详情接口兜底，避免整首歌在元数据阶段直接失败。
		if (!song) return fromV3(id)
		return {
			id: song.id,
			name: song.name,
			alias: song.alias || song.alia || [],
			duration: song.duration || song.dt,
			album: song.album || song.al || {},
			artists: song.artists || song.ar || [],
		}
	})
	.then(normalize)

module.exports = id => cache(find, id)