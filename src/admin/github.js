
'use strict'

// GitHub 音源发现 / 分析 / 定时拉取。
//
// 与旧实现的区别：不再只认 “有 Release 资产” 的仓库。检索会并发跑一组候选
// 关键词，把命中的仓库收集起来；分析阶段直接读仓库文件树（任意分支都可以），
// 逐个脚本做头部校验 + 在 LX 沙箱里加载探测它声明了哪些平台和音质（含母带、
// 空间音频），最后按 “音质能力 + 平台覆盖 + 仓库热度” 打分排序。
// 导入后记录来源（仓库 / 路径 / 分支 / 内容哈希），定时任务据此把上游最新版本
// 拉回本地，保证音源时效性。
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const config = require('../config')
const sources = require('./sources')
const sourceService = require('./source-service')
const scriptInfo = require('../provider/lx/script-info')
const declarations = require('../provider/lx/declarations')
const { createRuntime } = require('../provider/lx/runtime')
const { QUALITY_RANK } = require('../provider/lx/quality')
const { readZip } = require('./zip')

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

// 候选关键词：中英混排 + 常见命名习惯，覆盖面比单一 lxmusic 大得多。
const QUERIES = [
	'lx-music-source',
	'lx music 音源',
	'洛雪音乐 音源',
	'lxmusic source',
	'lx-music 自定义音源',
]

const IGNORE_PATH = /(^|\/)(node_modules|\.git|dist|build|test|tests|docs?|\.github)(\/|$)/i
const PROBE_TIMEOUT = 15000
const MAX_ANALYZE_FILES = 6

const fail = (message, status) => {
	const error = new Error(message)
	error.status = status || 502
	return error
}

const apiBase = () => String(config.github.apiBase || 'https://api.github.com').replace(/\/+$/, '')

const apiHeaders = (accept) => {
	const headers = {
		Accept: accept || 'application/vnd.github+json',
		'User-Agent': 'unblockneteasemusic-admin',
		'X-GitHub-Api-Version': '2022-11-28',
	}
	const token = config.github.token
	if (token) headers.Authorization = 'Bearer ' + token
	return headers
}

// 结果缓存：GitHub 未登录只有 60 次/小时，重复点击按钮不应该重复消耗额度。
const CACHE_TTL = 15 * 60 * 1000
const CACHE_LIMIT = 40
const cache = new Map()
const cacheGet = key => {
	const item = cache.get(key)
	if (!item) return null
	if (Date.now() - item.at > CACHE_TTL) { cache.delete(key); return null }
	return item.value
}
const cacheSet = (key, value) => {
	cache.set(key, { at: Date.now(), value })
	while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value)
	return value
}

// 已收录仓库登记簿：检索到的仓库长期落盘，
// 重启容器/接口限流时依然能直接分析、导入、拉取，不必再搜一遍。
const repoRegistryFile = () => path.join(config.sources.dir, '.github-repos.json')

const readRepoRegistry = () => {
	try {
		const data = JSON.parse(fs.readFileSync(repoRegistryFile(), 'utf8'))
		return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
	}
	catch (e) { return {} }
}

const writeRepoRegistry = registry => {
	try { fs.writeFileSync(repoRegistryFile(), JSON.stringify(registry, null, '\t')) }
	catch (e) {}
	return registry
}

const mergeRepoRegistry = (items = []) => {
	const registry = readRepoRegistry()
	const now = Date.now()
	for (const item of items) {
		if (!item || !item.fullName) continue
		const prev = registry[item.fullName] || {}
		registry[item.fullName] = Object.assign({}, prev, {
			fullName: item.fullName,
			description: item.description || prev.description || '',
			stars: item.stars || 0,
			forks: item.forks || 0,
			htmlUrl: item.htmlUrl || prev.htmlUrl || `https://github.com/${item.fullName}`,
			defaultBranch: item.defaultBranch || prev.defaultBranch || 'main',
			queries: Array.from(new Set([].concat(prev.queries || [], item.queries || []))),
			hits: item.hits || prev.hits || 0,
			score: item.score || prev.score || 0,
			firstSeenAt: prev.firstSeenAt || now,
			lastSeenAt: now,
		})
	}
	return writeRepoRegistry(registry)
}

const repoList = () => {
	const origins = pruneOrigins()
	const byRepo = new Map()
	for (const name of Object.keys(origins)) {
		const origin = origins[name]
		if (!origin || !origin.repo) continue
		const entry = byRepo.get(origin.repo) || { count: 0, names: [], lastPullAt: 0 }
		entry.count += 1
		entry.names.push(name)
		entry.lastPullAt = Math.max(entry.lastPullAt, Number(origin.checkedAt) || 0)
		byRepo.set(origin.repo, entry)
	}
	return Object.values(readRepoRegistry())
		.map(item => {
			const tracked = byRepo.get(item.fullName) || { count: 0, names: [], lastPullAt: 0 }
			return Object.assign({}, item, {
				originCount: tracked.count,
				sourceNames: tracked.names,
				lastPullAt: tracked.lastPullAt || 0,
			})
		})
		.sort((a, b) => (b.score || 0) - (a.score || 0) || (b.stars || 0) - (a.stars || 0))
}

