const request = require('../../../request')
const { miguSign, MIGU_DEVICE_ID } = require('../sign')
const { decodeName, formatSingerName, toNumber } = require('../utils')
const { typeEntry } = require('../size')

// 咪咕搜索返回 audioFormats，formatType 对应档位：
// PQ=128k、HQ=320k、SQ=flac、ZQ24=hires（参考项目 mg/musicSearch.js）。
const QUALITY_BY_FORMAT = { PQ: '128k', HQ: '320k', SQ: 'flac', ZQ24: 'hires' }

const parseTypes = formats => {
	const types = []
	const _types = {}
	;(formats || []).forEach(format => {
		if (!format) return
		const quality = QUALITY_BY_FORMAT[format.formatType]
		if (!quality) return
		const entry = typeEntry(Number(format.asize || format.isize))
		if (!entry) return
		types.push(Object.assign({ type: quality }, entry))
		_types[quality] = entry
	})
	return { types, _types }
}

// Search on Migu. Ported from lx-music-desktop mg/musicSearch.js.
const search = async (keyword, page = 1, limit = 20) => {
	const time = Date.now().toString()
	const sign = miguSign(time, keyword)
	const url =
		'https://jadeite.migu.cn/music_search/v3/search/searchAll?' +
		'isCorrect=0&isCopyright=1&' +
		'searchSwitch=%7B%22song%22%3A1%2C%22album%22%3A0%2C%22singer%22%3A0%2C%22tagSong%22%3A1%2C%22mvSong%22%3A0%2C%22bestShow%22%3A1%2C%22songlist%22%3A0%2C%22lyricSong%22%3A0%7D&' +
		'pageSize=' + limit + '&' +
		'text=' + encodeURIComponent(keyword) + '&' +
		'pageNo=' + page + '&sort=0&sid=USS'

	const response = await request('GET', url, {
		uiVersion: 'A_music_3.6.1',
		deviceId: MIGU_DEVICE_ID,
		timestamp: time,
		sign,
		channel: '0146921',
		'user-agent': 'Mozilla/5.0 (Linux; U; Android 11.0.0; zh-cn; MI 11) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30',
	})
	const body = await response.json()
	if (!body || body.code !== '000000') throw new Error('migu search failed: ' + (body && body.info))

	const groups = (body.songResultData && body.songResultData.resultList) || []
	const result = []
	groups.forEach(group => {
		(group || []).forEach(item => {
			if (!item || !item.songId) return
			const { types, _types } = parseTypes(item.audioFormats)
			result.push({
				source: 'mg',
				name: decodeName(item.name),
				singer: decodeName(formatSingerName(item.singerList, 'name')),
				albumName: decodeName(item.album),
				interval: toNumber(item.duration),
				songmid: item.songId,
				songId: item.songId,
				copyrightId: item.copyrightId,
				types,
				_types,
			})
		})
	})
	return result
}

module.exports = { search, parseTypes }
