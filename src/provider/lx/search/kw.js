const request = require('../../../request')
const { decodeName, formatSinger, toNumber } = require('../utils')
const { parseSizeToMB } = require('../size')

// 酷我搜索的 N_MINFO 字段自带各档大小，参考项目直接在搜索阶段解析，
// 不需要额外请求。level 5 位数字与档位的对应关系保持一致。
const QUALITY_BY_BITRATE = {
	20900: 'master',
	20501: 'atmos_plus',
	20201: 'atmos',
	4000: 'hires',
	2000: 'flac',
	320: '320k',
	128: '128k',
}

const parseMinfo = minfo => {
	const types = []
	const _types = {}
	String(minfo || '').split(';').forEach(segment => {
		const match = segment.match(/level:(\w+),bitrate:(\d+),format:(\w+),size:([\w.]+)/)
		if (!match) return
		const quality = QUALITY_BY_BITRATE[match[2]]
		if (!quality) return
		const size = match[4] ? match[4].toUpperCase() : null
		const mb = parseSizeToMB(size)
		types.push({ type: quality, size, mb })
		_types[quality] = { size, mb }
	})
	// 参考项目会 reverse，让高码率档位排在前面。
	types.reverse()
	return { types, _types }
}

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
		const { types, _types } = parseMinfo(item.N_MINFO)
		result.push({
			source: 'kw',
			name: decodeName(item.SONGNAME),
			singer: decodeName(formatSinger(item.ARTIST)),
			albumName: decodeName(item.ALBUM),
			interval: toNumber(item.DURATION),
			songmid: rid,
			songId: rid,
			types,
			_types,
		})
	})
	return result
}

module.exports = { search, parseMinfo }
