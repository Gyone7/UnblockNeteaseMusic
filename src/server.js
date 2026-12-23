const { swallow } = require('./util/swallow')
const fs = require('fs')
const net = require('net')
const path = require('path')
const { Transform } = require('stream')
const parse = require('url').parse

const sni = require('./sni')
const hook = require('./hook')
const request = require('./request')
const logs = require('./admin/logs')
const config = require('./config')
const metrics = require('./metrics')
const startup = require('./startup')
const certificate = require('./certificate')

// Keep a small, human-readable snapshot of an ordinary API response for the
// admin log detail. This is deliberately bounded: logs are persisted and
// high-frequency traffic must not turn into a multi-megabyte file.
const RESPONSE_PREVIEW_LIMIT = 12 * 1024
const BINARY_RESPONSE_TYPE = /(?:audio|video|image|octet-stream|zip|pdf)/i

const responseCapture = ctx => {
	const headers = ctx.proxyRes && ctx.proxyRes.headers || {}
	const contentType = String(headers['content-type'] || '')
	const binary = BINARY_RESPONSE_TYPE.test(contentType)
	const chunks = []
	let captured = 0
	let total = 0
	let finished = false

	return {
		push(chunk) {
			if (chunk == null) return
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
			total += buffer.length
			if (binary || captured >= RESPONSE_PREVIEW_LIMIT) return
			const part = buffer.slice(0, RESPONSE_PREVIEW_LIMIT - captured)
			if (part.length) {
				chunks.push(part)
				captured += part.length
			}
		},
		finish() {
			if (finished) return
			finished = true
			if (!ctx.log || ctx.log.responsePreview || ctx.netease) return
			const patch = {
				responseBytes: total,
				responseContentType: contentType,
				responseCapturedAt: Date.now(),
			}
			if (!binary && chunks.length) {
				patch.responsePreview = Buffer.concat(chunks).toString('utf8')
				patch.responseTruncated = total > captured
			}
			logs.update(ctx.log.rid, patch)
		},
	}
}

const finishAborted = ctx => {
	if (!ctx.log) return
	const error = ctx.error && (ctx.error.message || ctx.error)
	logs.finish(ctx.log.rid, {
		status: ctx.proxyRes && ctx.proxyRes.statusCode,
		responseAt: Date.now(),
		durationMs: Date.now() - (Number(ctx.log.at) || Date.now()),
		error: error ? String(error) : '客户端连接中断或代理未收到完整响应',
		aborted: true,
	})
}

// 没有可用兜底时，API 请求返回规范 502 JSON，而不是直接断开连接。
// 断连会让客户端把“网络失败”缓存成空账号/空歌单；502 会被当作可重试错误。
const sendApiError = (ctx, status, code, message) => {
	const {res} = ctx
	if (!res || res.writableEnded || res.headersSent) return false
	const body = JSON.stringify({code, msg: message, message})
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store',
		'Content-Length': String(Buffer.byteLength(body)),
		'X-Unblock-Fallback': 'none',
	})
	res.end(body)
	if (ctx.log) logs.finish(ctx.log.rid, {
		status,
		responseAt: Date.now(),
		durationMs: Date.now() - (Number(ctx.log.at) || Date.now()),
		error: message,
		fallback: 'none',
	})
	return true
}

