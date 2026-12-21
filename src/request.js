const zlib = require('zlib')
const http = require('http')
const https = require('https')
const net = require('net')
const os = require('os')
const dns = require('dns')
const parse = require('url').parse

const translate = host => (global.hosts || {})[host] || host

// 部分部署环境（无全局 IPv6 的内网 / 虚拟机）只有 link-local 或 ::1，DNS 却
// 同时返回 AAAA；默认连接先试不可达的 v6 会白白吃掉连接预算（表现为建连超时
// 后才回退 v4，极端情况下预算耗尽上游 502）。本机没有非内网全局 v6 地址时，
// 解析结果直接剔除 AAAA 只走 IPv4；双栈主机不受影响，仍按系统解析顺序。
let globalV6Cache = null
const hasGlobalIPv6 = () => {
	if (globalV6Cache != null) return globalV6Cache
	let result = false
	try {
		for (const infos of Object.values(os.networkInterfaces())) {
			for (const info of infos || []) {
				if (info.family === 'IPv6' && !info.internal && !/^fe80:/i.test(info.address)) { result = true; break }
			}
			if (result) break
		}
	}
	catch (error) { result = false }
	globalV6Cache = result
	return result
}

const dualStackLookup = (hostname, options, callback) => {
	if (typeof options === 'function') { callback = options; options = {} }
	dns.lookup(hostname, { all: true }, (error, addresses) => {
		if (error) return callback(error)
		let list = addresses || []
		if (!hasGlobalIPv6()) list = list.filter(item => item.family === 4)
		if (!list.length) return callback(Object.assign(new Error('no usable address for ' + hostname), { code: 'ENETUNREACH' }))
		if (options.all) return callback(null, list.map(item => ({ address: item.address, family: item.family })))
		callback(null, list[0].address, list[0].family)
	})
}

const create = (url, proxy) => (((typeof(proxy) === 'undefined' ? global.proxy : proxy) || url).protocol === 'https:' ? https : http).request

const HOP_BY_HOP = new Set([
	'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
	'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
])
const SENSITIVE = /^(?:authorization|cookie|proxy-authorization)$/i
const cleanHeaders = headers => {
	const result = Object.assign({}, headers || {})
	const connection = String(result.connection || '').toLowerCase().split(',')
	for (const key of Object.keys(result)) {
		if (HOP_BY_HOP.has(key.toLowerCase()) || key.toLowerCase() === 'content-length' || connection.includes(key.toLowerCase())) delete result[key]
	}
	return result
}

const configure = (method, url, headers, proxy) => {
	headers = cleanHeaders(headers)
	proxy = typeof(proxy) === 'undefined' ? global.proxy : proxy
	const options = {_headers: headers}
	if (proxy && url.protocol === 'https:') {
		options.method = 'CONNECT'
		options.headers = Object.keys(headers).reduce((result, key) => Object.assign(result, ['host', 'user-agent'].includes(key) && {[key]: headers[key]}), {})
	}
	else {
		options.method = method
		options.headers = headers
	}

	options.lookup = dualStackLookup

	if (proxy) {
		options.hostname = translate(proxy.hostname)
		options.port = proxy.port || ((proxy.protocol === 'https:') ? 443 : 80)
		options.path = (url.protocol === 'https:') ? (translate(url.hostname) + ':' + (url.port || 443)) : ('http://' + translate(url.hostname) + url.path)
	}
	else {
		options.hostname = translate(url.hostname)
		options.port = url.port || ((url.protocol === 'https:') ? 443 : 80)
		options.path = url.path
	}
	return options
}

// 端到端超时覆盖 DNS、TCP 与 CONNECT 隧道，响应头到达后解除；body 由调用方控制。
// 0 是文档约定的禁用值。拒绝超过 Node 定时器上限的非法值，避免溢出变成 1ms。
const rawValue = process.env.LX_REQUEST_TIMEOUT_MS
const rawTimeout = rawValue == null || String(rawValue).trim() === '' ? NaN : Number(rawValue)
const REQUEST_TIMEOUT_MS = rawTimeout === 0 ? 0
	: Number.isFinite(rawTimeout) && rawTimeout > 0 && rawTimeout <= 2147483647 ? rawTimeout : 15000
const MAX_REDIRECTS = 5

const timeoutError = () => Object.assign(new Error('request timeout after ' + REQUEST_TIMEOUT_MS + 'ms'), {code: 'ETIMEDOUT'})

