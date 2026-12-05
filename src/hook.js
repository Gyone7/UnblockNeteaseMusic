const cache = require('./cache')
const parse = require('url').parse
const crypto = require('./crypto')
const nodeCrypto = require('crypto')
const request = require('./request')
const match = require('./provider/match')
const activity = require('./provider/lx/activity')
const logs = require('./admin/logs')
const vip = require('./vip')
const appConfig = require('./config')
const querystring = require('querystring')

const REQUEST_BODY_LIMIT = 1024 * 1024
const API_RESPONSE_LIMIT = 16 * 1024 * 1024
const PREVIEW_RESPONSE_LIMIT = 2 * 1024 * 1024

const hook = {
	request: {
		before: () => {},
		after: () => {},
	},
	connect: {
		before: () => {}
	},
	negotiate: {
		before: () => {}
	},
	target: {
		host: new Set(),
		path: new Set()
	}
}

hook.target.host = new Set([
	'music.163.com',
	'interface.music.163.com',
	'interface3.music.163.com',
	'interfacepc.music.163.com',
	'apm.music.163.com',
	'apm3.music.163.com',
	// 'mam.netease.com',
	// 'api.iplay.163.com', // look living
	// 'ac.dun.163yun.com',
	// 'crash.163.com',
	// 'clientlog.music.163.com',
	// 'clientlog3.music.163.com'
])

hook.target.path = new Set([
	'/api/v3/playlist/detail',
	'/api/v3/song/detail',
	'/api/v6/playlist/detail',
	'/api/album/play',
	'/api/artist/privilege',
	'/api/album/privilege',
	'/api/v1/artist',
	'/api/v1/artist/songs',
	'/api/artist/top/song',
	'/api/v1/album',
	'/api/album/v3/detail',
	'/api/playlist/privilege',
	'/api/song/enhance/player/url',
	'/api/song/enhance/player/url/v1',
	'/api/song/enhance/download/url',
	'/api/song/enhance/download/url/v1',
	'/api/song/enhance/privilege',
	'/api/music-vip-membership/client/vip/info',
	'/api/delivery/cashier/pc/vip/icon',
	'/api/music-vip-membership/front/vip/info',
	'/api/vipauth/app/auth/query',
	'/api/dai/distribute/getModelInfoList',
	'/api/rtrs/abt/front/expinfo/list',
	'/api/nuser/account/get',
	'/api/w/nuser/account/get',
	'/batch',
	'/api/batch',
	'/api/v1/search/get',
	'/api/v1/search/song/get',
	'/api/search/complex/get',
	'/api/cloudsearch/pc',
	'/api/v1/playlist/manipulate/tracks',
	'/api/song/like',
	'/api/v1/play/record',
	'/api/playlist/v4/detail',
	'/api/v1/radio/get',
	'/api/v3/discovery/recommend/songs',
	'/api/v1/discovery/recommend/songs'
])

// 用户详情路径带 uid，不能放进固定 Set；客户端启动后会拉一次自己的详情，
// 这份资料会覆盖账号响应里的会员标，因此也要走本地会员改写。
const USER_DETAIL_PATH = /^\/api\/(?:w\/)?v1\/user\/detail(?:\/|$)/
const isTargetPath = path => hook.target.path.has(path) || USER_DETAIL_PATH.test(path)

