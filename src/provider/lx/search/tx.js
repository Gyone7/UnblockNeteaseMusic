const request = require('../../../request')
const { zzcSign } = require('../sign')
const { decodeName, formatSingerName, toNumber } = require('../utils')
const { typeEntry } = require('../size')

// QQ 搜索返回的 file 节点已经带各档大小，无需再调 CgiGetTrackInfo。
// 档位对应关系与参考项目 tx/quality_detail.js 一致：
// size_128mp3 / size_320mp3 / size_flac / size_hires，
// size_new[1] = atmos，size_new[2] = atmos_plus，size_new[0] = master。
const parseTypes = file => {
	const types = []
	const _types = {}
	const push = (quality, bytes) => {
		const entry = typeEntry(bytes)
		if (!entry) return
		types.push(Object.assign({ type: quality }, entry))
		_types[quality] = entry
	}
	if (!file) return { types, _types }
	push('128k', file.size_128mp3)
	push('320k', file.size_320mp3)
	push('flac', file.size_flac)
	push('hires', file.size_hires)
	const extra = Array.isArray(file.size_new) ? file.size_new : []
	push('atmos', extra[1])
	push('atmos_plus', extra[2])
	push('master', extra[0])
	return { types, _types }
}

const makeSearchId = () => {
	let guid = ''
	for (let i = 0; i < 32; i++) guid += Math.floor(Math.random() * 16).toString(16)
	return guid.toUpperCase() + String(Math.floor(Math.random() * 100000)).padStart(5, '0')
}

// Search on QQ Music. Ported from lx-music-desktop tx/musicSearch.js.
const search = async (keyword, page = 1, limit = 50) => {
	const data = {
		comm: {
			_channelid: '0',
			_os_version: '6.2.9200-2',
			ct: '19',
			cv: '2151',
			guid: '1F70E520B2EAA7D25E11760783C53CA9',
			patch: '118',
			psrf_access_token_expiresAt: 0,
			psrf_qqaccess_token: '',
			psrf_qqopenid: '',
			psrf_qqunionid: '',
			tmeAppID: 'qqmusic',
			tmeLoginType: 0,
			uin: '0',
			wid: '7223299733393904640',
		},
		'music.search.SearchCgiService': {
			module: 'music.search.SearchCgiService',
			method: 'DoSearchForQQMusicDesktop',
			param: {
				grp: 1,
				num_per_page: limit,
				page_num: page,
				query: keyword,
				remoteplace: 'txt.newclient.top',
				search_type: 0,
				searchid: makeSearchId(),
			},
		},
	}

	const payload = JSON.stringify(data)
	const sign = zzcSign(payload)
	const response = await request(
		'POST',
		'https://u.y.qq.com/cgi-bin/musics.fcg?sign=' + sign,
		{ 'content-type': 'application/json', 'user-agent': 'QQMusic 14090508(android 12)' },
		payload
	)
	const body = await response.json()
	const req = body['music.search.SearchCgiService'] || body.req
	if (!req || req.code !== 0) throw new Error('qq search failed')

	const raw = (req.data && req.data.body && req.data.body.song && req.data.body.song.list) || []
	const result = []
	raw.forEach(item => {
		if (!item || !item.mid) return
		const { types, _types } = parseTypes(item.file)
		result.push({
			source: 'tx',
			name: decodeName((item.title || item.name || '') + (item.title_extra || '')),
			singer: decodeName(formatSingerName(item.singer, 'name')),
			albumName: decodeName(item.album && item.album.name),
			interval: toNumber(item.interval),
			songmid: item.mid,
			songId: item.id,
			strMediaMid: item.file && item.file.media_mid,
			albumMid: item.album && item.album.mid,
			types,
			_types,
		})
	})
	return result
}

module.exports = { search, parseTypes }
