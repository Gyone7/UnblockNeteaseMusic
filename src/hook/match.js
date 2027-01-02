'use strict'

const { swallow } = require('../util/swallow')

// 取链：把网易返回的“无版权 / 试听 / 低音质”条目换成 LX 音源，
// 以及收藏、喜欢、下载等旧接口的兼容处理。

const request = require('../request')
const crypto = require('../crypto')
const match = require('../provider/match')
const activity = require('../provider/lx/activity')
const logs = require('../admin/logs')
const httpCache = require('../cache')
const querystring = require('querystring')
const quality = require('./quality')
const lyricStore = require('../provider/lyrics')

const pretendPlay = ctx => {
	const {req, netease} = ctx
	const turn = 'http://music.163.com/api/song/enhance/player/url'
	let query = null
	if (netease.forward) {
		const {id, br} = netease.param
		netease.param = {ids: `["${id}"]`, br}
		query = crypto.linuxapi.encryptRequest(turn, netease.param)
	}
	else {
		const {id, br, e_r, header} = netease.param
		netease.param = {ids: `["${id}"]`, br, e_r, header}
		query = crypto.eapi.encryptRequest(turn, netease.param)
	}
	req.url = query.url
	req.body = query.body + netease.pad
}

// v1 下载请求带的是 level 而不是 br，转成播放取链接口时要把 level / encodeType
// 原样带上，否则上游会按默认音质返回。
const pretendPlayV1 = ctx => {
	const {req, netease} = ctx
	const turn = 'http://music.163.com/api/song/enhance/player/url/v1'
	let query = null
	const {id, level, encodeType, immerseType, e_r, header} = netease.param
	if (netease.forward) {
		netease.param = {ids: `["${id}"]`, level, encodeType: encodeType || 'flac', immerseType}
		query = crypto.linuxapi.encryptRequest(turn, netease.param)
	}
	else {
		netease.param = {ids: `["${id}"]`, level, encodeType: encodeType || 'flac', immerseType, e_r, header}
		query = crypto.eapi.encryptRequest(turn, netease.param)
	}
	req.url = query.url
	req.body = query.body + netease.pad
}

const tryCollect = ctx => {
	const {req, netease} = ctx
	const {trackIds, pid, op} = netease.param
	const trackId = (Array.isArray(trackIds) ? trackIds : JSON.parse(trackIds))[0]
	return request('POST', 'http://music.163.com/api/playlist/manipulate/tracks', req.headers, `trackIds=[${trackId},${trackId}]&pid=${pid}&op=${op}`).then(response => response.json())
	.then(jsonBody => {
		netease.jsonBody = jsonBody
	})
	.catch(() => {})
}

const tryLike = ctx => {
	const {req, netease} = ctx
	const {trackId} = netease.param
	let pid = 0, userId = 0
	return request('GET', 'http://music.163.com/api/v1/user/info', req.headers).then(response => response.json())
	.then(jsonBody => {
		userId = jsonBody.userPoint.userId
		return request('GET', `http://music.163.com/api/user/playlist?uid=${userId}&limit=1`, req.headers).then(response => response.json())
	})
	.then(jsonBody => {
		pid = jsonBody.playlist[0].id
		return request('POST', 'http://music.163.com/api/playlist/manipulate/tracks', req.headers, `trackIds=[${trackId},${trackId}]&pid=${pid}&op=add`).then(response => response.json())
	})
	.then(jsonBody => {
		if (new Set([200, 502]).has(jsonBody.code)) {
			netease.jsonBody = {code: 200, playlistId: pid}
		}
	})
	.catch(() => {})
}

const computeHash = task => request('GET', task.url).then(response => crypto.md5.pipe(response))

