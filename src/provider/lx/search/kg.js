const request = require('../../../request')
const { decodeName, formatSingerName, toNumber } = require('../utils')

// Search on Kugou. Ported from lx-music-desktop kg/musicSearch.js.
const search = async (keyword, page = 1, limit = 30) => {
	const url =
		'http://songsearch.kugou.com/song_search_v2?' +
		'platform=AndroidFilter&iscorrection=1&' +
		'keyword=' + encodeURIComponent(keyword) + '&' +
		'hifiquality=0&pagesize=' + limit + '&PrivilegeFilter=0&page=' + page

	const response = await request('GET', url)
	const body = await response.json()
	if (!body || body.error_code !== 0) throw new Error('kugou search failed')

	const lists = (body.data && body.data.lists) || []
	const result = []
	lists.forEach(item => {
		if (!item || !item.FileHash) return
		const singers = item.Singers == null ? item.SingerName : item.Singers
		result.push({
			source: 'kg',
			name: decodeName(`${item.OriSongName || ''}${item.Suffix ? ' ' + item.Suffix : ''}`),
			singer: decodeName(formatSingerName(singers, 'name')),
			albumName: decodeName(item.AlbumName),
			interval: toNumber(item.Duration),
			songmid: item.Audioid,
			hash: item.FileHash,
			hashes: {
				'128k': item.FileHash,
				'320k': item.HQFileHash || item.FileHash,
				flac: item.SQFileHash || item.FileHash,
				// ResFileHash 指向 55MB 左右的高码率文件（酷狗 detail 里标为 high/hires）。
				hires: item.ResFileHash || item.SQFileHash || item.FileHash,
				flac24bit: item.ResFileHash || item.FileHash,
			},
		})
	})
	return result
}

module.exports = { search }
