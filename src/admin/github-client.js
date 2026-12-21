'use strict'

const { swallow } = require('../util/swallow')

// GitHub HTTP boundary: API requests, local rate limiting and download mirrors.
//
// The rest of the admin code should never construct api.github.com or
// raw.githubusercontent.com URLs directly. This module keeps the two concerns
// that were previously mixed into github.js:
//   1. a small local sliding-window limiter, so a button click cannot burn the
//      whole GitHub quota before the user gets feedback;
//   2. a download fallback chain, so raw/codeload can use a configured mirror
//      when direct GitHub is slow or blocked.
const config = require('../config')

const API_VERSION = '2022-11-28'
const RATE_ERROR_STATUS = 429

const fail = (message, status) => {
	const error = new Error(message)
	error.status = status || 502
	return error
}

const apiBase = () => String(config.github.apiBase || 'https://api.github.com').replace(/\/+$/, '')

const apiHeaders = (accept, base) => {
	const headers = {
		Accept: accept || 'application/vnd.github+json',
		'User-Agent': 'unblockneteasemusic-admin',
		'X-GitHub-Api-Version': API_VERSION,
	}
	const token = config.github.token
	// Do not forward a GitHub token to a third-party API mirror unless that
	// mirror is explicitly configured as the primary apiBase. Public search
	// does not need a token; leaking it to an untrusted relay does.
	const target = String(base || apiBase())
	const primary = apiBase()
	let sameHost = false
	try { sameHost = new URL(target).host === new URL(primary).host }
	catch (e) { sameHost = target === primary }
	if (token && sameHost) headers.Authorization = 'Bearer ' + token
	return headers
}

const apiPath = pathname => String(pathname || '').startsWith('/') ? pathname : '/' + pathname

