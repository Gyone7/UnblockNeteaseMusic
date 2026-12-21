const { swallow } = require('./util/swallow')
// 弱网兜底缓存：保存最近一次成功的响应（已按本地会员/取链规则改写过的明文
// JSON），在上游超时、连接被重置时按登录态回放。
//
// 为什么要落盘：客户端重启后代理往往还在运行，但如果代理也刚重启（或容器被
// 更新），纯内存缓存会丢，弱网时第一批 /batch 就会失败，客户端直接把歌单和
// 会员标画成灰色。落盘到 sources/.fallback/ 后，代理重启仍能回放。
//
// 安全边界：
//   - 缓存键包含 MUSIC_U 的 SHA1，不同登录态不会互相命中；
//   - 文件权限 0600，只保存在代理本机；
//   - 只在 requests 命中 /batch、vip 接口、歌单/歌曲详情等明确路径时读写。

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const config = require('./config')

// 这些键每次请求都会变（时间戳/nonce/eapi header），参与哈希会让缓存永远
// 命中不了。递归剔除，保证同一份请求参数得到同一个键。
const VOLATILE_KEYS = new Set([
	'timestamp', 'time', '_time', 'nonce', 'e_r', 'csrf_token', '__csrf',
])
// eapi 的 header 里既有稳定字段（os/appver），也有每次请求变化的字段。
// 保留稳定的几个，既避免跨客户端形态串缓存，也不会因为 requestId 变化而失效。
const STABLE_HEADER_KEYS = new Set(['os', 'appver', 'osver', 'channel'])

const stableValue = value => {
	if (Array.isArray(value)) return value.map(stableValue)
	if (!value || typeof value !== 'object') return value
	const result = {}
	for (const key of Object.keys(value).sort()) {
		if (VOLATILE_KEYS.has(key)) continue
		if (key === 'header' && value[key] && typeof value[key] === 'object') {
			const header = {}
			for (const headerKey of Object.keys(value[key]).sort()) {
				if (!STABLE_HEADER_KEYS.has(headerKey)) continue
				header[headerKey] = stableValue(value[key][headerKey])
			}
			if (Object.keys(header).length) result.header = header
			continue
		}
		result[key] = stableValue(value[key])
	}
	return result
}

const loginHash = ctx => {
	const cookie = String(ctx && ctx.req && ctx.req.headers && ctx.req.headers.cookie || '')
	if (!cookie) return ''
	const login = cookie.match(/(?:^|;\s*)MUSIC_U=([^;]+)/)
	return crypto.createHash('sha1').update(login ? login[1] : cookie).digest('hex')
}

const paramHash = param => crypto.createHash('sha1')
	.update(JSON.stringify(stableValue(param || {})))
	.digest('hex')

// 默认持久化；单测/脚本可以设 LX_FALLBACK_PERSIST=0 关闭，避免污染仓库。
const persistenceEnabled = () => process.env.LX_FALLBACK_PERSIST !== '0'

const createCache = (name, options = {}) => {
	const settings = Object.assign({
		ttlMs: 7 * 24 * 60 * 60 * 1000,
		maxEntries: 64,
		maxEntryBytes: 256 * 1024,
		maxTotalBytes: 8 * 1024 * 1024,
	}, options)
	const entries = new Map()
	let loaded = false
	let saveTimer = null
	let dirty = false

	const dir = () => path.join(config.sources.dir, '.fallback')
	const file = () => path.join(dir(), name + '.json')

	const byteLength = text => Buffer.byteLength(text || '', 'utf8')

	const prune = () => {
		const now = Date.now()
		for (const [key, entry] of entries) {
			if (!entry || entry.at + settings.ttlMs <= now) entries.delete(key)
		}
		let total = 0
		for (const entry of entries.values()) total += byteLength(entry.body)
		while (entries.size > settings.maxEntries || (total > settings.maxTotalBytes && entries.size > 1)) {
			const oldest = entries.keys().next().value
			if (oldest == null) break
			const entry = entries.get(oldest)
			total -= byteLength(entry && entry.body)
			entries.delete(oldest)
		}
	}

	const write = () => {
		if (!persistenceEnabled() || !dirty) return
		dirty = false
		prune()
		try {
			fs.mkdirSync(dir(), {recursive: true})
			const payload = JSON.stringify({
				version: 1,
				savedAt: Date.now(),
				entries: Array.from(entries.entries()),
			})
			const temporary = file() + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
			fs.writeFileSync(temporary, payload, {encoding: 'utf8', mode: 0o600})
			fs.renameSync(temporary, file())
		}
		catch (error) { swallow('fallback-cache.js#1', error) }
	}

	const persist = () => {
		if (!persistenceEnabled()) return
		dirty = true
		if (saveTimer) return
		// 3s 防抖：歌单/会员响应可能连续到达，没必要每 800ms 重写整个缓存文件。
		saveTimer = setTimeout(() => {
			saveTimer = null
			write()
		}, 3000)
		if (saveTimer && typeof saveTimer.unref === 'function') saveTimer.unref()
	}

	const load = () => {
		if (loaded) return
		loaded = true
		if (!persistenceEnabled()) return
		try {
			const data = JSON.parse(fs.readFileSync(file(), 'utf8'))
			if (!data || !Array.isArray(data.entries)) return
			for (const [key, entry] of data.entries) {
				if (!key || !entry || typeof entry.body !== 'string') continue
				if (byteLength(entry.body) > settings.maxEntryBytes) continue
				entries.set(key, {body: entry.body, meta: entry.meta || null, at: Number(entry.at) || 0})
			}
			prune()
		}
		catch (error) { swallow('fallback-cache.js#2', error) }
	}

	return {
		remember(key, body, meta) {
			if (!key || body == null) return false
			const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body)
			if (!text || byteLength(text) > settings.maxEntryBytes) return false
			load()
			entries.delete(key)
			entries.set(key, {body: text, meta: meta || null, at: Date.now()})
			prune()
			persist()
			return true
		},
		recall(key) {
			if (!key) return null
			load()
			const entry = entries.get(key)
			if (!entry) return null
			if (Date.now() - entry.at > settings.ttlMs) {
				entries.delete(key)
				return null
			}
			return {body: entry.body, meta: entry.meta, at: entry.at}
		},
		remove(key) {
			load()
			const removed = entries.delete(key)
			if (removed) persist()
			return removed
		},
		size() {
			load()
			return entries.size
		},
		// 立即落盘：测试/部署脚本在重启代理前调用，避免丢最后一批评测缓存。
		flush() {
			if (saveTimer) {
				clearTimeout(saveTimer)
				saveTimer = null
			}
			write()
		},
		clear() {
			entries.clear()
			persist()
		},
		_internal: {settings, dir, file},
	}
}

module.exports = {createCache, loginHash, paramHash, stableValue, persistenceEnabled}
