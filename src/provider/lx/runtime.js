const { swallow } = require('../../util/swallow')
const vm = require('vm')
const fs = require('fs')
const coreRequest = require('../../request')
const config = require('../../config')
const { readScriptInfo } = require('./script-info')

const EVENT_NAMES = Object.freeze({
	inited: 'inited',
	request: 'request',
	updateAlert: 'updateAlert',
})

// Load a LX Music custom-source (.js) script and emulate the `globalThis.lx`
// host object so the script can resolve a playable url for a given song id.
const createRuntime = (filePath, options = {}) => {
	const env = options.env || 'desktop'
	const version = options.version || '2.7.0'
	const logger = options.logger || console
	// LX sources use the browser's console API (group/groupEnd, table, ...).
	// Our optional logger may only implement log/info/warn/error/debug; expose
	// no-op fallbacks so a missing debug method cannot break a source request.
	const consoleShim = {}
	const forwardConsole = name => (...args) => {
		if (logger && typeof logger[name] === 'function') {
			try { return logger[name](...args) }
			catch (error) { swallow('provider/lx/runtime.js#1', error) }
		}
	}
	['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table', 'time', 'timeEnd', 'group', 'groupEnd', 'groupCollapsed', 'assert', 'count', 'countReset', 'clear'].forEach(name => {
		consoleShim[name] = forwardConsole(name)
	})
	const scriptInfo = options.scriptInfo || readScriptInfo(filePath)

	let requestHandler = null
	let initedPayload = null
	const updateAlerts = []
	let loadError = null
	const sources = {}
	let settled = false
	let readyResolve = null
	let readyReject = null
	const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject })
	const initTimeout = options.initTimeout || config.runtime.initTimeoutMs
	const timer = setTimeout(() => {
		if (settled) return
		settled = true
		readyReject(loadError || new Error('音源初始化超时：未收到 inited 事件'))
	}, initTimeout)
	const settle = () => {
		if (settled) return
		if (requestHandler && initedPayload) {
			settled = true
			clearTimeout(timer)
			readyResolve()
		}
	}

	const lx = {
		version,
		env,
		get currentScriptInfo() {
			return scriptInfo
		},
		EVENT_NAMES,
		on(event, handler) {
			if (event === EVENT_NAMES.request) {
				requestHandler = handler
				settle()
			}
		},
		send(event, data) {
			if (event === EVENT_NAMES.inited) {
				if (data && data.status === false) {
					loadError = loadError || new Error('音源初始化返回失败状态')
					if (!settled) {
						settled = true
						clearTimeout(timer)
						readyReject(loadError)
					}
					return
				}
				initedPayload = data
				const declared = (data && data.sources) || {}
				Object.keys(declared).forEach(key => { sources[key] = declared[key] })
				settle()
			}
			if (event === EVENT_NAMES.updateAlert) updateAlerts.push(data)
		},
		request(url, reqOptions, callback) {
			// Sources often put raw Chinese into the query string; Node's http client
			// rejects that path unless it is percent-encoded first.
			try { url = new URL(String(url)).href } catch (error) { url = String(url) }
			const opt = reqOptions || {}
			const method = opt.method || 'GET'
			const headers = {}
			const rawHeaders = opt.headers || {}
			Object.keys(rawHeaders).forEach(key => {
				const value = rawHeaders[key]
				if (value != null) headers[key] = String(value)
			})
			const timeout = opt.timeout || 15000
			const hasHeader = name => Object.keys(headers).some(key => key.toLowerCase() === name)
			let body = opt.body
			if (body == null && opt.formData && typeof opt.formData === 'object') {
				const boundary = '----LXFormBoundary' + require('crypto').randomBytes(8).toString('hex')
				const chunks = []
				const append = (key, value) => {
					if (Array.isArray(value)) { value.forEach(item => append(key, item)); return }
					chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${String(key).replace(/"/g, '%22')}"\r\n\r\n`))
					chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value == null ? '' : value)))
					chunks.push(Buffer.from('\r\n'))
				}
				Object.keys(opt.formData).forEach(key => append(key, opt.formData[key]))
				chunks.push(Buffer.from(`--${boundary}--\r\n`))
				body = Buffer.concat(chunks)
				if (!hasHeader('content-type')) headers['content-type'] = `multipart/form-data; boundary=${boundary}`
			}
			if (body == null && opt.form && typeof opt.form === 'object') {
				body = Object.keys(opt.form)
					.map(key => encodeURIComponent(key) + '=' + encodeURIComponent(opt.form[key]))
					.join('&')
				if (!hasHeader('content-type')) headers['content-type'] = 'application/x-www-form-urlencoded'
			}
			// Some LX sources pass a plain object as `body` and rely on the
			// host to serialize it as JSON. Node's http.request only accepts a
			// string/Buffer/stream, so do that here instead of crashing with
			// "chunk must be a string or Buffer".
			if (body != null && typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
				body = JSON.stringify(body)
				if (!hasHeader('content-type')) headers['content-type'] = 'application/json'
			}
			let finished = false
			let canceled = false
			const timer = setTimeout(() => {
				if (finished || canceled) return
				finished = true
				callback && callback(new Error('request timeout'))
			}, timeout)
			const deliver = result => {
				if (finished || canceled) return
				finished = true
				clearTimeout(timer)
				// LX Music passes a parsed JSON object as `resp.body`; several
				// sources read `resp.body.url` directly. Keep the raw text in
				// bodyText for sources that still want a string.
				if (result && typeof result.body === 'string') {
					result.bodyText = result.body
					const type = String((result.headers || {})['content-type'] || '').toLowerCase()
					if (result.body && /[/+]json(?:[;,]|$)/.test(type)) {
						try {
							const parsed = JSON.parse(result.body)
							if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
								// Hybrid value: behaves like the original string for
								// `.split()`, `JSON.parse(body)`, etc., but also exposes
								// parsed fields (`body.url`, `body.code`) used by LX
								// sources that expect an object. String objects have
								// read-only `length`/index properties, so copy keys
								// defensively instead of Object.assign throwing.
								const wrapped = new String(result.body)
								Object.keys(parsed).forEach(key => {
									try { wrapped[key] = parsed[key] }
									catch (error) { swallow('provider/lx/runtime.js#2', error) }
								})
								result.body = wrapped
							}
						} catch (e) { swallow('provider/lx/runtime.js#3', e) }
					}
				}
				if (config.switch.debugRequests) {
					const headers = result.headers || {}
					console.log('[lx.request]', method, String(url).slice(0, 120), '->', result.statusCode, String(headers['content-type'] || ''), 'len=' + String(result.bodyText != null ? result.bodyText : result.body || '').length)
				}
				callback && callback(null, result, result.body)
			}
			coreRequest(method, url, headers, body)
				.then(response => response.body().then(text => ({
					statusCode: response.statusCode,
					status: response.statusCode,
					headers: response.headers,
					body: text,
				})))
				.then(result => {
					if (finished || canceled) return
					// HEAD is rejected by some CDNs (403/405/418) even though GET works.
					// Retry as a ranged GET so the source's url check can succeed.
					if (method === 'HEAD' && result.statusCode >= 300) {
						if (config.switch.debugRequests) console.log('[lx.request] HEAD fallback -> GET', result.statusCode)
						return coreRequest('GET', url, { range: 'bytes=0-1023' })
							.then(response => response.body().then(text => ({
								statusCode: response.statusCode,
								status: response.statusCode,
								headers: response.headers,
								body: text,
							})))
							.then(retry => {
								// GET with Range answers 206; sources that expect a plain 200
								// would otherwise treat a perfectly good URL as broken.
								if (retry.statusCode === 206) {
									retry.statusCode = 200
									retry.status = 200
								}
								if (config.switch.debugRequests) console.log('[lx.request] HEAD fallback result', retry.statusCode, String((retry.headers || {})['content-type'] || ''))
								return deliver(retry)
							})
					}
					deliver(result)
				})
				.catch(error => {
					if (finished || canceled) return
					finished = true
					clearTimeout(timer)
					if (config.switch.debugRequests) console.log('[lx.request]', method, String(url).slice(0, 120), 'ERR', error && error.message)
					callback && callback(error)
				})
			return () => {
				canceled = true
				clearTimeout(timer)
			}
		},
		utils: {
			buffer: {
				from: (value, encoding) => Buffer.from(value, encoding),
				bufToString: (buffer, format) => Buffer.from(buffer).toString(format),
			},
			crypto: {
				md5: value => require('crypto').createHash('md5').update(String(value)).digest('hex'),
				sha1: value => require('crypto').createHash('sha1').update(String(value)).digest('hex'),
				sha256: value => require('crypto').createHash('sha256').update(String(value)).digest('hex'),
				randomBytes: size => require('crypto').randomBytes(size).toString('hex'),
				aesEncrypt: (buffer, mode, key, iv) => {
					const algorithm = 'aes-' + String(mode || '128-cbc')
					const cipher = require('crypto').createCipheriv(algorithm, Buffer.from(key), iv ? Buffer.from(iv) : null)
					return Buffer.concat([cipher.update(Buffer.from(buffer)), cipher.final()])
				},
				aesDecrypt: (buffer, mode, key, iv) => {
					const algorithm = 'aes-' + String(mode || '128-cbc')
					const decipher = require('crypto').createDecipheriv(algorithm, Buffer.from(key), iv ? Buffer.from(iv) : null)
					return Buffer.concat([decipher.update(Buffer.from(buffer)), decipher.final()])
				},
				rsaEncrypt: (buffer, key) => require('crypto').publicEncrypt(String(key), Buffer.from(buffer)),
			},
			zlib: {
				inflate: buffer => new Promise((resolve, reject) => {
					require('zlib').inflate(Buffer.from(buffer), (error, data) => error ? reject(error) : resolve(data))
				}),
				deflate: buffer => new Promise((resolve, reject) => {
					require('zlib').deflate(Buffer.from(buffer), (error, data) => error ? reject(error) : resolve(data))
				}),
			},
		},
	}

	const sandbox = {
		console: consoleShim,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		URL,
		URLSearchParams,
		TextEncoder,
		TextDecoder,
		Buffer,
		fetch: typeof fetch === 'function' ? fetch : undefined,
		Headers: typeof Headers === 'function' ? Headers : undefined,
		Response: typeof Response === 'function' ? Response : undefined,
		AbortController: typeof AbortController === 'function' ? AbortController : undefined,
		require: name => {
			const key = String(name).replace(/^node:/, '')
			const allowed = {
				crypto: require('crypto'),
				zlib: require('zlib'),
				http: require('http'),
				https: require('https'),
				url: require('url'),
				querystring: require('querystring'),
				buffer: { Buffer },
			}
			if (allowed[key]) return allowed[key]
			throw new Error('module not allowed: ' + name)
		},
		lx,
	}
	const context = vm.createContext(sandbox)
	// 官方/第三方 LX 音源里有不少直接写 `window.lx` 或 `window['lx']`。
	// Node 沙箱默认没有 window，这类脚本能通过导入校验，却会在加载时抛
	// “window is not defined”，体检和检查更新都会失败。这里把 window/self
	// 指向沙箱全局，和浏览器里的行为保持一致。
	vm.runInContext('globalThis.window = globalThis; globalThis.self = globalThis;', context)

	try {
		const code = fs.readFileSync(filePath, 'utf8')
		vm.runInContext(code, context, { filename: filePath, timeout: 30000 })
	} catch (error) {
		loadError = error
	}
	if (loadError && !settled) {
		settled = true
		clearTimeout(timer)
		readyReject(loadError)
	}

	const getMusicUrl = (source, musicInfo, quality) =>
		ready.then(() => {
			if (!requestHandler) throw new Error('音源未注册请求处理器')
			return requestHandler({ source, action: 'musicUrl', info: { type: quality, musicInfo } })
		})

	return {
		lx,
		sources,
		ready,
		loaded: !loadError,
		error: loadError,
		updateAlerts,
		getMusicUrl,
	}
}

module.exports = { createRuntime, EVENT_NAMES }