const proxy = {
	core: {
		mitm: (req, res) => {
			if (req.url == '/proxy.pac') {
				const url = parse('http://' + req.headers.host)
				res.writeHead(200, {'Content-Type': 'application/x-ns-proxy-autoconfig'})
				res.end(`
					function FindProxyForURL(url, host) {
						if (${Array.from(hook.target.host).map(host => (`host == '${host}'`)).join(' || ')}) {
							return 'PROXY ${url.hostname}:${url.port || 80}'
						}
						return 'DIRECT'
					}
				`)
			}
			else {
				const ctx = {res, req}
				Promise.resolve()
				.then(() => proxy.protect(ctx))
				.then(() => proxy.authenticate(ctx))
				.then(() => proxy.requireReady(ctx))
				.then(() => proxy.requireSource(ctx))
				.then(() => hook.request.before(ctx))
				.then(() => proxy.filter(ctx))
				.then(() => proxy.log(ctx))
				.then(() => proxy.mitm.request(ctx))
				.then(() => hook.request.after(ctx))
				.then(() => proxy.mitm.response(ctx))
				.catch(error => {
					ctx.error = error
					// 已经改写并缓存到 body 的响应优先发送，避免因为后续日志/头处理
					// 异常把整段响应丢掉（客户端会表现为空响应、歌单灰、音质不可选）。
					if (ctx.proxyRes && ctx.proxyRes.body !== undefined) return proxy.mitm.response(ctx)
					if (hook.request.fallback(ctx)) return proxy.mitm.response(ctx)
					// 没有任何缓存时，API 请求返回 502 JSON；音频/下载仍直接断开，
					// 让播放器按网络错误重试，而不是拿到一段伪装成音频的 JSON。
					const apiPath = ctx.netease && !String(ctx.netease.path || '').includes('url')
					if (apiPath && sendApiError(ctx, 502, 502, 'upstream unavailable')) return
					return proxy.mitm.close(ctx)
				})
			}
		},
		tunnel: (req, socket, head) => {
			const ctx = {req, socket, head}
			Promise.resolve()
			.then(() => proxy.protect(ctx))
			.then(() => proxy.authenticate(ctx))
			.then(() => proxy.requireSource(ctx))
			.then(() => hook.connect.before(ctx))
			.then(() => proxy.filter(ctx))
			.then(() => proxy.log(ctx))
			.then(() => proxy.tunnel.connect(ctx))
			.then(() => proxy.tunnel.dock(ctx))
			.then(() => hook.negotiate.before(ctx))
			.then(() => proxy.tunnel.pipe(ctx))
			.catch(() => proxy.tunnel.close(ctx))
		}
	},
	abort: (socket, from) => {
		// console.log('call abort', from)
		if (socket && !socket.destroyed) {
			socket.end()
			socket.destroy()
		}
	},
	protect: ctx => {
		const {req, res, socket} = ctx
		if (req) req.on('error', () => proxy.abort(req.socket, 'req'))
		if (res) res.on('error', () => proxy.abort(res.socket, 'res'))
		if (socket) socket.on('error', () => proxy.abort(socket, 'socket'))
	},
	log: ctx => {
		// 每个请求打印一行，播放时每分钟数百行；容器里走 json-file，长期会占满
		// 磁盘。管理台日志已经完整记录请求，默认允许用 LX_HTTP_LOG=0 静音。
		if (!config.proxy.httpLog) return
		const {req, socket, decision} = ctx
		const mark = {close: '|', blank: '-', proxy: '>'}[decision] || '>'
		if (socket)
			console.log('TUNNEL', mark, req.url)
		else
			console.log('MITM', mark, parse(req.url).host, req.socket.encrypted ? '(ssl)' : '')
	},
	authenticate: ctx => {
		const {req, res, socket} = ctx
		const credential = Buffer.from((req.headers['proxy-authorization'] || '').split(/\s+/).pop() || '', 'base64').toString()
		if ('proxy-authorization' in req.headers) delete req.headers['proxy-authorization']
		if (server.authentication && credential != server.authentication && (socket || req.url.startsWith('http://'))) {
			if (socket)
				socket.write('HTTP/1.1 407 Proxy Auth Required\r\nProxy-Authenticate: Basic realm="realm"\r\n\r\n')
			else
				res.writeHead(407, {'proxy-authenticate': 'Basic realm="realm"'})
			return Promise.reject(ctx.error = 'authenticate')
		}
	},
	filter: ctx => {
		if (ctx.decision || ctx.req.local) return
		const url = parse((ctx.socket ? 'https://' : '') + ctx.req.url)
		const match = pattern => url.href.search(new RegExp(pattern, 'g')) != -1
		try {
			const allow = server.whitelist.some(match)
			const deny = server.blacklist.some(match)
			// console.log('allow', allow, 'deny', deny)
			if (!allow && deny) {
				return Promise.reject(ctx.error = 'filter')
			}
		}
		catch(error) {
			ctx.error = error
		}
	},
	mitm: {
		request: ctx => new Promise((resolve, reject) => {
			if (ctx.decision === 'close') return reject(ctx.error = ctx.decision)
			// hook 阶段就能决定的回包（例如压掉 Aegis 公钥交换）不再请求上游：
			// 直接合成一个可写 body 的 proxyRes，后续 after/response 流程不变。
			if (ctx.localResponse) {
				const local = ctx.localResponse
				const body = Buffer.isBuffer(local.body)
					? local.body
					: Buffer.from(local.body == null ? '' : String(local.body))
				ctx.proxyRes = {
					statusCode: local.statusCode || 200,
					headers: Object.assign(
						{'content-type': 'application/json; charset=utf-8'},
						local.headers,
						{'content-length': String(body.length)}
					),
					body,
					readable: false,
					on: () => {},
					destroy: () => {},
				}
				return resolve(ctx.proxyRes)
			}
			const {req, res} = ctx
			const url = parse(req.url)
			// 目标主机的明文 80 端口从机房侧极不稳定（实测同一接口 30ms~7s，偶发直接
			// 超时），而 443 稳定在 35ms 左右。客户端仍有部分接口走 http，比如
			// 自定义换肤上传图片前的 /api/nos/token/alloc：上游一超时代理只能回 502，
			// 客户端就表现为「换肤失败 / 网络异常」。
			// 只把上游请求升级成 https，req.url 保持客户端的原始形态，
			// 避免影响后续 filter / 日志 / 缓存对原始 URL 的判断。
			const upstream = url.protocol === 'http:' && hook.target.host.has(url.hostname)
				? parse('https://' + url.host + url.path)
				: url
			const options = request.configure(req.method, upstream, req.headers)
			let settled = false
			let timer = null
			const finish = (fn, value) => {
				if (settled) return
				settled = true
				if (timer) clearTimeout(timer)
				fn(value)
			}
			const abortUpstream = () => {
				if (!settled && ctx.proxyReq) ctx.proxyReq.destroy(Object.assign(new Error('client aborted'), {code: 'ECONNRESET'}))
				else if (ctx.proxyRes) ctx.proxyRes.destroy()
			}
			req.once('aborted', abortUpstream)
			if (res) res.once('close', () => { if (!res.writableFinished) abortUpstream() })
			ctx.proxyReq = request.create(upstream)(options)
			.on('response', proxyRes => {
				ctx.proxyRes = proxyRes
				if (res) res.once('close', () => { if (!res.writableFinished && ctx.proxyRes) ctx.proxyRes.destroy() })
				finish(resolve, proxyRes)
			})
			.on('error', error => finish(reject, ctx.error = error))
			// 会员/账号接口不再用 2.5s 的极短超时：带宽被占满时它几乎必然
			// 触发兜底，反而把“只是慢”的会员请求打成合成响应。给上游 6s，
			// 真正失败时仍有落盘缓存/合成兜底。
			// /batch 里常带歌单详情，单独给 12s，避免整批被会员快速超时误杀。
			const batchRequest = ctx.netease && (ctx.netease.path === '/batch' || ctx.netease.path === '/api/batch')
			const timeoutMs = batchRequest
				? config.proxy.batchTimeoutMs
				: ctx.vipFallback ? config.proxy.vipTimeoutMs : config.proxy.connectTimeoutMs
			timer = setTimeout(() => {
				const error = Object.assign(new Error('upstream timeout after ' + timeoutMs + 'ms'), {code: 'ETIMEDOUT'})
				if (ctx.proxyReq) ctx.proxyReq.destroy(error)
				finish(reject, ctx.error = error)
			}, timeoutMs)
			if (typeof timer.unref === 'function') timer.unref()
			req.readable ? req.pipe(ctx.proxyReq) : ctx.proxyReq.end(req.body)
		}),
		response: ctx => {
			const {res, proxyRes} = ctx
			if (!proxyRes) {
				res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
				res.end('upstream response missing')
				return
			}
			proxyRes.on('error', () => proxy.abort(proxyRes.socket, 'proxyRes'))
			// body 阶段也按空闲超时释放 socket；持续传输的正常音频/大文件不会误伤。
			// 歌单详情这类 JSON 在带宽占满时可能长时间低速传输，用 30s 的
			// bodyTimeoutMs，避免 10s 把 JSON 截断导致客户端把歌单画灰。
			if (proxyRes.socket && typeof proxyRes.setTimeout === 'function') proxyRes.setTimeout(config.proxy.bodyTimeoutMs, () => proxyRes.destroy(Object.assign(new Error('upstream body timeout'), {code: 'ETIMEDOUT'})))
			if (proxyRes.readable && proxyRes.body === undefined) {
				res.writeHead(proxyRes.statusCode, proxyRes.headers)
				const capture = responseCapture(ctx)
				const tap = new Transform({
					transform(chunk, encoding, callback) {
						capture.push(chunk)
						callback(null, chunk)
					},
					flush(callback) {
						capture.finish()
						callback()
					},
				})
				proxyRes.pipe(tap).pipe(res)
			}
			else {
				const capture = responseCapture(ctx)
				capture.push(proxyRes.body)
				capture.finish()
				// 改写后的 JSON 长度通常和上游 Content-Length 不一致（去掉了
				// 16 位 id 的引号）。必须重算长度，否则客户端按旧长度读取会
				// 提前断开，表现为歌单灰、音质菜单不可用。
				const body = Buffer.isBuffer(proxyRes.body)
					? proxyRes.body
					: Buffer.from(proxyRes.body == null ? '' : String(proxyRes.body))
				const headers = Object.assign({}, proxyRes.headers)
				for (const key of Object.keys(headers)) {
					if (/^(content-length|transfer-encoding|content-encoding)$/i.test(key)) delete headers[key]
				}
				headers['content-length'] = String(body.length)
				res.writeHead(proxyRes.statusCode, headers)
				res.end(body)
			}
		},
		close: ctx => {
			finishAborted(ctx)
			proxy.abort(ctx.res.socket, 'mitm')
		}
	},
	tunnel: {
		connect: ctx => new Promise((resolve, reject) => {
			if (ctx.decision === 'close') return reject(ctx.error = ctx.decision)
			const {req} = ctx
			const url = parse('https://' + req.url)
			let settled = false
			let timer = null
			let proxySocket = null
			const finish = (fn, value) => {
				if (settled) return
				settled = true
				if (timer) clearTimeout(timer)
				fn(value)
			}
			if (global.proxy && !req.local) {
				const options = request.configure(req.method, url, req.headers)
				proxySocket = request.create(url, global.proxy)(options)
				.on('connect', (_, socket) => finish(resolve, ctx.proxySocket = socket))
				.on('error', error => finish(reject, ctx.error = error))
				.end()
			}
			else {
				proxySocket = net.connect(url.port || 443, request.translate(url.hostname))
				.on('connect', () => finish(resolve, ctx.proxySocket = proxySocket))
				.on('error', error => finish(reject, ctx.error = error))
			}
			timer = setTimeout(() => {
				const error = Object.assign(new Error('tunnel connect timeout'), {code: 'ETIMEDOUT'})
				if (proxySocket) proxySocket.destroy(error)
				finish(reject, ctx.error = error)
			}, config.proxy.connectTimeoutMs)
			if (typeof timer.unref === 'function') timer.unref()
		}),
		dock: ctx => new Promise((resolve, reject) => {
			const {req, head, socket} = ctx
			// 必须先回 200：规范客户端会等待它再发送 TLS ClientHello。
			// 旧实现反向等待 data，会造成 CONNECT 永久握手死锁。
			socket.write(`HTTP/${req.httpVersion} 200 Connection established\r\n\r\n`)
			let timer = null
			const cleanup = () => {
				if (timer) clearTimeout(timer)
				socket.removeListener('data', onData)
				socket.removeListener('close', onClose)
				socket.removeListener('error', onError)
			}
			const done = data => {
				cleanup()
				ctx.head = data
				resolve(data)
			}
			const onClose = () => { cleanup(); reject(Object.assign(new Error('tunnel closed before handshake'), {code: 'ECONNRESET'})) }
			const onError = error => { cleanup(); reject(error) }
			const onData = data => done(Buffer.concat([head || Buffer.alloc(0), data]))
			socket.once('data', onData)
			socket.once('close', onClose)
			socket.once('error', onError)
			timer = setTimeout(() => done(head || Buffer.alloc(0)), config.proxy.handshakeTimeoutMs)
			if (typeof timer.unref === 'function') timer.unref()
		}).then(data => {
			try { ctx.socket.sni = sni(data) } catch (error) { swallow('server.js#1', error) }
		}),
		pipe: ctx => {
			if (ctx.decision === 'blank') return Promise.reject(ctx.error = ctx.decision)
			const {head, socket, proxySocket} = ctx
			proxySocket.on('error', () => proxy.abort(ctx.proxySocket, 'proxySocket'))
			socket.once('close', () => proxy.abort(ctx.proxySocket, 'client-close'))
			proxySocket.once('close', () => proxy.abort(socket, 'proxy-close'))
			proxySocket.write(head)
			socket.pipe(proxySocket)
			proxySocket.pipe(socket)
		},
		close: ctx => {
			proxy.abort(ctx.proxySocket, 'proxySocket')
			proxy.abort(ctx.socket, 'tunnel')
		}
	}
}

