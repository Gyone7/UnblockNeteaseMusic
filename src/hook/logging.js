'use strict'

// 请求日志：参数摘要、响应预览、开始/结束记录。
// 只保留排查需要的字段，绝不落 cookie、header 或账号材料。

const parse = require('url').parse
const crypto = require('../crypto')
const request = require('../request')
const logs = require('../admin/logs')
const routes = require('../routes')

// Keep only request parameters that are useful for debugging; never persist
// cookies, headers or account material.
const LOG_PARAM_KEYS = new Set([
	'id', 'ids', 'br', 'e_r', 'level', 'encodeType', 'immerseType', 'pid', 'trackIds',
	'op', 'limit', 'offset', 'type', 'quality', 'songId', 'albumId', 'artistId',
	'resourceType', 'resourceTypeList', 'resourceIdList', 'uid', 'userId',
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

// /batch 的 param 是「子路径 -> 子参数」的映射，按普通字段过滤只剩 e_r，
// 日志里看不出这一批到底请求了账号、会员还是歌单。这里把子路径列出来。
const summarizeRequestParam = (path, param) => {
	if (routes.isBatch(path) && param && typeof param === 'object') {
		const paths = Object.keys(param).filter(key => String(key).startsWith('/')).slice(0, 20)
		if (paths.length) return {batchPaths: paths}
	}
	return summarizeParam(param)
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
	return request.read(proxyRes, true, 2 * 1024 * 1024)
	.then(buffer => {
		if (!buffer || !buffer.length) return
		proxyRes.body = buffer
		;['transfer-encoding', 'content-encoding', 'content-length'].filter(key => key in proxyRes.headers).forEach(key => delete proxyRes.headers[key])
		const patch = string => string.replace(/([^\\]"\s*:\s*)(\d{16,})(\s*[}|,])/g, '$1"$2"$3')
		let jsonBody = null
		try { jsonBody = JSON.parse(patch(buffer.toString())) }
		catch (error) {
			try { jsonBody = JSON.parse(patch(crypto.eapi.decrypt(buffer).toString())) }
			catch (decryptError) { /* 不是 JSON 或解不开：保持原样 */ }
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
		try { source = JSON.parse(source) } catch (error) { /* 单个 id 字符串 */ }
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
		param: summarizeRequestParam(netease.path, netease.param),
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
	if (ctx.fallbackServed) {
		// 兜底已经成功回包：上游错误只保留在 fallback 字段里，不能再把这条
		// 请求记成“请求中断/换源失败”，否则弱网期间日志满屏红，用户会以为
		// 修复没生效。响应正文和兜底方式已经由 fallback() 写入。
		patch.error = null
		patch.matchState = 'fallback'
		patch.directReason = 'fallback'
	}
	else if (ctx.error) patch.error = (ctx.error && ctx.error.message) || String(ctx.error)
	logs.finish(ctx.log.rid, patch)
}

module.exports = {
	RESPONSE_PREVIEW_LIMIT,
	summarizeParam,
	summarizeRequestParam,
	previewPatch,
	previewOrdinaryResponse,
	trackIdsOf,
	rawRequestLog,
	startRequestLog,
	finishRequestLog,
}