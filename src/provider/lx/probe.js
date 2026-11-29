// 直链探测：先 HEAD，被拒再回落到 Range GET；只关心状态码/类型/大小。
const request = require('../../request')
const config = require('../../config')

// 酷我 .mflac、酷狗 .kgm、QQ .mgg 等是各家客户端的加密容器，服务端拿到的是密文，
// 网易云客户端解不了，必须在上游就判掉，否则会被误当成“成功”的无损/母带。
const ENCRYPTED_MEDIA = /\.(mflac|mflac0|mgg|mgg0|mgg1|kgm|kgm0|kwm)(?:$|[?#])/i
const isEncryptedMediaUrl = url => {
	try { return ENCRYPTED_MEDIA.test(new URL(String(url)).pathname) }
	catch (error) { return ENCRYPTED_MEDIA.test(String(url || '')) }
}

const isMediaType = type => {
	const value = String(type || '').toLowerCase()
	if (!value) return true // some CDNs omit the header; don't reject blindly
	if (/^(audio|video)\//.test(value)) return true
	if (/octet-stream/.test(value)) return true
	return false
}

const timeoutFor = (configured, deadline) => {
	const value = Math.max(1, Number(configured) || 1)
	if (!Number.isFinite(deadline)) return value
	return Math.max(0, Math.min(value, Number(deadline) - Date.now()))
}

const probeOnce = (method, url, headers, timeoutMs, deadline) => new Promise(resolve => {
	let settled = false
	let timer = null
	const finish = value => {
		if (settled) return
		settled = true
		clearTimeout(timer)
		resolve(value)
	}
	const remaining = timeoutFor(timeoutMs, deadline)
	if (!remaining) return finish({ ok: false, status: 0, size: 0, type: '', error: '探测超时', method })
	timer = setTimeout(() => finish({ ok: false, status: 0, size: 0, type: '', error: '探测超时', method }), remaining)
	request(method, url, headers || {})
		.then(response => {
			const status = response.statusCode
			const responseHeaders = response.headers || {}
			const type = String(responseHeaders['content-type'] || '')
			let size = 0
			const range = String(responseHeaders['content-range'] || '')
			const match = range.match(/\/(\d+)$/)
			if (match) size = parseInt(match[1], 10) || 0
			if (!size) size = parseInt(responseHeaders['content-length'], 10) || 0
			const ok = status >= 200 && status < 400 && isMediaType(type)
			if (typeof response.resume === 'function') response.resume()
			finish({ ok, status, size, type, method })
		})
		.catch(error => finish({ ok: false, status: 0, size: 0, type: '', error: (error && error.message) || '请求失败', method }))
})

// HEAD is enough for most CDNs; fall back to a ranged GET when HEAD is rejected.
const probe = async (url, options) => {
	const deadline = typeof options === 'number' ? options : options && options.deadline
	if (isEncryptedMediaUrl(url)) {
		return { ok: false, status: 0, size: 0, type: '', method: 'SKIP', error: '上游返回的是加密容器（mflac/mgg/kgm），客户端无法解码' }
	}
	const head = await probeOnce('HEAD', url, {}, config.probe.headTimeoutMs, deadline)
	if (head.ok || !timeoutFor(config.probe.getTimeoutMs, deadline)) return head
	const get = await probeOnce('GET', url, { range: 'bytes=0-1023' }, config.probe.getTimeoutMs, deadline)
	return get
}

const probeLog = result => ({
	status: result && result.status || 0,
	size: result && result.size || 0,
	type: result && result.type || '',
	method: result && result.method || '',
	error: result && result.error || null,
})

// Parse the FLAC STREAMINFO block from the first bytes. This is intentionally
// small: it lets Hi-Res routing reject a 16-bit/44.1kHz FLAC before returning it
// to the client as a hires match.
const parseFlacHeader = buffer => {
	if (!buffer || buffer.length < 42 || buffer.slice(0, 4).toString() !== 'fLaC') return null
	const sampleRate = (buffer[18] << 12) | (buffer[19] << 4) | ((buffer[20] & 0xF0) >> 4)
	const channels = ((buffer[20] & 0x0E) >> 1) + 1
	const bitsPerSample = (((buffer[20] & 0x01) << 4) | ((buffer[21] & 0xF0) >> 4)) + 1
	return { flac: true, sampleRate, channels, bitsPerSample }
}

// Only called after a successful HEAD says it is FLAC (or the URL clearly asks
// for FLAC). A failed range request means "unknown", not "wrong resolution".
const probeFlacDetails = (url, deadline) => new Promise(resolve => {
	let settled = false
	let timer = null
	const finish = value => {
		if (settled) return
		settled = true
		clearTimeout(timer)
		resolve(value)
	}
	const remaining = timeoutFor(config.probe.getTimeoutMs, deadline)
	if (!remaining) return finish(null)
	timer = setTimeout(() => finish(null), remaining)
	request('GET', url, { range: 'bytes=0-8191' })
		.then(response => {
			if (!response || response.statusCode < 200 || response.statusCode >= 400) return finish(null)
			const type = String((response.headers || {})['content-type'] || '')
			if (!/flac/i.test(type)) return finish(null)
			const length = parseInt((response.headers || {})['content-length'], 10)
			if (length !== 8192) return finish(null)
			if (typeof response.body !== 'function') return finish(null)
			response.body(true)
				.then(buffer => finish(parseFlacHeader(buffer)))
				.catch(() => finish(null))
		})
		.catch(() => finish(null))
})

module.exports = { isMediaType, isEncryptedMediaUrl, probeOnce, probe, probeLog, parseFlacHeader, probeFlacDetails }