// 证书位置由 certificate 模块统一解析（certs/ 优先，兼容旧部署的根目录副本），
// server.js 不再关心“证书放在哪、由谁生成”。
const tls = certificate.load()
const options = { key: tls.key, cert: tls.cert }

// Wrap the MITM handler so every proxied HTTP request is counted once for
// /metrics; the handler itself is untouched and keeps its own error handling.
const onRequest = (req, res) => {
	metrics.recordRequest(req)
	return proxy.core.mitm(req, res)
}

const server = {
	http: require('http').createServer().on('request', onRequest).on('connect', proxy.core.tunnel),
	https: require('https').createServer(options).on('request', onRequest).on('connect', proxy.core.tunnel),
	tls: { keyPath: tls.keyPath, certPath: tls.certPath },
}
// app.js 在首个 LX 音源完成 inited 后把它置为 true；在此之前播放取链直接 503。
server.startup = { ready: !config.runtime.guard, since: Date.now() }

// 已取消“启用单个音源”的概念：目录里有任意 .js 音源就允许客户端流量通过，
// 具体用哪一个由路由层决定（所有音源一起参与）。
const hasActiveSource = () => {
	const dir = config.sources.dir
	try {
		return fs.readdirSync(dir).some(name => name.toLowerCase().endsWith('.js'))
	}
	catch (error) {
		return false
	}
}

