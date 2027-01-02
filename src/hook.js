'use strict'

// 代理请求管线：识别 eapi/xeapi/明文接口，解析参数，调用取链与会员改写，
// 最后按原编码回包。具体实现拆在同目录的 hook/ 下：
//   hook/quality.js   音质判断
//   hook/cache.js     会员/歌单兜底缓存
//   hook/logging.js   请求日志与响应预览
//   hook/fallback.js  上游失败时的兜底回包
//   hook/match.js     换源与收藏/喜欢兼容
// 本文件只保留协议识别、请求/响应编排和 connect/negotiate 策略。

const parse = require('url').parse
const crypto = require('./crypto')
const { swallow } = require('./util/swallow')
const request = require('./request')
const activity = require('./provider/lx/activity')
const logs = require('./admin/logs')
const vip = require('./vip')
const routes = require('./routes')
const querystring = require('querystring')
const hookCache = require('./hook/cache')
const logging = require('./hook/logging')
const fallback = require('./hook/fallback')
const aegis = require('./hook/aegis')
const matcher = require('./hook/match')
const quality = require('./hook/quality')
const lyricHook = require('./hook/lyric')

const REQUEST_BODY_LIMIT = 1024 * 1024
const API_RESPONSE_LIMIT = 16 * 1024 * 1024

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

// 全部需要代理解析/改写的路径来自 routes.js 单一注册表：
// 会员、账号、batch、取链、歌单/privilege、搜索、收藏等。
hook.target.path = routes.API_PATHS

const isTargetPath = path => routes.isTarget(path)
const isBatchPath = path => routes.isBatch(path)
const xeapiApiPath = routes.xeapiPath

const domainList = [
	'music.163.com', 
	'music.126.net',
	'iplay.163.com',
	'look.163.com',
	'y.163.com',
]

// 明文 /api、/weapi 请求的音质参数全在 query string 里，不像 eapi 有解密后的
// params 对象。以前 web 分支只记 path，level/br 被丢掉，导致网页端和任何走
// 明文接口的取链一律按默认档处理，客户端切档完全没反应。
const WEB_PARAM_KEYS = ['id', 'ids', 'br', 'level', 'encodeType', 'immerseType', 'e_r', 'resourceType', 'resourceTypeList', 'uid', 'userId']
const webParamOf = query => {
	const parsed = query ? querystring.parse(query) : {}
	const param = {}
	WEB_PARAM_KEYS.forEach(key => {
		if (parsed[key] !== undefined) param[key] = parsed[key]
	})
	return param
}

hook.request.fallback = fallback.serveFallback