// The direct API base is always first. LX_GITHUB_API_MIRRORS adds fallback
// bases for search/metadata when direct GitHub is blocked or rate-limited.
const apiBases = () => {
	const bases = []
	const add = value => {
		const text = String(value || '').trim()
		if (!text || !/^https?:\/\//i.test(text)) return
		const normalized = text.replace(/\/+$/, '')
		if (!bases.includes(normalized)) bases.push(normalized)
	}
	add(apiBase())
	try { (config.github.apiMirrors || []).forEach(add) } catch (e) { swallow('admin/github-client.js#1', e) }
	return bases
}

const apiUrl = (pathname, base) => {
	const suffix = apiPath(pathname)
	const direct = apiBase() + suffix
	const chosen = String(base || apiBase()).trim()
	if (chosen.includes('{url}')) return chosen.replace(/\{url\}/g, direct)
	if (chosen.includes('{encodedUrl}')) return chosen.replace(/\{encodedUrl\}/g, encodeURIComponent(direct))
	return chosen.replace(/\/+$/, '') + suffix
}

// The API host can be configured to a proxy/mirror via LX_GITHUB_API_BASE.
// Downloads use LX_GITHUB_MIRRORS instead; direct GitHub is always attempted
// first so a bad mirror cannot break an otherwise healthy deployment.
const isGithubDownload = url => /^https?:\/\/(?:raw\.githubusercontent\.com|codeload\.github\.com|github\.com)\//i.test(String(url || ''))

const mirrorList = () => {
	try { return config.github.mirrors || [] }
	catch (e) { return [] }
}

const mirrorUrl = (mirror, url) => {
	const raw = String(mirror || '').trim()
	if (!/^https?:\/\//i.test(raw)) return null
	if (raw.includes('{url}')) return raw.replace(/\{url\}/g, url)
	if (raw.includes('{encodedUrl}')) return raw.replace(/\{encodedUrl\}/g, encodeURIComponent(url))
	return raw.replace(/\/+$/, '') + '/' + url
}

const downloadCandidates = url => {
	const direct = String(url || '')
	if (!direct) return []
	const candidates = [direct]
	if (!isGithubDownload(direct)) return candidates
	for (const mirror of mirrorList()) {
		let candidate
		try { candidate = mirrorUrl(mirror, direct) }
		catch (e) { candidate = null }
		if (candidate && candidate !== direct && !candidates.includes(candidate)) candidates.push(candidate)
	}
	return candidates
}

const rateState = {
	hits: [],
}

// Per-base health/cooldown. A rate-limited direct endpoint should not prevent
// the configured API mirror from serving the same search request.
const apiState = new Map()
const stateFor = base => {
	if (!apiState.has(base)) apiState.set(base, {cooldownUntil: 0, lastOkAt: 0, lastError: null, lastErrorAt: 0})
	return apiState.get(base)
}

const rateConfig = () => ({
	limit: Math.max(1, Number(config.github.rateLimitPerMinute) || 60),
	windowMs: Math.max(1000, Number(config.github.rateWindowMs) || 60000),
})

const pruneRate = (now = Date.now()) => {
	const {windowMs} = rateConfig()
	while (rateState.hits.length && rateState.hits[0] <= now - windowMs) rateState.hits.shift()
	return now
}

const rateStatus = () => {
	const now = pruneRate()
	const {limit, windowMs} = rateConfig()
	const bases = apiBases().map(base => {
		const state = stateFor(base)
		return {
			base,
			cooldownMs: Math.max(0, state.cooldownUntil - now),
			lastOkAt: state.lastOkAt,
			lastError: state.lastError,
			lastErrorAt: state.lastErrorAt,
		}
	})
	const active = bases.filter(item => item.cooldownMs > 0)
	const available = bases.length - active.length
	const localRetry = rateState.hits.length >= limit
		? Math.max(1000, rateState.hits[0] + windowMs - now)
		: 0
	// retryAfterMs means “no request can be made now”. A cooling direct base
	// must not mark the whole feature unavailable while a mirror is healthy.
	const baseRetry = available === 0 && active.length
		? Math.min(...active.map(item => item.cooldownMs))
		: 0
	return {
		limit,
		windowMs,
		used: rateState.hits.length,
		remaining: Math.max(0, limit - rateState.hits.length),
		retryAfterMs: Math.max(localRetry, baseRetry),
		bases,
		available,
		cooling: active.length,
	}
}

const takeRate = () => {
	const now = pruneRate()
	const {limit, windowMs} = rateConfig()
	if (rateState.hits.length >= limit) {
		const retryMs = Math.max(1000, rateState.hits[0] + windowMs - now)
		throw fail(`GitHub 接口请求频率已达本地上限（${limit} 次/分钟），请 ${Math.ceil(retryMs / 1000)} 秒后再试`, RATE_ERROR_STATUS)
	}
	rateState.hits.push(now)
}

const resetRate = () => {
	rateState.hits = []
	apiState.clear()
}

const cooldownFromHeaders = res => {
	const retryAfter = Number(res.headers.get('retry-after'))
	if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000
	const remaining = Number(res.headers.get('x-ratelimit-remaining'))
	const reset = Number(res.headers.get('x-ratelimit-reset'))
	if (remaining === 0 && Number.isFinite(reset) && reset > 0) return Math.max(1000, reset * 1000 - Date.now())
	return 0
}

const setBaseCooldown = (base, ms) => {
	const wait = Math.max(0, Number(ms) || 0)
	const state = stateFor(base)
	if (wait) state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + wait)
}

const requestJson = async (pathname, options = {}) => {
	const timeoutMs = Math.max(1000, Number(options.timeoutMs) || Number(config.github.timeoutMs) || 15000)
	const bases = apiBases()
	const errors = []
	let sawRateLimit = false
	for (const base of bases) {
		const now = Date.now()
		const state = stateFor(base)
		if (state.cooldownUntil > now) {
			sawRateLimit = true
			errors.push(`${base}: 冷却约 ${Math.ceil((state.cooldownUntil - now) / 1000)} 秒`)
			continue
		}
		takeRate()
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), timeoutMs)
		try {
			const res = await fetch(apiUrl(pathname, base), {
				headers: apiHeaders(options.accept, base),
				redirect: 'follow',
				signal: controller.signal,
			})
			const text = await res.text()
			let data = null
			try { data = JSON.parse(text) } catch (e) { swallow('admin/github-client.js#2', e) }
			if (!res.ok) {
				const message = (data && data.message) || `GitHub 返回 HTTP ${res.status}`
				const limited = (res.status === 403 || res.status === 429) && /rate limit|too many requests/i.test(message)
				if (limited) {
					const wait = cooldownFromHeaders(res) || 60000
					setBaseCooldown(base, wait)
					sawRateLimit = true
					state.lastError = message
					state.lastErrorAt = Date.now()
					errors.push(`${base}: ${message}（冷却 ${Math.ceil(wait / 1000)} 秒）`)
					continue
				}
				// 401/404/422 等不是镜像能解决的错误，直接返回，避免把无效 token
				// 或错误路径带到下一个镜像上重复请求。
				throw fail(message, res.status === 404 ? 404 : 502)
			}
			state.lastOkAt = Date.now()
			state.lastError = null
			// GitHub can return 200 while leaving zero quota; remember its reset
			// window immediately so the next call can prefer a healthy mirror.
			const remaining = Number(res.headers.get('x-ratelimit-remaining'))
			const reset = Number(res.headers.get('x-ratelimit-reset'))
			if (remaining === 0 && Number.isFinite(reset) && reset > 0) {
				setBaseCooldown(base, Math.max(1000, reset * 1000 - Date.now()))
			}
			return data
		}
		catch (error) {
			if (error.name === 'AbortError') {
				errors.push(`${base}: 请求超时`)
				state.lastError = '请求超时'
				state.lastErrorAt = Date.now()
				continue
			}
			if (error.status && error.status !== 429 && error.status < 500) throw error
			state.lastError = (error && error.message) || '请求失败'
			state.lastErrorAt = Date.now()
			errors.push(`${base}: ${state.lastError}`)
		}
		finally { clearTimeout(timer) }
	}
	const status = sawRateLimit ? RATE_ERROR_STATUS : 502
	throw fail(`GitHub 接口请求失败：${errors.join('；') || '没有可用的 API 地址'}`, status)
}