const request = (method, url, headers, body, proxy, redirects = 0, expiresAt = 0) => {
	let parsed
	try { parsed = typeof(url) === 'string' ? parse(url) : url }
	catch (error) { return Promise.reject(error) }
	if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname)
		return Promise.reject(Object.assign(new Error('Unsupported request URL'), {code: 'ERR_INVALID_URL'}))
	url = parsed
	headers = cleanHeaders(Object.assign({
		'host': url.hostname,
		'accept': 'application/json, text/plain, */*',
		'accept-encoding': 'gzip, deflate',
		'accept-language': 'zh-CN,zh;q=0.9',
		'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/66.0.3359.181 Safari/537.36'
	}, headers))
	method = String(method || 'GET').toUpperCase()
	const options = configure(method, url, headers, proxy)
	const deadline = REQUEST_TIMEOUT_MS > 0 ? (expiresAt || Date.now() + REQUEST_TIMEOUT_MS) : 0

	let cancel = null
	const pending = new Promise((resolve, reject) => {
		let settled = false
		let active = null
		let timer = null
		const clear = () => {
			if (timer) { clearTimeout(timer); timer = null }
		}
		const finish = (fn, value) => {
			if (settled) return
			settled = true
			clear()
			fn(value)
		}
		const arm = () => {
			if (!deadline) return
			timer = setTimeout(() => {
				const error = timeoutError()
				if (active && typeof active.destroy === 'function') active.destroy(error)
				finish(reject, error)
			}, Math.max(1, deadline - Date.now()))
			if (typeof timer.unref === 'function') timer.unref()
		}
		cancel = error => {
			if (active && typeof active.destroy === 'function') active.destroy(error)
			finish(reject, error || new Error('request cancelled'))
		}
		try { active = create(url, proxy)(options) }
		catch (error) { finish(reject, error); return }
		arm()
		active
		.on('response', response => finish(resolve, response))
		.on('connect', (_, socket) => {
			// CONNECT 后继续使用同一截止时间，不额外赠送一份完整超时预算。
			const remaining = deadline ? deadline - Date.now() : 0
			if (deadline && remaining <= 0) {
				socket.destroy(timeoutError())
				finish(reject, timeoutError())
				return
			}
			let inner
			try {
				inner = https.request({
					method,
					path: url.path,
					headers: options._headers,
					socket,
					servername: net.isIP(url.hostname) ? undefined : url.hostname,
					agent: false,
				})
			}
			catch (error) {
				socket.destroy()
				finish(reject, error)
				return
			}
			active = inner
			inner
			.on('response', response => finish(resolve, response))
			.on('error', error => finish(reject, error))
			.end(body)
			clear()
			arm()
		})
		.on('error', error => finish(reject, error))
		.end(options.method.toUpperCase() === 'CONNECT' ? undefined : body)
	})
	pending.cancel = error => cancel(error)

	let redirected = null
	const result = pending.then(response => {
		if (!new Set([201, 301, 302, 303, 307, 308]).has(response.statusCode) || !response.headers.location)
			return Object.assign(response, {
				url,
				body: (raw, maxBytes) => read(response, raw, maxBytes),
				json: (maxBytes) => read(response, false, maxBytes).then(body => JSON.parse(body)),
				jsonp: (maxBytes) => read(response, false, maxBytes).then(body => JSON.parse(body.slice(body.indexOf('(') + 1, -')'.length))),
			})
		if (redirects >= MAX_REDIRECTS) {
			response.destroy()
			throw Object.assign(new Error('Too many redirects'), {code: 'ERR_TOO_MANY_REDIRECTS'})
		}
		// 重定向响应不再需要，必须显式释放，不能等 GC 回收悬挂 socket。
		response.destroy()
		let target
		try { target = parse(new URL(response.headers.location, url.href).href) }
		catch (error) { throw Object.assign(new Error('Invalid redirect URL'), {code: 'ERR_INVALID_URL'}) }
		if (!['http:', 'https:'].includes(target.protocol)) {
			throw Object.assign(new Error('Unsupported redirect protocol'), {code: 'ERR_INVALID_URL'})
		}
		const nextHeaders = Object.assign({}, headers)
		delete nextHeaders.host
		if (target.protocol !== url.protocol || target.host !== url.host) {
			for (const key of Object.keys(nextHeaders)) if (SENSITIVE.test(key)) delete nextHeaders[key]
		}
		let nextMethod = method
		let nextBody = body
		if (response.statusCode === 303 && method !== 'HEAD') {
			nextMethod = 'GET'
			nextBody = undefined
			for (const key of Object.keys(nextHeaders)) {
				if (/^(?:content-length|content-type|transfer-encoding)$/i.test(key)) delete nextHeaders[key]
			}
		}
		redirected = request(nextMethod, target, nextHeaders, nextBody, proxy, redirects + 1, deadline)
		return redirected
	})
	result.cancel = error => {
		if (redirected) redirected.cancel(error)
		else pending.cancel(error)
	}
	return result
}

// maxBytes 是解码前压缩字节上限；调用方可不传以保持大文件/脚本下载兼容。
const read = (connect, raw, maxBytes) =>
	new Promise((resolve, reject) => {
		const chunks = []
		let size = 0
		let settled = false
		const finish = (fn, value) => {
			if (settled) return
			settled = true
			fn(value)
		}
		const overflow = () => {
			const error = Object.assign(new Error('Response body exceeds limit'), {code: 'ERR_ENTITY_TOO_LARGE', status: 413})
			finish(reject, error)
			if (typeof connect.destroy === 'function') connect.destroy()
			else if (typeof connect.resume === 'function') connect.resume()
		}
		connect
		.on('data', chunk => {
			if (settled) return
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
			size += buffer.length
			if (Number.isFinite(maxBytes) && maxBytes >= 0 && size > maxBytes) { overflow(); return }
			chunks.push(buffer)
		})
		.on('end', () => finish(resolve, Buffer.concat(chunks)))
		.on('aborted', () => finish(reject, Object.assign(new Error('Response aborted'), {code: 'ECONNRESET'})))
		.on('error', error => finish(reject, error))
	})
	.then(buffer => {
		const encoding = String(connect.headers['content-encoding'] || '').toLowerCase()
		const limits = Number.isFinite(maxBytes) && maxBytes >= 0 ? {maxOutputLength: maxBytes} : {}
		if (buffer.length && (encoding === 'gzip' || encoding === 'deflate')) buffer = zlib.unzipSync(buffer, limits)
		else if (buffer.length && encoding === 'br') buffer = zlib.brotliDecompressSync(buffer, limits)
		return raw ? buffer : buffer.toString()
	})

request.read = read
request.create = create
request.translate = translate
request.configure = configure
request.lookup = dualStackLookup
request.hasGlobalIPv6 = hasGlobalIPv6
request.__resetNetworkCache = () => { globalV6Cache = null }

module.exports = request