// 公钥压制在日志里留一条明确原因，方便回看“客户端为什么没切 xeapi”。
const suppressAegisLog = ctx => {
	if (!ctx || !ctx.log) return
	logs.update(ctx.log.rid, {
		aegis: 'key-suppressed',
		directReason: 'aegis-key-suppressed',
	})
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
	// 新版桌面客户端 3.1.39 起把会员/账号/歌单等接口切到 /xeapi/：请求体是
	// aegis 信封（B/S/R），但 URL 路径仍然直接给出接口名，回包仍是
	// eapi 的 AES-128-ECB。这里按路径登记，回包阶段用同一套 eapi 解密/改包/加密。
	// 不解析请求体，也不影响转发；VIP/账号/歌单这些按路径就能处理的接口即可覆盖。
	if ([url.hostname, req.headers.host].some(host => hook.target.host.has(host)) && req.method == 'POST' && url.path.startsWith('/xeapi/')) {
		req.headers['X-Real-IP'] = '118.88.88.88'
		const rawPath = xeapiApiPath(url.path)
		const netease = {
			xeapi: true,
			rawPath,
			path: rawPath.replace(/\/\d*$/, ''),
			param: null,
			encrypted: true,
		}
		ctx.netease = netease
		ctx.vipFallback = Boolean(vip.mode() && vip.isFallbackPath(netease.path))
		logging.startRequestLog(ctx, netease)
		// 客户端已经切到 xeapi 说明公钥交换曾经成功过：这里补一次压制回包，
		// 让它下一次拿不到公钥后回到 eapi。
		if (aegis.handle(ctx, netease)) suppressAegisLog(ctx)
		return
	}
	if ([url.hostname, req.headers.host].some(host => hook.target.host.has(host)) && req.method == 'POST' && (url.path == '/api/linux/forward' || url.path.startsWith('/eapi/'))) {
		if (!req.url.includes('stream')) logging.rawRequestLog(ctx)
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
				netease.rawPath = netease.path
				netease.path = netease.path.replace(/\/\d*$/, '')
				// 请求阶段就要知道回包是否 EAPI 加密：上游超时、还没读到任何
				// 响应时，fallback 必须按 eapi 加密回写；否则客户端拿到明文
				// JSON 解不开，仍然判定网络失败。after 阶段会按真实回包再修正。
				netease.encrypted = !netease.forward
				ctx.netease = netease
				ctx.vipFallback = Boolean(vip.mode() && vip.isFallbackPath(netease.path))
				logging.startRequestLog(ctx, netease)

				// 公钥交换是最早、也是最关键的一次压制：压掉之后客户端不会
				// 把接口切成 /xeapi/，后续取链参数（level/encodeType）才完整。
				if (aegis.handle(ctx, netease)) {
					suppressAegisLog(ctx)
					return
				}

				if (netease.path == '/api/song/enhance/download/url')
					return matcher.pretendPlay(ctx)
				if (netease.path == '/api/song/enhance/download/url/v1')
					return matcher.pretendPlayV1(ctx)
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
		const rawPath = url.path.replace(/^\/weapi\//, '/api/').replace(/\?.+$/, '')
		ctx.netease = {web: true, rawPath, path: rawPath.replace(/\/\d*$/, ''), param: webParamOf(url.query), encrypted: false}
		ctx.vipFallback = Boolean(vip.mode() && vip.isFallbackPath(ctx.netease.path))
		logging.startRequestLog(ctx, ctx.netease)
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
	const {req, proxyRes, netease, package: pkg, log} = ctx
	// 本地压制（Aegis 公钥交换）没有上游响应，不需要解密/改写，记日志收尾即可。
	if (ctx.localResponse) {
		if (log) logs.update(log.rid, {
			status: proxyRes.statusCode,
			responseAt: Date.now(),
			responseBytes: proxyRes.body ? proxyRes.body.length : null,
			responseContentType: 'application/json（本地压制）',
			responsePreview: ctx.localResponse.plain || null,
			aegis: 'key-suppressed',
			directReason: 'aegis-key-suppressed',
		})
		return logging.finishRequestLog(ctx)
	}
	// 会员接口和歌单/歌曲元数据都允许回放最近一次成功响应；不只是 2xx 才兜底，
	// 上游 5xx / 网关错误同样会让客户端把页面画灰。
	if (proxyRes.statusCode !== 200 && hook.request.fallback(ctx)) return
	if (log) logs.update(log.rid, {status: proxyRes.statusCode, responseAt: Date.now()})
	if (req.headers.host === 'tyst.migu.cn' && proxyRes.headers['content-range'] && proxyRes.statusCode === 200) proxyRes.statusCode = 206
	// 歌词：按这首歌实际供音频的平台回写歌词；失败/未命中时保持原样。
	if (netease && proxyRes.statusCode === 200 && lyricHook.isLyricPath(netease.path)) {
		return lyricHook.handle(ctx)
			.catch(error => {
				swallow('hook.js#lyric', error)
				return false
			})
			.then(applied => {
				if (!applied && ctx.log) logs.update(ctx.log.rid, { lyricSource: null })
				logging.finishRequestLog(ctx)
			})
	}
	if (netease && proxyRes.statusCode === 200 && !isTargetPath(netease.path) && ctx.log) {
		return logging.previewOrdinaryResponse(ctx).then(() => logging.finishRequestLog(ctx))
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
				const preview = logging.previewPatch(netease.jsonBody)
				if (preview) logs.update(log.rid, preview)
			}

			// 会员状态和音质等级要在原样记录之后再改，日志里保留上游真实响应。
			// ownerUid 按当前登录态传入，避免多账号时把别人的资料改成会员。
			if (vip.mode()) vip.applyLocalVip(netease.jsonBody, netease.path, {ownerUid: hookCache.ownerUidFor(ctx)})

			if (new Set([401, 512]).has(netease.jsonBody.code) && !netease.web) {
				if (netease.path.includes('manipulate')) return matcher.tryCollect(ctx)
				else if (netease.path == '/api/song/like') return matcher.tryLike(ctx)
			}
			else if (netease.path.includes('url')) return matcher.tryMatch(ctx)
		})
		.then(() => {
			['transfer-encoding', 'content-encoding', 'content-length'].filter(key => key in proxyRes.headers).forEach(key => delete proxyRes.headers[key])

			const localVip = vip.mode()
			const inject = (key, value) => vip.patchItem(value, localVip)

			let body = JSON.stringify(netease.jsonBody, inject)
			body = body.replace(/([^\\]"\s*:\s*)"(\d{16,})L"(\s*[}|,])/g, '$1$2$3') // for js precision
			if (log && (vip.VIP_INFO_PATHS.includes(netease.path)
				|| vip.VIP_ACCOUNT_PATHS.includes(netease.path)
				|| isBatchPath(netease.path))) {
				// 诊断用：保留改写后的会员/账号/batch 回包，确认前端拿到的是
				// vipType=100 / redVipLevel=8，而不是上游原始过期值。
				logs.update(log.rid, {finalVipPreview: body.slice(0, 2400)})
			}
			if (ctx.vipFallback) hookCache.rememberVipFallback(ctx, body, netease.encrypted)
			// 歌单/歌曲/privilege 等元数据留给弱网兜底；存的是已经改写过音质、
			// 去试听标记的明文响应，回放时客户端不会再看到灰歌/30 秒试听。
			hookCache.rememberStateCache(ctx, body)
			// 记住这个登录态确认过的 uid，代理重启后仍能合成合法的账号/会员响应。
			if (vip.mode()) {
				const confirmed = hookCache.confirmedOwnerUid(netease.jsonBody, netease.rawPath || netease.path)
				if (confirmed) hookCache.rememberOwnerUidFor(ctx, confirmed)
			}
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
			logging.finishRequestLog(ctx)
		})
		.catch(error => {
			ctx.error = error
			// 解析失败既可能是上游返回了截断 JSON（弱网大响应），也可能是加密
			// 响应不完整。优先回放同一登录态的最近一次成功响应。
			if (hook.request.fallback(ctx)) return
			if (ctx.log) logs.update(ctx.log.rid, {
				matchState: 'parse-error',
				directReason: 'response-parse-error',
				error: (error && error.message) || String(error),
			})
			// 没有可用缓存时也不能把截断的响应体继续发给客户端：那会让客户端
			// 把「解析失败」缓存成空歌单/未登录。API 请求返回规范 502 JSON，
			// 客户端会按网络错误重试，而不是写坏本地状态。
			if (netease && !String(netease.path || '').includes('url')) {
				const message = JSON.stringify({code: 502, msg: 'upstream response truncated'})
				const headers = proxyRes.headers || (proxyRes.headers = {})
				;['transfer-encoding', 'content-encoding', 'content-length'].filter(key => key in headers).forEach(key => delete headers[key])
				proxyRes.statusCode = 502
				headers['content-type'] = 'application/json; charset=utf-8'
				headers['cache-control'] = 'no-store'
				headers['x-unblock-fallback'] = 'none'
				proxyRes.body = message
				headers['content-length'] = String(Buffer.byteLength(message))
			}
			logging.finishRequestLog(ctx)
			return error ? console.log(error, req.url) : null
		})
	}
	else if (pkg) {
		if (new Set([201, 301, 302, 303, 307, 308]).has(proxyRes.statusCode)) {
			return request(req.method, parse(req.url).resolve(proxyRes.headers.location), req.headers)
			.then(response => ctx.proxyRes = response)
		}
		else if (/p\d+c*.music.126.net/.test(req.url)) {
			proxyRes.headers['content-type'] = 'audio/*'
		}
	}
	if (ctx.log) logging.finishRequestLog(ctx)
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

hook._internal = {
	blockTrial: quality.blockTrial,
	qualityFromLevel: quality.qualityFromLevel,
	clientLevelOf: quality.clientLevelOf,
	responseLevelOf: quality.responseLevelOf,
	actualQualityOf: quality.actualQualityOf,
	requestedQualityOf: quality.requestedQualityOf,
	needsSource: quality.needsSource,
	isFlacUrl: quality.isFlacUrl,
	rememberVipFallback: hookCache.rememberVipFallback,
	recallVipFallback: hookCache.recallVipFallback,
	rememberStateCache: hookCache.rememberStateCache,
	recallStateCache: hookCache.recallStateCache,
	ownerUidFor: hookCache.ownerUidFor,
	webParamOf,
	xeapiApiPath,
	fallbackCaches: hookCache.caches,
}

module.exports = hook