const isNeteaseHost = req => {
	const headerHost = String(req.headers.host || '').split(':')[0]
	if (headerHost && hook.target.host.has(headerHost)) return true
	try {
		return hook.target.host.has(parse(req.url).hostname)
	}
	catch (error) {
		return false
	}
}

// 启动保护：音源还没完成 inited 时，播放取链直接失败，避免客户端拿到
// 网易的 30 秒试听并写进本地缓存。普通接口不受影响。
//
// 但容器刚重启时音源初始化通常只要一两秒，直接回 503 会被客户端当成「不可播」
// 并把歌单标灰。所以先短暂等待初始化完成，只有超过等待上限仍没就绪才回 503。
const STARTUP_GUARD_WAIT_MS = () => {
	const value = Number(process.env.LX_STARTUP_GUARD_WAIT_MS)
	return Number.isFinite(value) && value >= 0 ? value : 8000
}
const STARTUP_GUARD_POLL_MS = 100
const waitForStartup = () => {
	const deadline = Date.now() + STARTUP_GUARD_WAIT_MS()
	return new Promise(resolve => {
		const tick = () => {
			if (server.startup.ready) return resolve(true)
			if (Date.now() >= deadline) return resolve(false)
			const timer = setTimeout(tick, STARTUP_GUARD_POLL_MS)
			if (timer && typeof timer.unref === 'function') timer.unref()
		}
		tick()
	})
}
proxy.requireReady = ctx => {
	const {req, res, socket} = ctx
	if (!req || req.url === '/proxy.pac') return
	if (!isNeteaseHost(req)) return
	let pathname = req.url
	try { pathname = parse(req.url).pathname || req.url } catch (error) { swallow('server.js#2', error) }
	if (!startup.shouldGuard(server.startup.ready, pathname)) return

	return waitForStartup().then(ready => {
		if (ready) {
			// 等到音源就绪，交给正常流程改写；打一行日志便于排查冷启动。
			console.log('startup guard released', pathname)
			return
		}

		logs.add({
			kind: 'blocked',
			outcome: 'blocked',
			status: 503,
			path: pathname,
			host: String(req.headers.host || '').split(':')[0],
			source: null,
			ok: false,
			error: '音源初始化中，已返回 503',
			ms: 0,
			attempts: 0,
			triedSources: [],
		})

		const message = '音源正在初始化，请稍后重试。'
		if (socket) {
			socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n' + message)
			socket.end()
		}
		else if (res) {
			res.writeHead(503, {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'no-store',
				'Connection': 'close',
			})
			res.end(JSON.stringify({code: 503, message}))
		}
		return Promise.reject(ctx.error = 'startup-guard')
	})
}