// 云盘把带宽占满时，网易的会员/账号接口可能迟迟不返回。客户端重启会把这
// 当成“未登录/无会员”。本地会员模式下保留每个登录态最近一次已经改写好的
// 响应，上游超时或报错时用它兜底；只按 cookie 哈希分桶，不落 cookie。
const VIP_FALLBACK_TTL = 7 * 24 * 60 * 60 * 1000
const VIP_FALLBACK_LIMIT = 32
const VIP_FALLBACK_BODY_MAX = 256 * 1024
const vipFallbackCache = new Map()
const vipFallbackKey = ctx => {
	const path = ctx.netease && ctx.netease.path
	const cookie = String(ctx.req.headers.cookie || '')
	if (!path || !cookie || !vip.mode() || !vip.isFallbackPath(path)) return null
	// 优先按登录态 MUSIC_U 分桶；部分请求没有这个 cookie 时再退回整段 cookie。
	const login = cookie.match(/(?:^|;\s*)MUSIC_U=([^;]+)/)
	const identity = nodeCrypto.createHash('sha1').update(login ? login[1] : cookie).digest('hex')
	// vipauth 同一路径会按 resourceType 返回不同授权，必须按资源类型分桶；
	// 但请求体里的时间戳/nonce 每次启动都会变，不能把整个 body 当 key，否则
	// 重启后永远命中不到上一次成功的缓存。
	const resource = path === '/api/vipauth/app/auth/query'
		? String((ctx.netease && ctx.netease.param && (ctx.netease.param.resourceTypeList || ctx.netease.param.resourceType)) || '')
		: ''
	// batch 一次请求里可能包含完全不同的接口组合，不能只按登录态复用。
	const batch = path === '/batch' || path === '/api/batch'
		? nodeCrypto.createHash('sha1').update(String(ctx.req.body || '')).digest('hex')
		: ''
	return path + '|' + identity + '|' + resource + '|' + batch
}
const rememberVipFallback = (ctx, body, encrypted) => {
	const key = vipFallbackKey(ctx)
	if (!key || !body || body.length > VIP_FALLBACK_BODY_MAX) return
	vipFallbackCache.delete(key)
	vipFallbackCache.set(key, {body, encrypted: Boolean(encrypted), at: Date.now()})
	while (vipFallbackCache.size > VIP_FALLBACK_LIMIT) {
		vipFallbackCache.delete(vipFallbackCache.keys().next().value)
	}
}
const recallVipFallback = ctx => {
	const key = vipFallbackKey(ctx)
	if (!key) return null
	const entry = vipFallbackCache.get(key)
	if (!entry) return null
	if (Date.now() - entry.at > VIP_FALLBACK_TTL) {
		vipFallbackCache.delete(key)
		return null
	}
	return entry
}

const domainList = [
	'music.163.com', 
	'music.126.net',
	'iplay.163.com',
	'look.163.com',
	'y.163.com',
]

// Keep only request parameters that are useful for debugging; never persist
// cookies, headers or account material.
const LOG_PARAM_KEYS = new Set([
	'id', 'ids', 'br', 'e_r', 'level', 'encodeType', 'immerseType', 'pid', 'trackIds',
	'op', 'limit', 'offset', 'type', 'quality', 'songId', 'albumId', 'artistId',
	'resourceType', 'resourceTypeList', 'resourceIdList',
])

const summarizeParam = value => {
	if (!value) return null
	if (typeof value === 'string') {
		try { value = JSON.parse(value) } catch (error) { return value.slice(0, 600) }
	}
	if (!value || typeof value !== 'object') return null
	const result = {}
	LOG_PARAM_KEYS.forEach(key => {
		if (value[key] != undefined) result[key] = value[key]
	})
	return Object.keys(result).length ? result : null
}

// Response body snapshot for parsed API responses. It is stored before
// tryMatch mutates jsonBody, so ordinary request details show what Netease
// actually returned rather than a synthesized playback URL.
const RESPONSE_PREVIEW_LIMIT = 12 * 1024
const TEXT_PREVIEW_TYPE = /(?:json|text|xml|x-www-form-urlencoded|javascript)/i
const previewPatch = value => {
	let text
	try { text = JSON.stringify(value) }
	catch (error) { return null }
	if (!text) return null
	return {
		responsePreview: text.slice(0, RESPONSE_PREVIEW_LIMIT),
		responseTruncated: text.length > RESPONSE_PREVIEW_LIMIT,
		responseBytes: Buffer.byteLength(text),
		responseContentType: 'application/json（解密后）',
		responseCapturedAt: Date.now(),
	}
}

