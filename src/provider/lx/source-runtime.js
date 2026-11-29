// 已激活音源文件发现与 LX 运行时实例缓存（按 mtime 失效、LRU 上限）。
const fs = require('fs')
const path = require('path')
const config = require('../../config')
const sources = require('../../admin/sources')
const runtimeHealth = require('./runtime-health')
const { createRuntime } = require('./runtime')

// Keep the third-party source's own logging quiet unless explicitly enabled.
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {}, trace() {} }

// 所有音源一起参与路由：不再依赖 .active 的“启用某个音源”设定。
// .active 仅保留为“首选/测试对象”的兼容提示，缺省时自动取运行时评分最高者。
const listSourceNames = () => {
	const dir = config.sources.dir
	let names = []
	try {
		names = fs.readdirSync(dir).filter(name => name.toLowerCase().endsWith('.js'))
	}
	catch (error) {}
	return names
}

const rankSources = () => {
	const dir = config.sources.dir
	const names = listSourceNames()
	const health = sources.readHealth()
	const ranked = runtimeHealth.rank(names, { health })
		.filter(item => names.includes(item.name))
	return ranked
}

const resolveSourceFile = () => {
	const dir = config.sources.dir
	const marker = path.join(dir, '.active')
	try {
		const name = fs.readFileSync(marker, 'utf8').trim()
		if (name) {
			const candidate = path.join(dir, name)
			if (fs.existsSync(candidate)) return candidate
		}
	}
	catch (error) {}
	const first = rankSources()[0]
	return first ? path.join(dir, first.name) : null
}

const resolveSourceFiles = () => {
	const dir = config.sources.dir
	const limit = Math.max(1, config.sources.allLimit || 16)
	const names = listSourceNames()
	if (!names.length) return []
	const ranked = runtimeHealth.rank(names, { health: sources.readHealth() })
		.filter(item => names.includes(item.name))
	return ranked.slice(0, limit).map(item => path.join(dir, item.name))
}

const runtimeCache = new Map()
// A source file is re-created on every mtime change, so an old instance would
// otherwise stay in memory forever. Bound the cache and evict the oldest entry.
const RUNTIME_CACHE_MAX = config.cache.runtimeMax

const getRuntime = file => {
	file = file || resolveSourceFile()
	if (!file) throw new Error('没有可用音源，请先在管理台导入音源脚本')
	let mtime = 0
	try { mtime = fs.statSync(file).mtimeMs } catch (error) {}
	const key = `${file}:${mtime}`
	const cached = runtimeCache.get(key)
	if (cached) {
		// Refresh the LRU position so a hot source is not evicted first.
		runtimeCache.delete(key)
		runtimeCache.set(key, cached)
		return cached
	}
	const instance = createRuntime(file, {
		logger: config.sources.log ? console : silent,
		env: 'desktop',
		version: '2.7.0',
	})
	runtimeCache.set(key, instance)
	while (runtimeCache.size > RUNTIME_CACHE_MAX) {
		const oldest = runtimeCache.keys().next().value
		runtimeCache.delete(oldest)
	}
	return instance
}

// 等待音源就绪：超时定时器在 ready 先到时清除，并 unref 避免阻止进程退出。
const waitReady = (instance, timeoutMs = 12000) => new Promise((resolve, reject) => {
	let timer = null
	const clear = () => { if (timer) { clearTimeout(timer); timer = null } }
	timer = setTimeout(() => {
		timer = null
		reject(new Error('音源初始化超时'))
	}, timeoutMs)
	if (typeof timer.unref === 'function') timer.unref()
	Promise.resolve(instance.ready).then(
		value => { clear(); resolve(value) },
		error => { clear(); reject(error) },
	)
})

const forgetRuntime = file => {
	const prefix = `${file}:`
	let removed = false
	for (const key of runtimeCache.keys()) {
		if (!key.startsWith(prefix)) continue
		runtimeCache.delete(key)
		removed = true
	}
	return removed
}

module.exports = { resolveSourceFile, resolveSourceFiles, getRuntime, waitReady, forgetRuntime, runtimeCache, silent }
