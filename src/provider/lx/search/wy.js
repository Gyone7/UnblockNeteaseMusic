const request = require('../../../request')

// Search on Netease Cloud Music so the admin test no longer needs a raw song id.
// A numeric keyword is treated as a song id, which keeps the old id workflow
// available without a dedicated input box.
const detail = async id => {
	const url = 'http://music.163.com/api/song/detail?ids=[' + id + ']'
	const response = await request('GET', url, { referer: 'http://music.163.com/' })
	const json = JSON.parse(await response.body())
	const song = (json.songs && json.songs[0]) || (json.result && json.result.songs && json.result.songs[0])
	if (!song) return []
	const artists = song.artists || song.ar || []
	const album = song.album || song.al || {}
	const duration = song.duration || song.dt || 0
	return [{
		source: 'wy',
		name: song.name,
		singer: artists.map(artist => artist && artist.name).filter(Boolean).join('、'),
		albumName: album.name || '',
		interval: duration ? Math.round(duration / 1000) : 0,
		id: song.id,
		songmid: song.id,
	}]
}

const search = async (keyword, page = 1, limit = 30) => {
	if (/^\d{4,}$/.test(String(keyword).trim())) return detail(String(keyword).trim())
	const offset = (page - 1) * limit
	const url =
		'http://music.163.com/api/search/get?s=' + encodeURIComponent(keyword) +
		'&type=1&offset=' + offset + '&limit=' + limit + '&total=true'
	const response = await request('GET', url, { referer: 'http://music.163.com/' })
	const text = await response.body()
	const json = JSON.parse(text)
	const songs = (json.result && json.result.songs) || []
	return songs.map(song => {
		const artists = song.artists || song.ar || []
		const album = song.album || song.al || {}
		const duration = song.duration || song.dt || 0
		return {
			source: 'wy',
			name: song.name,
			singer: artists.map(artist => artist && artist.name).filter(Boolean).join('、'),
			albumName: album.name || '',
			interval: duration ? Math.round(duration / 1000) : 0,
			id: song.id,
			songmid: song.id,
		}
	}).filter(item => item.id)
}

module.exports = { search }