// Ordinary APIs are often EAPI-encrypted too. Buffer the small response, try
// plaintext JSON first, then EAPI decryption, and keep the original bytes for
// the client. This gives the admin detail real content instead of ciphertext.
const previewOrdinaryResponse = ctx => {
	const {proxyRes, netease} = ctx
	if (!ctx.log || !proxyRes || proxyRes.statusCode !== 200) return Promise.resolve()
	const contentType = String(proxyRes.headers['content-type'] || '')
	if (!TEXT_PREVIEW_TYPE.test(contentType)) return Promise.resolve()
	return request.read(proxyRes, true, PREVIEW_RESPONSE_LIMIT)
	.then(buffer => {
		if (!buffer || !buffer.length) return
		proxyRes.body = buffer
		;['transfer-encoding', 'content-encoding', 'content-length'].filter(key => key in proxyRes.headers).forEach(key => delete proxyRes.headers[key])
		const patch = string => string.replace(/([^\\]"\s*:\s*)(\d{16,})(\s*[}|,])/g, '$1"$2"$3')
		let jsonBody = null
		try { jsonBody = JSON.parse(patch(buffer.toString())) }
		catch (error) {
			try { jsonBody = JSON.parse(patch(crypto.eapi.decrypt(buffer).toString())) }
			catch (decryptError) {}
		}
		if (jsonBody && ctx.log) logs.update(ctx.log.rid, previewPatch(jsonBody))
	})
	.catch(error => {
		if (ctx.log) logs.update(ctx.log.rid, {
			error: '响应预览读取失败：' + ((error && error.message) || String(error)),
		})
	})
}

const trackIdsOf = value => {
	if (!value) return []
	let source = value.ids != null ? value.ids : value.id
	if (typeof source === 'string') {
		try { source = JSON.parse(source) } catch (error) {}
	}
	const list = Array.isArray(source) ? source : [source]
	return list
		.map(id => String(id == null ? '' : id).replace(/_0$/, ''))
		.filter(id => /^\d+$/.test(id))
		.slice(0, 20)
}

const rawRequestLog = ctx => {
	if (ctx.log) return ctx.log
	const {req} = ctx
	const url = parse(req.url)
	ctx.log = logs.begin({
		kind: 'request',
		phase: 'received',
		method: req.method,
		path: url.pathname || '',
		urlPath: url.pathname || '',
		host: req.headers.host || '',
		query: String(url.query || '').slice(0, 600),
		ua: String(req.headers['user-agent'] || '').slice(0, 200),
		bodyBytes: req.body ? Buffer.byteLength(req.body) : 0,
	})
	return ctx.log
}

const startRequestLog = (ctx, netease) => {
	if (!netease) return
	const {req} = ctx
	const url = parse(req.url)
	const patch = {
		method: req.method,
		path: netease.path || url.pathname || '',
		urlPath: url.pathname || '',
		host: req.headers.host || '',
		query: String(url.query || '').slice(0, 600),
		ua: String(req.headers['user-agent'] || '').slice(0, 200),
		param: summarizeParam(netease.param),
		trackIds: trackIdsOf(netease.param),
		bodyBytes: req.body ? Buffer.byteLength(req.body) : 0,
		phase: 'parsed',
	}
	if (ctx.log) logs.update(ctx.log.rid, patch)
	else ctx.log = logs.begin(Object.assign({kind: 'request'}, patch))
}

const finishRequestLog = ctx => {
	if (!ctx.log) return
	const patch = {
		status: ctx.proxyRes && ctx.proxyRes.statusCode,
		responseAt: Date.now(),
		durationMs: Date.now() - ctx.log.at,
	}
	if (ctx.error) patch.error = (ctx.error && ctx.error.message) || String(ctx.error)
	logs.finish(ctx.log.rid, patch)
}

// 上游会员接口超时/报错时，用同一登录态最近一次已改写的响应兜底。客户端
// 重启时即使网易接口暂时不可达，也不会从“本地会员”退回未登录状态。
hook.request.fallback = ctx => {
	if (!ctx || !ctx.res || ctx.res.writableEnded) return false
	const entry = recallVipFallback(ctx)
	let plainBody = null
	let encrypted = false
	let fallbackKind = 'vip-cache'

	if (entry) {
		plainBody = entry.body
		encrypted = entry.encrypted
	}
	else if (ctx.error) {
		// 进程刚重启 / 新登录态：内存缓存为空，且上游确实失败（超时/DNS 错误）。
		// 此时不能再直接断连，否则客户端判定「无会员」→ 歌曲变灰、切档弹窗。
		// 按本地会员配置合成一个最小合法权益响应（不含真实个人信息）。
		// 仅在有明确上游错误时合成，保持正常缓存的登录态隔离语义。
		const synthesized = vip.synthesizeResponse(ctx.netease && ctx.netease.path, {
			param: ctx.netease && ctx.netease.param,
		})
		if (synthesized) {
			try {
				plainBody = JSON.stringify(synthesized)
				// 合成的是明文库；若原请求是加密 eapi，回写给客户端时也要加密。
				encrypted = Boolean(ctx.netease && ctx.netease.encrypted)
				// 供后续同样的超时请求复用，避免每次都走合成分支。
				rememberVipFallback(ctx, plainBody, encrypted)
				fallbackKind = 'vip-synthesized'
			}
			catch (error) {
				plainBody = null
			}
		}
	}
	if (!plainBody) return false

	let body
	try {
		body = encrypted ? crypto.eapi.encrypt(Buffer.from(plainBody)) : Buffer.from(plainBody)
	}
	catch (error) {
		return false
	}
	ctx.proxyRes = {
		statusCode: 200,
		readable: false,
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': 'no-store',
			'content-length': String(body.length),
		},
		body,
		on: () => {},
	}
	if (ctx.log) {
		logs.update(ctx.log.rid, {
			status: 200,
			responseAt: Date.now(),
			responseContentType: fallbackKind === 'vip-synthesized'
				? 'application/json（本地会员合成）'
				: 'application/json（本地会员缓存）',
			responsePreview: plainBody.slice(0, RESPONSE_PREVIEW_LIMIT),
			responseTruncated: plainBody.length > RESPONSE_PREVIEW_LIMIT,
			responseBytes: body.length,
			fallback: fallbackKind,
		})
	}
	finishRequestLog(ctx)
	return true
}

hook.request.before = ctx => {
	const {req} = ctx
	// Every client request counts as activity, not just song URLs. Playlist
	// loading and search happen before playback; if maintenance keeps four
	// heavy scripts running, those requests are the first thing the user sees
	// as "无响应". The scheduler and test page read this timestamp.
	activity.markClientRequest()
	req.url = (req.url.startsWith('http://') ? '' : (req.socket.encrypted ? 'https:' : 'http:') + '//' + (domainList.some(domain => (req.headers.host || '').endsWith(domain)) ? req.headers.host : null)) + req.url
	const url = parse(req.url)
	if ([url.hostname, req.headers.host].some(host => host.includes('music.163.com'))) ctx.decision = 'proxy'
	if ([url.hostname, req.headers.host].some(host => hook.target.host.has(host)) && req.method == 'POST' && (url.path == '/api/linux/forward' || url.path.startsWith('/eapi/'))) {
		if (!req.url.includes('stream')) rawRequestLog(ctx)
		if (Number(req.headers['content-length']) > REQUEST_BODY_LIMIT)
			return Promise.reject(ctx.error = Object.assign(new Error('Request body exceeds limit'), {code: 'ERR_ENTITY_TOO_LARGE', status: 413}))
		return request.read(req, false, REQUEST_BODY_LIMIT)
		.then(body => req.body = body)
		.then(body => {
			if ('x-napm-retry' in req.headers) delete req.headers['x-napm-retry']
			req.headers['X-Real-IP'] = '118.88.88.88'
			if (req.url.includes('stream')) return // look living eapi can not be decrypted
			if (body) {
				let data = null
				const netease = {}
				netease.pad = (body.match(/%0+$/) || [''])[0]
				netease.forward = (url.path == '/api/linux/forward')
				if (netease.forward) {
					data = JSON.parse(crypto.linuxapi.decrypt(Buffer.from(body.slice(8, body.length - netease.pad.length), 'hex')).toString())
					netease.path = parse(data.url).path
					netease.param = data.params
				}
				else {
					data = crypto.eapi.decrypt(Buffer.from(body.slice(7, body.length - netease.pad.length), 'hex')).toString().split('-36cd479b6b5-')
					netease.path = data[0]
					netease.param = JSON.parse(data[1])
				}
				netease.path = netease.path.replace(/\/\d*$/, '')
				ctx.netease = netease
				ctx.vipFallback = Boolean(vip.mode() && vip.isFallbackPath(netease.path))
				startRequestLog(ctx, netease)
				// console.log(netease.path, netease.param)

				if (netease.path == '/api/song/enhance/download/url')
					return pretendPlay(ctx)
				if (netease.path == '/api/song/enhance/download/url/v1')
					return pretendPlayV1(ctx)
			}
			else if (ctx.log) {
				logs.update(ctx.log.rid, {
					matchState: 'no-data',
					directReason: 'empty-request-body',
					error: '请求体为空，未解析出网易云接口',
				})
			}
		})
		.catch(error => {
			if (error && error.code === 'ERR_ENTITY_TOO_LARGE') {
				ctx.error = error
				ctx.decision = 'close'
				if (typeof req.destroy === 'function') req.destroy()
				return Promise.reject(error)
			}
			if (ctx.log) logs.update(ctx.log.rid, {
				matchState: 'parse-error',
				directReason: 'request-parse-error',
				error: (error && error.message) || String(error),
			})
			console.log(error, req.url)
		})
	}
	else if ((hook.target.host.has(url.hostname)) && (url.path.startsWith('/weapi/') || url.path.startsWith('/api/'))) {
		req.headers['X-Real-IP'] = '118.88.88.88'
		ctx.netease = {web: true, path: url.path.replace(/^\/weapi\//, '/api/').replace(/\?.+$/, '').replace(/\/\d*$/, ''), param: webParamOf(url.query)}
		ctx.vipFallback = Boolean(vip.mode() && vip.isFallbackPath(ctx.netease.path))
		startRequestLog(ctx, ctx.netease)
	}
	else if (req.url.includes('package')) {
		try {
			const data = req.url.split('package/').pop().split('/')
			const url = parse(crypto.base64.decode(data[0]))
			const id = data[1].replace(/\.\w+/, '')
			req.url = url.href
			req.headers['host'] = url.hostname
			req.headers['cookie'] = null
			ctx.package = {id}
			ctx.decision = 'proxy'
			// if (url.href.includes('google'))
			// 	return request('GET', req.url, req.headers, null, parse('http://127.0.0.1:1080'))
			// 	.then(response => (ctx.res.writeHead(response.statusCode, response.headers), response.pipe(ctx.res)))
		}
		catch(error) {
			ctx.error = error
			ctx.decision = 'close'
		}
	}
}

hook.request.after = ctx => {
	const {req, proxyRes, netease, package, log} = ctx
	if (ctx.vipFallback && proxyRes.statusCode !== 200 && hook.request.fallback(ctx)) return
	if (log) logs.update(log.rid, {status: proxyRes.statusCode, responseAt: Date.now()})
	if (req.headers.host === 'tyst.migu.cn' && proxyRes.headers['content-range'] && proxyRes.statusCode === 200) proxyRes.statusCode = 206
	if (netease && proxyRes.statusCode === 200 && !isTargetPath(netease.path) && ctx.log) {
		return previewOrdinaryResponse(ctx).then(() => finishRequestLog(ctx))
	}
	if (netease && isTargetPath(netease.path) && proxyRes.statusCode == 200) {
		return request.read(proxyRes, true, API_RESPONSE_LIMIT)
		.then(buffer => buffer.length ? proxyRes.body = buffer : Promise.reject())
		.then(buffer => {
			const patch = string => string.replace(/([^\\]"\s*:\s*)(\d{16,})(\s*[}|,])/g, '$1"$2L"$3') // for js precision
			try {
				netease.encrypted = false
				netease.jsonBody = JSON.parse(patch(buffer.toString()))
			}
			catch(error) {
				netease.encrypted = true
				netease.jsonBody = JSON.parse(patch(crypto.eapi.decrypt(buffer).toString()))
			}

			if (log) {
				const preview = previewPatch(netease.jsonBody)
				if (preview) logs.update(log.rid, preview)
			}

			// 会员状态和音质等级要在原样记录之后再改，日志里保留上游真实响应。
			if (vip.mode()) vip.applyLocalVip(netease.jsonBody, netease.path)

			if (new Set([401, 512]).has(netease.jsonBody.code) && !netease.web) {
				if (netease.path.includes('manipulate')) return tryCollect(ctx)
				else if (netease.path == '/api/song/like') return tryLike(ctx)
			}
			else if (netease.path.includes('url')) return tryMatch(ctx)
		})
		.then(() => {
			['transfer-encoding', 'content-encoding', 'content-length'].filter(key => key in proxyRes.headers).forEach(key => delete proxyRes.headers[key])

			const localVip = vip.mode()
			const inject = (key, value) => vip.patchItem(value, localVip)

			let body = JSON.stringify(netease.jsonBody, inject)
			body = body.replace(/([^\\]"\s*:\s*)"(\d{16,})L"(\s*[}|,])/g, '$1$2$3') // for js precision
			if (ctx.vipFallback) rememberVipFallback(ctx, body, netease.encrypted)
			// 临时验收日志：确认 vipauth 的 canUse 最终发给客户端时已经翻成 true。
			if (log && netease.path === '/api/vipauth/app/auth/query')
				logs.update(log.rid, {finalPreview: body.slice(0, 1600)})
			// 临时验收日志：确认 privilege 最终发给客户端的值是否包含 master 和 flag 位。
			if (log && netease.path === '/api/song/enhance/privilege')
				logs.update(log.rid, {
					finalPreview: body.slice(0, 1600),
					finalMaxbr: (body.match(/"maxbr":(\d+)/) || [])[1] || null,
					finalFlag: (body.match(/"flag":(\d+)/) || [])[1] || null,
				})
			proxyRes.body = (netease.encrypted ? crypto.eapi.encrypt(Buffer.from(body)) : body)
			finishRequestLog(ctx)
		})
		.catch(error => {
			ctx.error = error
			if (ctx.vipFallback && hook.request.fallback(ctx)) return
			if (ctx.log) logs.update(ctx.log.rid, {
				matchState: 'parse-error',
				directReason: 'response-parse-error',
			})
			finishRequestLog(ctx)
			return error ? console.log(error, req.url) : null
		})
	}
	else if (package) {
		if (new Set([201, 301, 302, 303, 307, 308]).has(proxyRes.statusCode)) {
			return request(req.method, parse(req.url).resolve(proxyRes.headers.location), req.headers)
			.then(response => ctx.proxyRes = response)
		}
		else if (/p\d+c*.music.126.net/.test(req.url)) {
			proxyRes.headers['content-type'] = 'audio/*'
		}
	}
	if (ctx.log) finishRequestLog(ctx)
}

hook.connect.before = ctx => {
	const {req} = ctx
	const url = parse('https://' + req.url)
	if ([url.hostname, req.headers.host].some(host => hook.target.host.has(host))) {
		if (url.port == 80) {
			req.url = `${global.address || 'localhost'}:${global.port[0]}`
			req.local = true
		}
		else if (global.port[1]) {
			req.url = `${global.address || 'localhost'}:${global.port[1]}`
			req.local = true
		}
		else {
			ctx.decision = 'blank'
		}
	}
	else if (url.href.includes(global.endpoint)) ctx.decision = 'proxy'
}

hook.negotiate.before = ctx => {
	const {req, socket, decision} = ctx
	const url = parse('https://' + req.url)
	const target = hook.target.host
	if (req.local || decision) return
	if (target.has(socket.sni) && !target.has(url.hostname)) {
		target.add(url.hostname)
		ctx.decision = 'blank'
	}
}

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

// Netease can answer HTTP 200 with code 200 and url: null for a song that is
// region/copyright restricted. Treating only code/freeTrialInfo as "needs a
// source" leaves that track without any playable url, which shows up in the
// logs as an unmatched playback. Missing/empty url must trigger the switch too.
//
// A non-empty origin url is not enough either: Netease often returns a 320k
// MP3 or an ordinary flac for a master/Hi-Res request, and that origin url
// would otherwise be delivered as "playable" without ever asking the LX
// source. Compare the requested and origin quality before accepting it.
const LEVEL_QUALITY = {
	standard: '128k', higher: '192k', exhigh: '320k', hq: '320k', lossless: 'flac',
	hires: 'hires', jyeffect: 'jyeffect', sky: 'sky', vivid: 'vivid',
	dolby: 'atmos', atmos: 'atmos', atmos_plus: 'atmos_plus',
	jymaster: 'jymaster', master: 'jymaster',
	surround: 'sky', spatial: 'jyeffect', 'spatial audio': 'jyeffect',
	spatial_audio: 'jyeffect', spatialaudio: 'jyeffect',
	spatial_effect: 'jyeffect', 'spatial-audio': 'jyeffect',
	audio_vivid: 'vivid', audiovivid: 'vivid', sq: 'flac', 'hi-res': 'hires', hi_res: 'hires',
	// 音源实际返回/声明的档位，用于判断原曲是否已经足够，避免把
	// flac24bit 当成未知档位而误判。
	'32k': '32k', '64k': '64k', '128k': '128k', '192k': '192k',
	'256k': '256k', '320k': '320k', flac: 'flac', flac24bit: 'flac24bit',
	'24bit': 'flac24bit',
}
const QUALITY_RANK = {
	'32k': 0, '64k': 1, '128k': 2, '192k': 3, '256k': 4, '320k': 5,
	flac: 6, flac24bit: 7, jyeffect: 7.2,
	atmos: 8, atmos_plus: 8.1, sky: 8.2, vivid: 8.3,
	hires: 9, master: 10, jymaster: 10,
}
const qualityFromLevel = level => LEVEL_QUALITY[String(level || '').toLowerCase()] || null
// 客户端回显的音质档位必须使用客户端自己的 level 名（jymaster/jyeffect/...），
// 不能把音源内部的 master/flac 直接写回去：新版客户端只认这些字符串，不认识就
// 会继续显示切换前的档位。请求什么档位，就把响应里的 level 固定成什么档位。
const CLIENT_LEVEL_ALIASES = {
	master: 'jymaster',
	spatial: 'jyeffect',
	'spatial audio': 'jyeffect',
	spatial_audio: 'jyeffect',
	spatialaudio: 'jyeffect',
	spatial_effect: 'jyeffect',
	'spatial-audio': 'jyeffect',
	surround: 'sky',
	'hi-res': 'hires',
	hi_res: 'hires',
	sq: 'lossless',
	hq: 'exhigh',
	audio_vivid: 'vivid',
	audiovivid: 'vivid',
}
const CLIENT_LEVELS = new Set([
	'standard', 'higher', 'exhigh', 'lossless', 'hires',
	'jyeffect', 'dolby', 'atmos', 'jymaster', 'sky', 'vivid',
])
const clientLevelOf = param => {
	const value = String((param && param.level) || '').trim().toLowerCase()
	if (!value) return null
	if (CLIENT_LEVEL_ALIASES[value]) return CLIENT_LEVEL_ALIASES[value]
	return CLIENT_LEVELS.has(value) ? value : null
}
// 明文 /api、/weapi 请求的音质参数全在 query string 里，不像 eapi 有解密后的
// params 对象。以前 web 分支只记 path，level/br 被丢掉，导致网页端和任何走
// 明文接口的取链一律按默认档处理，客户端切档完全没反应。
const WEB_PARAM_KEYS = ['id', 'ids', 'br', 'level', 'encodeType', 'immerseType', 'e_r', 'resourceType', 'resourceTypeList']
const webParamOf = query => {
	const parsed = query ? querystring.parse(query) : {}
	const param = {}
	WEB_PARAM_KEYS.forEach(key => {
		if (parsed[key] !== undefined) param[key] = parsed[key]
	})
	return param
}
const SOURCE_LEVEL_ALIASES = {
	master: 'jymaster',
	flac: 'lossless',
	flac24bit: 'hires',
	'24bit': 'hires',
	'320k': 'exhigh',
	'256k': 'higher',
	'192k': 'higher',
	'128k': 'standard',
}
const responseLevelOf = (param, song, br) => {
	const requestedLevel = clientLevelOf(param)
	const requestedQuality = requestedQualityOf(param)
	const source = String((song && song.level) || '').trim().toLowerCase()
	const sourceLevel = SOURCE_LEVEL_ALIASES[source]
		|| (CLIENT_LEVELS.has(source) ? source : null)
		|| vip.audioLevel(br)
	// 只有实际交付档位满足请求档位时才回显请求档位。降级时返回实际档位，
	// 避免客户端把 128k MP3 / 16bit FLAC 标成 higher/jyeffect 并写进自己的缓存。
	if (requestedLevel && requestedQuality && qualitySatisfies(actualQualityOf(song), requestedQuality))
		return requestedLevel
	return sourceLevel || requestedLevel
}
const actualQualityOf = item => {
	const declared = qualityFromLevel(item.level)
	if (declared) return declared
	const type = String(item.type || item.encodeType || '').toLowerCase()
	if (/flac/.test(type)) return 'flac'
	const br = Number(item.br) || 0
	if (br >= 320000) return '320k'
	if (br >= 192000) return '192k'
	if (br >= 128000) return '128k'
	return null
}
const requestedQualityOf = param => {
	let requested = qualityFromLevel(param && param.level)
	if (!requested && param && param.br) {
		const br = Number(param.br) || 0
		if (br >= 1400000) requested = 'hires'
		else if (br >= 999000) requested = 'flac'
		else if (br >= 320000) requested = '320k'
	}
	return requested
}
// Spatial / immersive effects are separate deliverables, not a resolution
// tier.  A plain Hi-Res or 24-bit URL must not satisfy a jyeffect request just
// because its numeric resolution rank is higher; otherwise the client gets
// hires and never asks a source for the real spatial stream.
const QUALITY_FAMILY = {
	jyeffect: 'spatial', sky: 'spatial', vivid: 'spatial',
	atmos: 'atmos', atmos_plus: 'atmos',
}
const qualitySatisfies = (actual, requested) => {
	if (!actual || !requested) return false
	if (actual === requested) return true
	if (requested === 'jyeffect' || requested === 'sky' || requested === 'vivid') return false
	if (requested === 'atmos' || requested === 'atmos_plus')
		return QUALITY_FAMILY[actual] === 'atmos'
	return QUALITY_RANK[actual] >= QUALITY_RANK[requested]
}
const isFlacUrl = url => /\.flac(?:[?#]|$)/i.test(String(url || ''))
	|| /[?&](?:q|quality|format)=flac(?:[&#]|$)/i.test(String(url || ''))

const needsSource = (item, requested) => {
	if (!item) return false
	if (item.code != 200 || item.freeTrialInfo || !String(item.url || '').trim()) return true
	if (!requested) return false
	const actual = actualQualityOf(item)
	if (!actual) return true
	return !qualitySatisfies(actual, requested)
}

// 换源失败时，如果上游只给了 30 秒试听，不能把这条响应原样交给客户端：
// 客户端会把它写进缓存，之后重启也继续只播 30 秒。清掉 url / 试听标记，
// 让客户端明确失败并重试，下一次请求就有机会拿到完整外部音源。
const blockTrial = item => {
	if (!item || !item.freeTrialInfo) return false
	item.url = ''
	item.code = 404
	item.freeTrialInfo = null
	item.freeTrialPrivilege = null
	item.freeTimeTrialPrivilege = null
	item.message = '音源未就绪，已阻止试听片段下发'
	return true
}

const tryMatch = ctx => {
	const {req, netease} = ctx
	activity.markSongRequest()
	const {jsonBody} = netease
	const param = netease.param || {}
	const desiredQuality = requestedQualityOf(param)
	let tasks = [], target = 0
	const markMatch = patch => {
		if (ctx.log && ctx.log.rid) logs.update(ctx.log.rid, patch)
	}

	const inject = item => {
		item.flag = 0
		if (needsSource(item, desiredQuality) && (target == 0 || item.id == target)) {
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
				item.type = song.codec === 'flac' || isFlacUrl(song.url) ? 'flac' : 'mp3'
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
				item.level = responseLevelOf(param, song, item.br)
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
						return cache(computeHash, task, 7 * 24 * 60 * 60 * 1000).then(value => item.md5 = value)
				}
				catch(e) {}
			})
			.catch(error => {
				const message = error && (error.message || error.code)
				const originPlayable = item && item.code == 200
					&& String(item.url || '').trim() && !item.freeTrialInfo
				// 即使没有日志上下文，也不能把 30 秒试听原样透传。
				const trialBlocked = !originPlayable && appConfig.runtime.guard && blockTrial(item)
				if (ctx.log && ctx.log.rid) {
					if (originPlayable) {
						// 换源没命中，但网易原曲仍然可播（通常只是音质低于请求档位）。
						// 回退原曲而不是把整条请求判失败：客户端至少能听到歌，日志里
						// 明确标成“网易原曲（降级）”，不计入换源失败率。
						// level 仍按实际可达档位回显：原曲是 128k 时不能标成 higher，
						// 否则客户端会认为切换成功，实际播放的仍是标准音质。
						item.level = responseLevelOf(param, item, item.br)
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
		const matchable = needsSource(items[0], desiredQuality)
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
		const matchable = needsSource(items[0], desiredQuality)
		markMatch({
			trackIds,
			matchState: matchable ? 'matching' : 'not-needed',
			directReason: matchable ? null : 'playable',
			delivery: matchable ? 'pending' : 'origin',
		})
		tasks = [inject(items[0])]
	}
	else {
		target = netease.web ? 0 : parseInt(((Array.isArray(netease.param.ids) ? netease.param.ids : JSON.parse(netease.param.ids))[0] || 0).toString().replace('_0', '')) // reduce time cost
		const matchable = items.filter(item => needsSource(item, desiredQuality) && (target == 0 || item.id == target))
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

hook._internal = {blockTrial, qualityFromLevel, clientLevelOf, responseLevelOf, actualQualityOf, requestedQualityOf, needsSource, isFlacUrl, rememberVipFallback, recallVipFallback, webParamOf}

module.exports = hook