const fetchOnce = async (url, timeoutMs, label) => {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const res = await fetch(url, {
			headers: { 'User-Agent': 'unblockneteasemusic-admin' },
			redirect: 'follow',
			signal: controller.signal,
		})
		if (!res.ok) throw fail(`HTTP ${res.status}`, res.status === 404 ? 404 : 502)
		const declared = Number(res.headers.get('content-length')) || 0
		if (declared > config.github.maxDownloadBytes) throw fail(`${label}体积超过上限，已拒绝`, 413)
		// Stream into bounded chunks instead of arrayBuffer(): a chunked or
		// deceptive response must not allocate beyond the configured budget.
		const reader = res.body && res.body.getReader ? res.body.getReader() : null
		const chunks = []
		let size = 0
		if (reader) {
			for (;;) {
				const { done, value } = await reader.read()
				if (done) break
				size += value.length
				if (size > config.github.maxDownloadBytes) {
					await reader.cancel().catch(() => {})
					throw fail(`${label}体积超过上限，已拒绝`, 413)
				}
				chunks.push(Buffer.from(value))
			}
		}
		else {
			const buffer = Buffer.from(await res.arrayBuffer())
			if (buffer.length > config.github.maxDownloadBytes) throw fail(`${label}体积超过上限，已拒绝`, 413)
			chunks.push(buffer)
		}
		return Buffer.concat(chunks, size)
	}
	catch (error) {
		if (error.name === 'AbortError') throw fail(`${label}下载超时`, 504)
		throw error.status ? error : fail((error && error.message) || `${label}下载失败`, 502)
	}
	finally { clearTimeout(timer) }
}

const fetchDownload = async (url, timeoutMs, label) => {
	const candidates = downloadCandidates(url)
	const errors = []
	for (let index = 0; index < candidates.length; index += 1) {
		const target = candidates[index]
		try {
			return await fetchOnce(target, timeoutMs, label)
		}
		catch (error) {
			// A size/abort guard is a local hard stop; trying a mirror could
			// download a different (possibly larger) body and defeat the cap.
			if (error && (error.status === 413)) throw error
			errors.push(`${index === 0 ? 'GitHub 直连' : '镜像'}: ${(error && error.message) || '下载失败'}`)
			if (error && error.status === 404 && index === 0 && candidates.length === 1) break
		}
	}
	const detail = errors.length ? `（${errors.join('；')}）` : ''
	throw fail(`下载${label}失败${detail}`, 502)
}

const downloadText = url => fetchDownload(url, Math.max(20000, Number(config.github.timeoutMs) * 2), '脚本')
const downloadBuffer = url => fetchDownload(url, Math.max(30000, Number(config.github.timeoutMs) * 4), '仓库包')

module.exports = {
	apiUrl,
	apiBases,
	apiHeaders,
	downloadCandidates,
	fetchDownload,
	downloadText,
	downloadBuffer,
	requestJson,
	rateStatus,
	resetRate,
	__testing: {apiUrl, apiBases, apiHeaders, downloadCandidates, mirrorUrl, rateState, apiState, takeRate, setBaseCooldown, fetchOnce},
}