const removeRepo = name => {
	const repo = parseRepoRef(name) || String(name || '')
	const registry = readRepoRegistry()
	delete registry[repo]
	return writeRepoRegistry(registry)
}

const attachAnalysis = (repo, result) => {
	const registry = readRepoRegistry()
	const prev = registry[repo] || { fullName: repo }
	registry[repo] = Object.assign(prev, {
		fullName: repo,
		lastAnalyzedAt: Date.now(),
		analysis: {
			at: Date.now(),
			branch: result.branch,
			source: result.source,
			items: (result.items || []).map(item => ({
				path: item.path,
				valid: item.valid,
				score: item.score,
				size: item.size,
				error: item.error,
				meta: item.meta,
				probe: item.probe,
			})),
		},
	})
	writeRepoRegistry(registry)
}

const storedAnalysis = repo => {
	const key = parseRepoRef(repo) || String(repo || '')
	const entry = readRepoRegistry()[key]
	if (!entry || !entry.analysis || !Array.isArray(entry.analysis.items)) return null
	return {
		repo: key,
		branch: entry.analysis.branch,
		source: entry.analysis.source,
		htmlUrl: entry.htmlUrl,
		stars: entry.stars || 0,
		updatedAt: entry.lastSeenAt || null,
		items: entry.analysis.items,
		storedAt: entry.analysis.at,
	}
}

let rateLimitedUntil = 0

const requestJson = async (pathname) => {
	if (Date.now() < rateLimitedUntil) throw fail('GitHub 接口限流中，请稍后再试', 429)
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), config.github.timeoutMs)
	try {
		const res = await fetch(apiBase() + pathname, {
			headers: apiHeaders(),
			redirect: 'follow',
			signal: controller.signal,
		})
		const text = await res.text()
		let data = null
		try { data = JSON.parse(text) } catch (e) {}
		if (!res.ok) {
			const message = (data && data.message) || `GitHub 返回 HTTP ${res.status}`
			const limited = res.status === 403 && /rate limit/i.test(message)
			if (limited) rateLimitedUntil = Date.now() + 60000
			const hint = limited
				? '（未登录限流 60 次/小时，可在 LX_GITHUB_TOKEN 配置只读 token）'
				: ''
			throw fail(message + hint, res.status === 404 ? 404 : 502)
		}
		return data
	}
	catch (error) {
		if (error.name === 'AbortError') throw fail('GitHub 请求超时', 504)
		throw error.status ? error : fail((error && error.message) || 'GitHub 请求失败', 502)
	}
	finally { clearTimeout(timer) }
}