// With no imported/activated LX source, the proxy has nothing useful to do.
// Refuse client traffic instead of silently letting Netease's original response
// through. The admin page lives on another port and stays reachable.
proxy.requireSource = ctx => {
	const { req, res, socket } = ctx
	if (!req || req.url === '/proxy.pac') return
	if (!isNeteaseHost(req)) return
	if (hasActiveSource()) return

	// Keep the admin log meaningful even when the client is rejected before hook.
	let pathname = req.url
	try { pathname = parse(req.url).pathname || req.url } catch (error) { swallow('server.js#3', error) }
	logs.add({
		kind: 'blocked',
		outcome: 'blocked',
		status: 403,
		path: pathname,
		host: String(req.headers.host || '').split(':')[0],
		source: null,
		ok: false,
		error: '没有可用音源，已返回 403',
		ms: 0,
		attempts: 0,
		triedSources: [],
	})

	const message = '没有可用音源，已拒绝客户端请求。请在管理台导入音源脚本后再连接。'
	if (socket) {
		socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n' + message)
		socket.end()
	}
	else if (res) {
		res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Connection': 'close' })
		res.end(message)
	}
	return Promise.reject(ctx.error = 'no-active-source')
}

server.whitelist = []
server.blacklist = ['://127\\.\\d+\\.\\d+\\.\\d+', '://localhost']
server.authentication = null
// 供启动保护回归测试直接驱动代理中间件；不参与对外接口。
server._internal = {proxy}

module.exports = server