const tryMatch = ctx => {
	const {req, netease} = ctx
	activity.markSongRequest()
	const {jsonBody} = netease
	const param = netease.param || {}
	const desiredQuality = quality.requestedQualityOf(param)
	let tasks = [], target = 0
	const markMatch = patch => {
		if (ctx.log && ctx.log.rid) logs.update(ctx.log.rid, patch)
	}

	const inject = item => {
		item.flag = 0
		if (quality.needsSource(item, desiredQuality) && (target == 0 || item.id == target)) {
			return match(item.id, null, {
				rid: ctx.log && ctx.log.rid,
				path: netease.path,
				method: req.method,
				ua: req.headers['user-agent'] || '',
				level: param.level || null,
				br: parseInt(param.br) || null,
				encodeType: param.encodeType || null,
				immerseType: param.immerseType || null,
			})
			.then(song => {
				// 记住这条歌最终由哪个平台/哪条条目供链，歌词请求按同一条目取词。
				if (song && song.platform) lyricStore.remember(item.id, {
					platform: song.platform,
					track: song.track || null,
					quality: song.quality || null,
					song: song.meta || {
						name: item.name,
						singer: Array.isArray(item.ar) ? item.ar.map(artist => artist && artist.name).filter(Boolean).join('、') : '',
						albumName: item.al && item.al.name,
						interval: item.dt ? Math.round(item.dt / 1000) : null,
					},
				})
				item.type = song.codec === 'flac' || quality.isFlacUrl(song.url) ? 'flac' : 'mp3'
				item.url = global.endpoint ? `${global.endpoint}/package/${crypto.base64.encode(song.url)}/${item.id}.${item.type}` : song.url
				item.md5 = song.md5 || crypto.md5.digest(song.url)
				item.br = song.br || 128000
				item.size = song.size
				item.code = 200
				item.freeTrialInfo = null
				// 新版客户端按 level / encodeType 判断拿到的音质，缺失时会当成
				// 无法识别的音频而拒绝播放。
				item.encodeType = item.type
				// 客户端靠响应中的 level 更新“当前音质”。只有源实际达到请求档位时
				// 才回显请求值；发生降级时回显实际档位，避免把 128k 标成 higher、
				// 把普通 FLAC 标成 hires，让客户端误以为切换成功。
				item.level = quality.responseLevelOf(param, song, item.br)
				if (ctx.log && ctx.log.rid) logs.update(ctx.log.rid, { delivery: 'source' })
				return song
			})
			.then(song => {
				if (!netease.path.includes('download') || song.md5) return
				const newer = (base, target) => {
					const difference =
						Array.from([base, target])
						.map(version => version.split('.').slice(0, 3).map(number => parseInt(number) || 0))
						.reduce((aggregation, current) => !aggregation.length ? current.map(element => [element]) : aggregation.map((element, index) => element.concat(current[index])), [])
						.filter(pair => pair[0] != pair[1])[0]
					return !difference || difference[0] <= difference[1]
				}
				const limit = {android: '0.0.0', osx: '0.0.0'}
				const task = {key: song.url.replace(/\?.*$/, '').replace(/(?<=kugou\.com\/)\w+\/\w+\//, '').replace(/(?<=kuwo\.cn\/)\w+\/\w+\/resource\//, ''), url: song.url}
				try {
					let {header} = netease.param
					header = typeof(header) === 'string' ? JSON.parse(header) : header
					const cookie = querystring.parse(req.headers.cookie.replace(/\s/g, ''), ';')
					const os = header.os || cookie.os, version = header.appver || cookie.appver
					if (os in limit && newer(limit[os], version))
						return httpCache(computeHash, task, 7 * 24 * 60 * 60 * 1000).then(value => item.md5 = value)
				}
				catch (e) { swallow('hook/match.js#1', e) }
			})
			.catch(error => {
				const message = error && (error.message || error.code)
				const originPlayable = item && item.code == 200
					&& String(item.url || '').trim() && !item.freeTrialInfo
				// 即使没有日志上下文，也不能把 30 秒试听原样透传。
				// 这里不再要求 runtime.guard：音源已就绪但本次换源失败时，
				// 上游返回的 freeTrialInfo 仍然是试听片段，透传就会变成
				// “会员掉了/只能试听 30 秒”。宁可回 404 让客户端重试。
				const trialBlocked = !originPlayable && quality.blockTrial(item)
				if (ctx.log && ctx.log.rid) {
					if (originPlayable) {
						// 换源没命中，但网易原曲仍然可播（通常只是音质低于请求档位）。
						// 回退原曲而不是把整条请求判失败：客户端至少能听到歌，日志里
						// 明确标成“网易原曲（降级）”，不计入换源失败率。
						item.level = quality.responseLevelOf(param, item, item.br)
						logs.update(ctx.log.rid, {
							matchState: 'not-needed',
							directReason: 'quality-degraded',
							delivery: 'origin-degraded',
							error: '换源未命中，已回退网易原曲（音质低于请求档位）',
						})
					}
					else {
						logs.update(ctx.log.rid, Object.assign({
							matchState: 'match-error',
							directReason: trialBlocked ? 'trial-blocked' : 'match-error',
							error: trialBlocked
								? '音源未就绪，已阻止 30 秒试听下发'
								: ((message && !/Cannot convert undefined or null to object/i.test(message))
									? message
									: '未获取到歌曲信息或音源不可用'),
						}, trialBlocked ? {delivery: 'failed'} : {}))
					}
				}
			})
		}
		else if (item.code == 200 && netease.web) {
			item.url = item.url.replace(/(m\d+?)(?!c)\.music\.126\.net/, '$1c.music.126.net')
		}
	}

	const sourceItems = !Array.isArray(jsonBody.data)
		? [jsonBody.data]
		: jsonBody.data.slice()
	const items = sourceItems.filter(item => item && typeof item === 'object')
	const trackIds = items.map(item => item.id).filter(Boolean).map(String)
	if (!items.length) {
		markMatch({
			matchState: 'no-data',
			directReason: 'no-track-data',
			trackIds: [],
			delivery: 'failed',
		})
		return Promise.resolve([])
	}

	if (!Array.isArray(jsonBody.data)) {
		const matchable = quality.needsSource(items[0], desiredQuality)
		markMatch({
			trackIds,
			matchState: matchable ? 'matching' : 'not-needed',
			directReason: matchable ? null : 'playable',
			delivery: matchable ? 'pending' : 'origin',
		})
		tasks = [inject(items[0])]
	}
	else if (netease.path.includes('download')) {
		jsonBody.data = items[0]
		const matchable = quality.needsSource(items[0], desiredQuality)
		markMatch({
			trackIds,
			matchState: matchable ? 'matching' : 'not-needed',
			directReason: matchable ? null : 'playable',
			delivery: matchable ? 'pending' : 'origin',
		})
		tasks = [inject(items[0])]
	}
	else {
		// xeapi 的请求体是 aegis 信封，路径能解析但 songs 参数拿不到；
		// 没有 ids 时不要解引用 null，交给下面的 needsSource 按回包实际档位判断。
		const ids = netease.param && netease.param.ids
		target = ids
			? parseInt(((Array.isArray(ids) ? ids : JSON.parse(ids))[0] || 0).toString().replace('_0', ''))
			: 0
		const matchable = items.filter(item => quality.needsSource(item, desiredQuality) && (target == 0 || item.id == target))
		markMatch({
			trackIds,
			matchState: matchable.length ? 'matching' : 'not-needed',
			directReason: matchable.length ? null : 'playable',
			delivery: matchable.length ? 'pending' : 'origin',
		})
		tasks = items.map(item => inject(item))
	}
	return Promise.all(tasks).catch(() => {})
}

module.exports = {
	pretendPlay,
	pretendPlayV1,
	tryCollect,
	tryLike,
	tryMatch,
}