const parseRepoRef = input => {
	const raw = String(input == null ? '' : input).trim()
	if (!raw) return null
	const urlMatch = raw.match(/github\.com\/([^/\s]+)\/([^/#?\s]+)/i)
	if (urlMatch) {
		const repo = `${urlMatch[1]}/${urlMatch[2].replace(/\.git$/i, '')}`
		return REPO_RE.test(repo) ? repo : null
	}
	if (REPO_RE.test(raw)) return raw
	return null
}

const mapRepo = item => ({
	fullName: item.full_name,
	description: item.description || null,
	stars: item.stargazers_count || 0,
	forks: item.forks_count || 0,
	updatedAt: item.updated_at || null,
	htmlUrl: item.html_url,
	defaultBranch: item.default_branch || null,
})

// 只保留看起来真是 LX 音源的仓库：搜索中文关键词时 GitHub 会返回大量
// 名字相近但完全无关的高星仓库（书单、demo 之类），必须过滤掉。
const looksLikeSourceRepo = repo => {
	const text = `${repo.fullName} ${repo.description || ''}`.toLowerCase()
	if (/lx\s*-?\s*music|lxmusic/.test(text)) return true
	if (/洛雪|落雪/.test(text)) return true
	if (/音源/.test(text) && /(music|音乐|网易|酷狗|酷我|qq|播放)/.test(text)) return true
	if (/(^|[^a-z])lx([^a-z]|$)/.test(text) && /(music|音乐|音源|source)/.test(text)) return true
	return false
}

const RELEVANT_ONLY = repo => looksLikeSourceRepo(repo)

const relevance = (repo, hits) => {
	const text = `${repo.fullName} ${repo.description || ''}`.toLowerCase()
	const keywords = ['lx', '落雪', '洛雪', '音源', 'music', 'source']
	let bonus = 0
	for (const word of keywords) if (text.includes(word)) bonus += 4
	bonus = Math.min(20, bonus)
	const fresh = repo.updatedAt ? (Date.now() - Date.parse(repo.updatedAt)) / 86400000 : 999
	const freshBonus = fresh <= 7 ? 20 : fresh <= 30 ? 12 : fresh <= 180 ? 5 : 0
	return repo.stars * 1.5 + hits * 12 + bonus + freshBonus
}

const discover = async (options = {}) => {
	const limit = Math.max(4, Math.min(40, Number(options.limit) || 20))
	const cacheKey = `discover:${limit}`
	const diskKey = limit
	const cachedHit = cacheGet(cacheKey)
	if (cachedHit && !options.refresh) return cachedHit
	const startedAt = Date.now()
	const byRepo = new Map()
	const errors = []
	for (const query of QUERIES) {
		try {
			const data = await requestJson(`/search/repositories?q=${encodeURIComponent(query)}&per_page=12&sort=stars&order=desc`)
			for (const item of data.items || []) {
				const repo = mapRepo(item)
				if (!repo.defaultBranch) continue
				if (!RELEVANT_ONLY(repo)) continue
				const existing = byRepo.get(repo.fullName)
				if (existing) {
					existing.hits += 1
					existing.queries.push(query)
				}
				else {
					byRepo.set(repo.fullName, Object.assign(repo, { hits: 1, queries: [query] }))
				}
			}
		}
		catch (error) {
			errors.push({ query, error: (error && error.message) || '搜索失败' })
			if (Date.now() < rateLimitedUntil) break
		}
	}
	const items = Array.from(byRepo.values())
		.map(repo => Object.assign(repo, { score: Math.round(relevance(repo, repo.hits) * 10) / 10 }))
		.sort((a, b) => b.score - a.score)
		.slice(0, limit)
	if (!items.length) {
		const persisted = readDiscoverCache()
		if (persisted) {
			return Object.assign(persisted, {
				stale: true,
				errors,
				note: 'GitHub 接口暂时限流或不可用，先展示上次检索结果',
			})
		}
	}
	if (items.length) mergeRepoRegistry(items)
	const payload = cacheSet(cacheKey, {
		queries: QUERIES,
		errors,
		total: byRepo.size,
		ms: Date.now() - startedAt,
		cached: false,
		at: Date.now(),
		items,
	})
	if (items.length) writeDiscoverCache(payload)
	if (items.length && config.github.autoImport && options.autoImport === true) {
		Promise.resolve()
			.then(() => autoHarvest(items))
			.catch(error => {
				harvest.running = false
				harvest.failed.push({ repo: '-', error: (error && error.message) || '自动分析失败' })
			})
	}
	return payload
}

const discoverCacheFile = () => path.join(config.sources.dir, '.github-discover.json')

const readDiscoverCache = () => {
	try {
		const data = JSON.parse(fs.readFileSync(discoverCacheFile(), 'utf8'))
		if (!data || !Array.isArray(data.items) || !data.items.length) return null
		return data
	}
	catch (e) { return null }
}

const writeDiscoverCache = payload => {
	try {
		fs.writeFileSync(discoverCacheFile(), JSON.stringify({
			queries: payload.queries,
			total: payload.total,
			at: payload.at,
			items: payload.items,
		}, null, '	'))
	}
	catch (e) {}
}

const pickJsFiles = (tree = []) => {
	const files = tree.filter(item => item.type === 'blob'
		&& /\.js$/i.test(item.path)
		&& !/\.min\.js$/i.test(item.path)
		&& !IGNORE_PATH.test(item.path)
		&& (item.size || 0) >= 8 * 1024
		&& (item.size || 0) <= 4 * 1024 * 1024)
	const hint = /(latest|release|new|最新|音源|source|main|index|v?\d{4})/i
	return files
		.map(item => {
			const depth = item.path.split('/').length
			const hinted = hint.test(item.path) ? 1 : 0
			return { path: item.path, size: item.size || 0, depth, hinted, rank: hinted * 100 - depth * 10 + Math.min(40, Math.round((item.size || 0) / 1024 / 8)) }
		})
		.sort((a, b) => b.rank - a.rank)
		.slice(0, MAX_ANALYZE_FILES)
}

const rawUrl = (repo, branch, filePath) =>
	`https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${filePath.split('/').map(encodeURIComponent).join('/')}`

const fetchDownload = async (url, timeoutMs, label) => {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const res = await fetch(url, { headers: { 'User-Agent': 'unblockneteasemusic-admin' }, redirect: 'follow', signal: controller.signal })
		if (!res.ok) throw fail(`下载${label}失败：HTTP ${res.status}`, 502)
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
		if (error.name === 'AbortError') throw fail(`下载${label}超时`, 504)
		throw error.status ? error : fail((error && error.message) || `下载${label}失败`, 502)
	}
	finally { clearTimeout(timer) }
}

const downloadText = url => fetchDownload(url, Math.max(20000, config.github.timeoutMs * 2), '脚本')

const silentLogger = { log() {}, info() {}, warn() {}, error() {}, debug() {}, trace() {} }

// 把一个候选脚本放进 LX 沙箱跑一遍，读出它声明的平台与音质。
const probeContent = async (text, label) => {
	const digest = crypto.createHash('sha1').update(label + text.length).digest('hex').slice(0, 12)
	const file = path.join(os.tmpdir(), `lx-probe-${process.pid}-${digest}-${crypto.randomBytes(6).toString('hex')}.js`)
	let runtime = null
	try {
		fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' })
		runtime = createRuntime(file, { logger: silentLogger, env: 'desktop', version: '2.7.0', initTimeout: PROBE_TIMEOUT })
		// createRuntime owns the single timeout timer and clears it on settlement.
		await runtime.ready
		const snapshot = declarations.snapshot(runtime)
		const platforms = {}
		let best = null
		let bestRank = -1
		for (const [code, info] of Object.entries(snapshot.platforms || {})) {
			if (code === 'local') continue
			const qualitys = (info && info.qualitys) || []
			platforms[code] = qualitys
			for (const quality of qualitys) {
				const rank = QUALITY_RANK[quality] === undefined ? 6 : QUALITY_RANK[quality]
				if (rank > bestRank) { bestRank = rank; best = quality }
			}
		}
		return { ok: true, platforms, best, meta: { name: snapshot.scriptName, version: snapshot.version }, error: null }
	}
	catch (error) {
		return { ok: false, platforms: {}, best: null, meta: null, error: (error && error.message) || '音源加载失败' }
	}
	finally {
		try { fs.unlinkSync(file) } catch (e) {}
	}
}

const capabilityScore = probe => {
	if (!probe || !probe.ok) return 0
	const platformCount = Object.keys(probe.platforms || {}).length
	const rank = QUALITY_RANK[probe.best] === undefined ? 6 : QUALITY_RANK[probe.best]
	return rank * 6 + platformCount * 3
}

const zipUrl = (repo, branch) => `https://codeload.github.com/${repo}/zip/refs/heads/${encodeURIComponent(branch)}`

const downloadBuffer = url => fetchDownload(url, Math.max(30000, config.github.timeoutMs * 4), '仓库包')

// 文件树接口受限流影响；此时退回 “下载仓库 zip 再自己扫 .js”，
// codeload 不计入 API 限额，保证按钮在限流时也能用。
const collectFromZip = async (repo, branch) => {
	const buffer = await downloadBuffer(zipUrl(repo, branch))
	const entries = readZip(buffer)
	const files = entries
		.filter(entry => /\.js$/i.test(entry.name)
			&& !/\.min\.js$/i.test(entry.name)
			&& !IGNORE_PATH.test(entry.name)
			&& entry.data.length >= 8 * 1024
			&& entry.data.length <= 4 * 1024 * 1024)
		.map(entry => ({ path: entry.name.replace(/^[^/]+\//, ''), size: entry.data.length, data: entry.data }))
	const picked = pickJsFiles(files.map(item => ({ type: 'blob', path: item.path, size: item.size })))
	return picked.map(item => Object.assign({}, item, { data: files.find(file => file.path === item.path).data }))
}

const probeZipOnce = async (repo, branch) => {
	try {
		const buffer = await downloadBuffer(zipUrl(repo, branch))
		const entries = readZip(buffer)
		const files = entries
			.filter(entry => /\.js$/i.test(entry.name)
				&& !/\.min\.js$/i.test(entry.name)
				&& !IGNORE_PATH.test(entry.name)
				&& entry.data.length >= 8 * 1024
				&& entry.data.length <= 4 * 1024 * 1024)
			.map(entry => ({ path: entry.name.replace(/^[^/]+\//, ''), size: entry.data.length, data: entry.data }))
		const picked = pickJsFiles(files.map(item => ({ type: 'blob', path: item.path, size: item.size })))
		return picked.map(item => Object.assign({}, item, { data: (files.find(file => file.path === item.path) || {}).data })).filter(item => item.data)
	}
	catch (error) {
		throw fail('读取仓库文件失败：' + ((error && error.message) || '未知错误'), 502)
	}
}

const analyzeRepo = async (options = {}) => {
	const repo = parseRepoRef(options.repo || options.input)
	if (!repo) throw fail('请输入 owner/repo 或 GitHub 仓库链接', 400)
	const cacheKey = `analyze:${repo}:${options.branch ? encodeURIComponent(options.branch) : 'auto'}`
	const cached = cacheGet(cacheKey)
	if (cached) return cached

	// 优先下载仓库 zip 自己扫：codeload 不计入 GitHub API 限额，
	// 未登录（60 次/小时）时这是唯一还能稳定工作的路径。
	let picked = []
	let usedBranch = options.branch || null
	let source = 'zip'
	const branches = usedBranch ? [usedBranch] : ['main', 'master']
	let zipError = null
	for (const branch of branches) {
		try {
			picked = await probeZipOnce(repo, branch)
			usedBranch = branch
			break
		}
		catch (error) { zipError = error }
	}

	// zip 不可用（仓库太大 / 分支不叫 main|master）才回落到文件树接口。
	let meta = null
	if (!picked.length) {
		source = 'tree'
		try { meta = await requestJson(`/repos/${repo}`) } catch (e) {}
		usedBranch = usedBranch || (meta && meta.default_branch) || 'main'
		try {
			const treeData = await requestJson(`/repos/${repo}/git/trees/${encodeURIComponent(usedBranch)}?recursive=1`)
			const files = pickJsFiles(treeData.tree || [])
			picked = files.map(item => ({ path: item.path, size: item.size, data: null }))
		}
		catch (error) {
			throw fail((zipError && zipError.message) || (error && error.message) || '读取仓库失败', 502)
		}
	}
	if (!picked.length) throw fail('该仓库没有可用的 .js 音源脚本（可能只发布压缩包或子目录过深）', 404)

	const items = []
	for (const file of picked) {
		const startedAt = Date.now()
		let buffer = file.data
		if (!buffer) {
			try { buffer = await downloadText(rawUrl(repo, usedBranch, file.path)) }
			catch (error) {
				items.push({ path: file.path, size: file.size, valid: false, error: (error && error.message) || '下载失败', probe: null, meta: null, ms: Date.now() - startedAt })
				continue
			}
		}
		const text = buffer.toString('utf8')
		const header = scriptInfo.parseHeader(text)
		let valid = true
		let error = null
		try { sources.validateSourceContent(text) }
		catch (problem) { valid = false; error = (problem && problem.message) || '校验失败' }
		const probe = valid ? await probeContent(text, `${repo}:${file.path}`) : { ok: false, platforms: {}, best: null, error: '校验未通过，跳过加载' }
		items.push({
			path: file.path,
			size: buffer.length,
			valid,
			error: error || (probe.ok ? null : probe.error),
			meta: { name: (probe.meta && probe.meta.name) || header.name, version: (probe.meta && probe.meta.version) || header.version, description: header.description, author: header.author },
			probe: { ok: probe.ok, platforms: probe.platforms, best: probe.best },
			score: capabilityScore(probe),
			ms: Date.now() - startedAt,
		})
	}
	items.sort((a, b) => b.score - a.score || Number(b.valid) - Number(a.valid))
	const result = cacheSet(cacheKey, {
		repo,
		branch: usedBranch,
		source,
		htmlUrl: (meta && meta.html_url) || `https://github.com/${repo}`,
		stars: (meta && meta.stargazers_count) || 0,
		updatedAt: (meta && meta.updated_at) || null,
		at: Date.now(),
		items,
	})
	try { attachAnalysis(repo, result) } catch (e) {}
	return result
}

const originFile = () => path.join(config.sources.dir, '.github-origin.json')

const readOrigins = () => {
	try { return JSON.parse(fs.readFileSync(originFile(), 'utf8')) || {} }
	catch (e) { return {} }
}

const writeOrigins = data => {
	fs.mkdirSync(config.sources.dir, { recursive: true })
	const target = originFile()
	const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
	try {
		fs.writeFileSync(temporary, JSON.stringify(data, null, '\t'), 'utf8')
		fs.renameSync(temporary, target)
	}
	finally {
		try { fs.unlinkSync(temporary) } catch (e) {}
	}
}

const renameOrigin = (name, nextName) => {
	const origins = readOrigins()
	if (!origins[name]) return false
	origins[nextName] = origins[name]
	delete origins[name]
	writeOrigins(origins)
	return true
}

// 清理已不存在的音源（被去重/删除后），避免定时拉取把旧文件又写回来。
const pruneOrigins = () => {
	const origins = readOrigins()
	let changed = false
	for (const name of Object.keys(origins)) {
		if (!sources.resolveEntry(name)) {
			delete origins[name]
			changed = true
		}
	}
	if (changed) writeOrigins(origins)
	return origins
}

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex')

const uniqueName = base => {
	const cleanBase = String(base || 'source').replace(/[`]/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48)
	const withExt = /\.js$/i.test(cleanBase) ? cleanBase : cleanBase + '.js'
	const clean = sources.sanitizeName(withExt)
	if (!clean) return null
	if (!sources.resolveEntry(clean)) return clean
	const stem = clean.replace(/\.js$/i, '')
	for (let index = 2; index < 200; index += 1) {
		const candidate = `${stem}-${index}.js`
		if (!sources.resolveEntry(candidate)) return candidate
	}
	throw fail('同名音源过多，无法生成新文件名', 409)
}

// 内容哈希索引：同一份脚本被多个仓库重复发布时，只保留第一份。
const sourceHashIndex = () => {
	const index = new Map()
	const origins = readOrigins()
	for (const name of Object.keys(origins)) {
		const origin = origins[name]
		if (origin && origin.sha && !index.has(origin.sha)) index.set(origin.sha, name)
	}
	let names = []
	try { names = sources.entries().map(entry => entry.name) }
	catch (error) { names = [] }
	for (const name of names) {
		if (index.has(name)) continue
		try {
			const entry = sources.resolveEntry(name)
			if (!entry) continue
			const buffer = fs.readFileSync(entry.path)
			const hash = sha256(buffer)
			if (!index.has(hash)) index.set(hash, name)
		}
		catch (error) {}
	}
	return index
}

const importItemsUnlocked = async (options = {}) => {
	const repo = parseRepoRef(options.repo || options.input)
	if (!repo) throw fail('请输入 owner/repo 或 GitHub 仓库链接', 400)
	let branch = options.branch || null
	const targets = Array.isArray(options.items) ? options.items : Array.isArray(options.paths) ? options.paths : []
	if (!targets.length) throw fail('请选择要导入的脚本', 400)
	if (targets.length > 20) throw fail('单次最多导入 20 个脚本', 400)
	const imported = []
	const failed = []
	const origins = readOrigins()
	for (const target of targets) {
		const filePath = String(target.path || target)
		try {
			let buffer = null
			let usedBranch = branch
			for (const candidate of branch ? [branch] : ['main', 'master']) {
				try { buffer = await downloadText(rawUrl(repo, candidate, filePath)); usedBranch = candidate; break } catch (e) {}
			}
			if (!buffer) throw fail('下载脚本失败（分支不存在或文件已删除）', 502)
			const text = buffer.toString('utf8')
			sources.validateSourceContent(text)
			const contentHash = sha256(buffer)
			const hashIndex = options.hashIndex instanceof Map
				? options.hashIndex
				: (options.dedupeHash ? sourceHashIndex() : null)
			if (hashIndex && hashIndex.has(contentHash)) {
				failed.push({ path: filePath, error: `内容与已有音源完全相同（${hashIndex.get(contentHash)}），已跳过` })
				continue
			}
			const header = scriptInfo.parseHeader(text)
			const probe = await probeContent(text, `${repo}:${filePath}`)
			const label = (probe.meta && probe.meta.name) || header.name || path.basename(filePath, '.js')
			let savedName
			await sourceService.withMutationLock(`source:${sources.sanitizeName(label) || label}`, () => {
				const saved = uniqueName(label)
				savedName = sourceService.importSource(saved, text).name
				if (hashIndex) hashIndex.set(contentHash, savedName)
				origins[savedName] = {
					repo,
					branch: usedBranch,
					path: filePath,
					sha: sha256(buffer),
					version: (probe.meta && probe.meta.version) || header.version || null,
					importedAt: Date.now(),
					checkedAt: Date.now(),
				}
			})
			imported.push({ name: savedName, path: filePath, branch: usedBranch, version: origins[savedName].version })
		}
		catch (error) {
			failed.push({ path: filePath, error: (error && error.message) || '导入失败' })
		}
	}
	writeOrigins(origins)
	return { repo, branch: branch || (imported[0] && imported[0].branch) || null, imported, failed, ok: imported.length > 0 }
}

// The origin registry is read-modify-write. Serialize complete import batches
// with pulls so concurrent requests cannot overwrite each other's tracking data.
const importItems = options => sourceService.withMutationLock('github:origins', () => importItemsUnlocked(options))

// 单个仓库：先分析，再把可用脚本逐个导入并登记来源。
// 这是“检索结果”里每个仓库自己的拉取动作，不会影响其它仓库，
// 也不会把检索结果批量自动导入。
const importRepo = async (options = {}) => {
	const repo = parseRepoRef(options.repo || options.input)
	if (!repo) throw fail('请输入 owner/repo 或 GitHub 仓库链接', 400)
	const analysis = await analyzeRepo({ repo, branch: options.branch || null })
	const hashIndex = sourceHashIndex()
	const imported = []
	const failed = []
	const skipped = []
	const limit = Math.max(1, Number(options.limit) || config.github.autoImportLimit)
	for (const item of analysis.items || []) {
		if (imported.length >= limit) break
		if (!item.valid || !item.probe || !item.probe.ok) {
			skipped.push({ path: item.path, error: '脚本未通过可用性探测' })
			continue
		}
		if ((item.score || 0) < config.github.autoImportMinScore) {
			skipped.push({ path: item.path, error: '脚本评分低于自动导入阈值' })
			continue
		}
		const label = (item.meta && item.meta.name) || item.path
		const skip = alreadyImported(repo, item.path, label)
		if (skip) {
			skipped.push({ path: item.path, error: skip })
			continue
		}
		try {
			const result = await importItems({
				repo,
				branch: analysis.branch,
				items: [{ path: item.path }],
				dedupeHash: true,
				hashIndex,
			})
			if (result.imported.length) {
				const saved = result.imported[0]
				imported.push(Object.assign({ repo }, saved))
			}
			const failure = (result.failed || [])[0]
			if (failure) {
				if (String(failure.error || '').includes('完全相同')) skipped.push(failure)
				else failed.push(failure)
			}
		}
		catch (error) {
			failed.push({ path: item.path, error: (error && error.message) || '导入失败' })
		}
	}
	return {
		repo,
		branch: analysis.branch,
		analysisAt: Date.now(),
		items: analysis.items || [],
		imported,
		skipped,
		failed,
		ok: imported.length > 0,
	}
}

const pullUnlocked = async (options = {}) => {
	const origins = pruneOrigins()
	const repoFilter = parseRepoRef(options.repo)
	const names = Object.keys(origins).filter(name => !repoFilter || origins[name].repo === repoFilter)
	const startedAt = Date.now()
	const updated = []
	const unchanged = []
	const failed = []
	const originChanges = {}
	for (const name of names) {
		const origin = origins[name]
		if (!sources.resolveEntry(name)) { delete origins[name]; continue }
		try {
			let buffer
			try { buffer = await downloadText(rawUrl(origin.repo, origin.branch, origin.path)) }
			catch (error) { failed.push({ name, error: (error && error.message) || '拉取失败' }); continue }
			let probe = null
			await sourceService.withMutationLock(`source:${name}`, async () => {
				if (!sources.resolveEntry(name)) return
				const sha = sha256(buffer)
				origin.checkedAt = Date.now()
				if (sha === origin.sha) {
					originChanges[name] = origin
					unchanged.push(name)
					return
				}
				const text = buffer.toString('utf8')
				sources.validateSourceContent(text)
				const header = scriptInfo.parseHeader(text)
				sourceService.importSource(name, text)
				originChanges[name] = Object.assign(origin, { sha, version: header.version || origin.version })
				probe = await probeContent(text, `${origin.repo}:${origin.path}`)
			})
			if (probe && sources.resolveEntry(name)) updated.push({ name, version: originChanges[name].version, best: probe.best, ok: probe.ok })
		}
		catch (error) {
			failed.push({ name, error: (error && error.message) || '拉取失败' })
		}
	}
	const latestOrigins = pruneOrigins()
	for (const [name, origin] of Object.entries(originChanges)) {
		if (latestOrigins[name]) latestOrigins[name] = origin
	}
	writeOrigins(latestOrigins)
	const result = {
		checkedAt: Date.now(),
		checked: names.length,
		updated,
		unchanged: unchanged.length,
		failed,
		ms: Date.now() - startedAt,
	}
	if (options.persist !== false) saveSyncState({ lastRunAt: result.checkedAt, lastResult: result })
	return result
}

const pull = options => sourceService.withMutationLock('github:origins', () => pullUnlocked(options || {}))

const syncFile = () => path.join(config.sources.dir, '.github-sync.json')

const readSyncState = () => {
	let state = {}
	try { state = JSON.parse(fs.readFileSync(syncFile(), 'utf8')) || {} } catch (e) { state = {} }
	return {
		enabled: state.enabled !== false,
		intervalMs: Math.max(15 * 60 * 1000, Number(state.intervalMs) || 6 * 60 * 60 * 1000),
		lastRunAt: state.lastRunAt || 0,
		lastResult: state.lastResult || null,
	}
}

const saveSyncState = patch => {
	const state = Object.assign(readSyncState(), patch)
	try { fs.writeFileSync(syncFile(), JSON.stringify(state, null, '\t')) } catch (e) {}
	return state
}

let timer = null
let running = false

// ---- 自动分析 + 自动导入 ----
// 检索完直接往下走：逐个仓库分析脚本能力，把能用的脚本自动落盘并登记来源，
// 管理台只需要点一次“检索”。
const harvest = {
	running: false,
	startedAt: 0,
	finishedAt: 0,
	totalRepos: 0,
	repoIndex: 0,
	currentRepo: null,
	currentScript: null,
	imported: [],
	skipped: 0,
	failed: [],
	notes: [],
}

const harvestSnapshot = () => Object.assign({}, harvest, {
	imported: harvest.imported.slice(),
	failed: harvest.failed.slice(),
	notes: harvest.notes.slice(),
})

const normalizeLabel = value => String(value || '')
	.toLowerCase()
	.replace(/\.js$/, '')
	.replace(/[^\p{L}\p{N}]/gu, '')

const knownSourceNames = () => {
	try { return sources.entries().map(entry => entry.name) }
	catch (error) { return [] }
}

const alreadyImported = (repo, filePath, label) => {
	const origins = pruneOrigins()
	for (const name of Object.keys(origins)) {
		const origin = origins[name]
		if (origin && origin.repo === repo && origin.path === filePath) return `已跟踪：${name}`
	}
	const target = normalizeLabel(label)
	if (target && target.length >= 4) {
		for (const name of knownSourceNames()) {
			const existing = normalizeLabel(name)
			if (!existing) continue
			if (existing.includes(target) || target.includes(existing)) return `已有：${name}`
		}
	}
	return null
}

const autoHarvest = async (repos = [], options = {}) => {
	if (harvest.running) return harvestSnapshot()
	const list = (repos || []).filter(item => item && item.fullName)
		.slice(0, Math.max(1, Number(options.repoLimit) || config.github.autoAnalyzeRepos))
	const limit = Math.max(1, Number(options.limit) || config.github.autoImportLimit)
	if (!list.length) return harvestSnapshot()
	const hashIndex = sourceHashIndex()
	Object.assign(harvest, {
		running: true,
		startedAt: Date.now(),
		finishedAt: 0,
		totalRepos: list.length,
		repoIndex: 0,
		currentRepo: null,
		currentScript: null,
		imported: [],
		skipped: 0,
		failed: [],
		notes: [],
	})
	try {
		for (const repo of list) {
			if (harvest.imported.length >= limit) break
			harvest.repoIndex += 1
			harvest.currentRepo = repo.fullName
			let analysis = null
			try {
				analysis = await analyzeRepo({ repo: repo.fullName, branch: repo.defaultBranch })
			}
			catch (error) {
				harvest.failed.push({ repo: repo.fullName, error: (error && error.message) || '分析失败' })
				continue
			}
			harvest.notes.push(`${repo.fullName}：${analysis.items.length} 个脚本`)
			for (const item of analysis.items) {
				if (harvest.imported.length >= limit) break
				if (!item.valid || !item.probe || !item.probe.ok) continue
				if ((item.score || 0) < config.github.autoImportMinScore) {
					harvest.skipped += 1
					continue
				}
				const label = (item.meta && item.meta.name) || item.path
				const skip = alreadyImported(repo.fullName, item.path, label)
				if (skip) {
					harvest.skipped += 1
					harvest.notes.push(`${label} 跳过（${skip}）`)
					continue
				}
				harvest.currentScript = `${repo.fullName}:${item.path}`
				try {
					const result = await importItems({ repo: repo.fullName, branch: analysis.branch, items: [{ path: item.path }], dedupeHash: true, hashIndex })
					if (result.imported.length) {
						const saved = result.imported[0]
						harvest.imported.push({ repo: repo.fullName, path: item.path, name: saved.name, version: saved.version })
					}
					const failure = (result.failed || [])[0]
					if (failure) {
						if (String(failure.error || '').includes('完全相同')) harvest.skipped += 1
						else harvest.failed.push({ repo: repo.fullName, path: item.path, error: failure.error })
					}
				}
				catch (error) {
					harvest.failed.push({ repo: repo.fullName, path: item.path, error: (error && error.message) || '导入失败' })
				}
			}
		}
	}
	finally {
		harvest.running = false
		harvest.finishedAt = Date.now()
		harvest.currentRepo = null
		harvest.currentScript = null
	}
	return harvestSnapshot()
}

const status = () => {
	const state = readSyncState()
	return {
		enabled: state.enabled,
		intervalMs: state.intervalMs,
		running,
		lastRunAt: state.lastRunAt,
		lastResult: state.lastResult,
		tracked: Object.keys(pruneOrigins()).length,
		harvest: harvestSnapshot(),
	}
}

const pullRepo = async (options = {}) => {
	const repo = parseRepoRef(options.repo || options.input)
	if (!repo) throw fail('请输入 owner/repo 或 GitHub 仓库链接', 400)
	const origins = pruneOrigins()
	const tracked = Object.keys(origins).filter(name => origins[name].repo === repo)
	if (!tracked.length) {
		return Object.assign({ mode: 'import', repo }, await importRepo({ repo, branch: options.branch }))
	}
	const result = await pull({ repo, persist: false })
	return Object.assign({ mode: 'pull', repo }, result, {
		ok: !result.failed.length,
		sourceNames: tracked,
	})
}

const runPull = async (options = {}) => {
	if (running) return { skipped: true, message: '已有拉取任务正在运行，请稍候…' }
	running = true
	try { return await pull(options) }
	finally { running = false }
}

const runRepoPull = async (options = {}) => {
	if (running) return { skipped: true, message: '已有拉取任务正在运行，请稍候…' }
	running = true
	try { return await pullRepo(options) }
	finally { running = false }
}

const stopAutoPull = () => {
	if (timer) clearInterval(timer)
	timer = null
}

const startAutoPull = () => {
	stopAutoPull()
	const state = readSyncState()
	if (!state.enabled) return status()
	timer = setInterval(() => { runPull().catch(() => {}) }, state.intervalMs)
	if (timer.unref) timer.unref()
	return status()
}

const setAuto = patch => {
	const state = saveSyncState({
		enabled: patch.enabled === undefined ? undefined : Boolean(patch.enabled),
		intervalMs: patch.intervalMs ? Math.max(15 * 60 * 1000, Number(patch.intervalMs)) : undefined,
	})
	const clean = Object.keys(state).reduce((acc, key) => { if (state[key] !== undefined) acc[key] = state[key]; return acc }, {})
	saveSyncState(clean)
	startAutoPull()
	return status()
}

module.exports = {
	QUERIES,
	discover,
	analyzeRepo,
	importItems,
	importRepo,
	pull,
	pullRepo,
	runPull,
	runRepoPull,
	status,
	startAutoPull,
	stopAutoPull,
	setAuto,
	parseRepoRef,
	repoList,
	removeRepo,
	mergeRepoRegistry,
	renameOrigin,
	storedAnalysis,
	harvestSnapshot,
	autoHarvest,
	__testing: { fetchDownload, probeContent },
}
