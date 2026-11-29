const request = require('../../../request')
const { decodeName, formatSinger, toNumber } = require('../utils')

// Tolerate both plain JSON and a JSONP wrapper.
const parseBody = text => {
	let content = String(text).trim()
	const start = content.indexOf('{')
	const end = content.lastIndexOf('}')
	if (start >= 0 && end > start) content = content.slice(start, end + 1)
	return JSON.parse(content)
}

// Search on Kuwo. Ported from lx-music-desktop kw/musicSearch.js
// (the `search.kuwo.cn/r.s` endpoint the original project had commented out).
const search = async (keyword, page = 1, limit = 30) => {
	const url =
		'http://search.kuwo.cn/r.s?client=kt&' +
		'all=' + encodeURIComponent(keyword) + '&' +
		'pn=' + (page - 1) + '&rn=' + limit + '&' +
		'uid=794762570&ver=kwplayer_ar_9.2.2.1&vipver=1&' +
		'show_copyright_off=1&newver=1&ft=music&cluster=0&' +
		'strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1'

	const response = await request('GET', url)
	const body = await response.body()
	const json = parseBody(body)
	const lists = json.abslist || json.data || []

	const result = []
	lists.forEach(item => {
		const rid = String(item.MUSICRID || '').replace('MUSIC_', '')
		if (!rid) return
		result.push({
			source: 'kw',
			name: decodeName(item.SONGNAME),
			singer: decodeName(formatSinger(item.ARTIST)),
			albumName: decodeName(item.ALBUM),
			interval: toNumber(item.DURATION),
			songmid: rid,
			songId: rid,
		})
	})
	return result
}

module.exports = { search }
