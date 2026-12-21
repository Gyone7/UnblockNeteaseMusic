const { swallow } = require('../util/swallow')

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
const githubClient = require('./github-client')
const sources = require('./sources')
const sourceService = require('./source-service')
const scriptInfo = require('../provider/lx/script-info')

// GitHub 定时拉取也会覆盖本地同名文件。先校验远端脚本的 @name/@author
// 是否仍是同一身份，避免上游把 A 源改名成 B 源后，本地 A 被静默替换。
const identityName = value => String(value || '').trim().toLowerCase().replace(/\.js$/i, '')
const identityAuthor = value => String(value || '').trim().toLowerCase().split(/[\s/(（:：]/)[0]
const sameSourceIdentity = (left, right) => {
	if (!left || !right) return false
	if (identityName(left.name) !== identityName(right.name)) return false
	return !left.author || !right.author || identityAuthor(left.author) === identityAuthor(right.author)
}
const declarations = require('../provider/lx/declarations')
const { createRuntime } = require('../provider/lx/runtime')
const { QUALITY_RANK } = require('../provider/lx/quality')
const { readZip } = require('./zip')
const probePool = require('./probe-pool')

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
const PROBE_TIMEOUT = 8000
const MAX_ANALYZE_FILES = 12
const PROBE_CONCURRENCY = 2

const mapLimit = async (items, limit, worker) => {
	const list = Array.isArray(items) ? items : []
	if (!list.length) return []
	const results = new Array(list.length)
	let next = 0
	const width = Math.max(1, Math.min(Number(limit) || 1, list.length))
	await Promise.all(Array.from({length: width}, async () => {
		for (;;) {
			const index = next
			next += 1
			if (index >= list.length) return
			results[index] = await worker(list[index], index)
		}
	}))
	return results
}

const fail = (message, status) => {
	const error = new Error(message)
	error.status = status || 502
	return error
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

// Registry keys are GitHub full names. GitHub treats owner/repo as
// case-insensitive, so look up the existing key before writing/removing;
// otherwise a record saved as "Owner/Repo" cannot be removed via a lower-case
// URL or an older UI value.
const findRepoKey = (registry, input) => {
	const repo = parseRepoRef(input) || String(input == null ? '' : input).trim()
	if (!repo) return null
	if (registry[repo]) return repo
	const lower = repo.toLowerCase()
	return Object.keys(registry).find(key => key.toLowerCase() === lower) || null
}

// 结果缓存：GitHub 搜索接口额度很低，重复点击按钮不应该重复消耗额度。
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
	catch (e) { swallow('admin/github.js#1', e) }
	return registry
}

// 删除记录必须写成功后再告诉前端；否则 UI 刷新时旧记录还在，看起来就是
// “点了移除但删不掉”。临时文件 + rename 避免写到一半留下坏 JSON。
const writeRepoRegistryChecked = registry => {
	const target = repoRegistryFile()
	const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
	try {
		fs.mkdirSync(path.dirname(target), { recursive: true })
		fs.writeFileSync(temporary, JSON.stringify(registry, null, '\t'), 'utf8')
		fs.renameSync(temporary, target)
	}
	catch (error) {
		try { fs.unlinkSync(temporary) } catch (e) { swallow('admin/github.js#2', e) }
		throw fail(`保存仓库登记失败：${(error && error.message) || '未知错误'}`, 500)
	}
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
	const registry = readRepoRegistry()
	const key = findRepoKey(registry, name)
	if (key) delete registry[key]
	writeRepoRegistryChecked(registry)
	return {
		removed: key ? 1 : 0,
		code: key ? 'removed' : 'not-found',
		total: Object.keys(registry).length,
	}
}

const attachAnalysis = (repo, result, options = {}) => {
	const registry = readRepoRegistry()
	const key = findRepoKey(registry, repo)
	// A user can remove a record while its analysis is still running. In that
	// case the record was already in the registry when analysis started, so do
	// not recreate it when the late result arrives.
	if (options.skipIfRemoved && !key) return false
	const targetKey = key || repo
	const prev = registry[targetKey] || { fullName: targetKey }
	if (registry[targetKey]) delete registry[targetKey].analysisError
	registry[targetKey] = Object.assign(prev, {
		fullName: targetKey,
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
	return true
}

const recordAnalysisFailure = (repo, error) => {
	const registry = readRepoRegistry()
	const key = findRepoKey(registry, repo)
	// A record removed while analysis was running must stay removed. Only mark
	// an existing registry entry; never recreate it from a late failure.
	if (!key) return false
	registry[key].analysisError = {
		at: Date.now(),
		message: String((error && error.message) || error || '分析失败').slice(0, 500),
	}
	writeRepoRegistryChecked(registry)
	return true
}

const removeUnanalyzed = () => {
	const registry = readRepoRegistry()
	const removed = []
	for (const [key, item] of Object.entries(registry)) {
		if (item && item.analysis && Array.isArray(item.analysis.items)) continue
		delete registry[key]
		removed.push(key)
	}
	writeRepoRegistryChecked(registry)
	return { removed, total: Object.keys(registry).length }
}

const storedAnalysis = repo => {
	const registry = readRepoRegistry()
	const key = findRepoKey(registry, repo)
	const entry = key ? registry[key] : null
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

// Analysis results are cached, but tracking state changes whenever the user
// imports or removes a source. Recompute the cheap "already imported" marker
// on every read instead of persisting a stale flag into the analysis cache.
const trackedRepoPaths = repo => {
	const paths = new Map()
	try {
		for (const [name, origin] of Object.entries(readOrigins())) {
			if (origin && origin.repo === repo && origin.path) paths.set(origin.path, name)
		}
	}
	catch (e) { swallow('admin/github.js#3', e) }
	return paths
}

const decorateAnalysis = result => {
	if (!result || !result.repo) return result
	const tracked = trackedRepoPaths(result.repo)
	return Object.assign({}, result, {
		items: (result.items || []).map(item => Object.assign({}, item, {
			trackedName: tracked.get(item.path) || null,
			tracked: Boolean(tracked.get(item.path)),
		})),
	})
}

const requestJson = githubClient.requestJson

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
	if (cachedHit && !options.refresh) {
		// 命中缓存也要继续自动导入：否则第一次检索用过缓存后，后续点击永远
		// 走不到 autoHarvest。节流函数内部会拦掉 5 分钟内的重复触发。
		if (options.autoImport === true) scheduleAutoHarvest(cachedHit.items)
		return Object.assign({}, cachedHit, {cached: true})
	}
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
			if (error.status === 429 || githubClient.rateStatus().retryAfterMs > 0) break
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
				rate: githubClient.rateStatus(),
				mirrors: (config.github.mirrors || []).length,
				note: 'GitHub 接口暂时限流或不可用，先展示上次检索结果',
			})
		}
	}
	if (items.length) mergeRepoRegistry(items)
	const payload = cacheSet(cacheKey, {
		queries: QUERIES,
		errors,
		rate: githubClient.rateStatus(),
		mirrors: (config.github.mirrors || []).length,
		total: byRepo.size,
		ms: Date.now() - startedAt,
		cached: false,
		at: Date.now(),
		items,
	})
	if (items.length) writeDiscoverCache(payload)
	if (options.autoImport === true) scheduleAutoHarvest(items)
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
	catch (e) { swallow('admin/github.js#4', e) }
}

const rankJsFiles = (tree = []) => {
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
}

const selectJsFiles = (ranked = [], limit = MAX_ANALYZE_FILES) => {
	const primary = []
	const rest = []
	const dirs = new Set()
	for (const item of ranked) {
		const slash = item.path.lastIndexOf('/')
		const dir = slash >= 0 ? item.path.slice(0, slash) : ''
		if (/\/latest\.js$/i.test('/' + item.path) || /^latest\.js$/i.test(item.path)) {
			if (dirs.has(dir)) continue
			dirs.add(dir)
			primary.push(item)
		}
		else rest.push(item)
	}
	const fill = rest.filter(item => {
		const slash = item.path.lastIndexOf('/')
		return !dirs.has(slash >= 0 ? item.path.slice(0, slash) : '')
	})
	return primary.concat(fill).slice(0, Math.max(0, Number(limit) || MAX_ANALYZE_FILES))
}

const pickJsFiles = (tree = [], limit = MAX_ANALYZE_FILES) =>
	selectJsFiles(rankJsFiles(tree), limit)

const rawUrl = (repo, branch, filePath) =>
	`https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${filePath.split('/').map(encodeURIComponent).join('/')}`

const fetchDownload = githubClient.fetchDownload
const downloadText = githubClient.downloadText

// Download one script without importing it. The auto-importer uses this to put
// the exact bytes into a sandbox test; only a passing script is then persisted.
const fetchScript = async (options = {}) => {
	const repo = parseRepoRef(options.repo || options.input)
	if (!repo) throw fail('请输入 owner/repo 或 GitHub 仓库链接', 400)
	const filePath = String(options.path || options.filePath || '').trim()
	if (!filePath) throw fail('请选择要测试的脚本', 400)
	const branch = options.branch ? String(options.branch) : null
	let buffer = null
	let usedBranch = branch
	for (const candidate of branch ? [branch] : ['main', 'master']) {
		try {
			buffer = await downloadText(rawUrl(repo, candidate, filePath))
			usedBranch = candidate
			break
		}
		catch (error) { swallow('admin/github.js#5', error) }
	}
	if (!buffer) throw fail('下载脚本失败（分支不存在或文件已删除）', 502)
	return { repo, branch: usedBranch, path: filePath, buffer, text: buffer.toString('utf8') }
}

// Test one downloaded script with the real client fetch path. This is the
// gate used by both auto-import paths: a candidate that cannot pass at least
// one quality is never written into the source library.
const testScript = async (options = {}) => {
	const fetched = await fetchScript(options)
	const label = String(options.label || options.name || path.basename(fetched.path, '.js')).trim() || path.basename(fetched.path, '.js')
	const totalTimeout = Math.max(5000, Number(options.totalTimeout) || 25000)
	const tester = require('./tester')
	const health = await tester.quickTestText(fetched.text, {
		name: label,
		totalTimeout,
		loadTimeout: Math.min(12000, Math.max(3000, Math.round(totalTimeout / 2))),
	})
	const passed = Number(health && health.passed) || 0
	const degraded = Number(health && health.degraded) || 0
	const total = Number(health && health.total) || 0
	return { fetched, label, health, passed, degraded, total }
}

const silentLogger = { log() {}, info() {}, warn() {}, error() {}, debug() {}, trace() {} }

// 把一个候选脚本放进 LX 沙箱跑一遍，读出它声明的平台与音质。
// Probing a third-party script is CPU-heavy and untrusted. Run it in a worker
// so repository analysis can never freeze the playback event loop. Results are
// cached by content hash: the same file is commonly published by several repos.
const probeCache = new Map()
const PROBE_CACHE_TTL = 10 * 60 * 1000

const probeContentInline = async (text, label) => {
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
			platforms[code] = Object.assign({}, info, { qualitys })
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
		try { fs.unlinkSync(file) } catch (e) { swallow('admin/github.js#6', e) }
	}
}

const probeContent = async (text, label) => {
	const hash = crypto.createHash('sha1').update(String(text)).digest('hex')
	const cached = probeCache.get(hash)
	if (cached && Date.now() - cached.at < PROBE_CACHE_TTL) return cached.result
	const digest = hash.slice(0, 12)
	const file = path.join(os.tmpdir(), `lx-probe-${process.pid}-${digest}-${crypto.randomBytes(6).toString('hex')}.js`)
	let result
	try {
		fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' })
		try {
			result = await probePool.probe(file, PROBE_TIMEOUT)
		}
		catch (error) {
			// Worker unavailable/crashed: fall back to the old in-process path so
			// analysis still works (at the cost of a brief main-loop block).
			result = await probeContentInline(text, label)
		}
	}
	finally {
		try { fs.unlinkSync(file) } catch (e) { swallow('admin/github.js#7', e) }
	}
	if (probeCache.size > 500) {
		const oldest = probeCache.keys().next().value
		if (oldest != null) probeCache.delete(oldest)
	}
	probeCache.set(hash, { at: Date.now(), result })
	return result
}

const capabilityScore = probe => {
	if (!probe || !probe.ok) return 0
	const platformCount = Object.keys(probe.platforms || {}).length
	const rank = QUALITY_RANK[probe.best] === undefined ? 6 : QUALITY_RANK[probe.best]
	return rank * 6 + platformCount * 3
}

const zipUrl = (repo, branch) => `https://codeload.github.com/${repo}/zip/refs/heads/${encodeURIComponent(branch)}`

const downloadBuffer = githubClient.downloadBuffer

// 文件树接口受限流影响；此时退回 “下载仓库 zip 再自己扫 .js”，
// codeload 不计入 API 限额，保证按钮在限流时也能用。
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
		const ranked = rankJsFiles(files.map(item => ({ type: 'blob', path: item.path, size: item.size })))
		const picked = pickJsFiles(files.map(item => ({ type: 'blob', path: item.path, size: item.size })))
			.map(item => Object.assign({}, item, { data: (files.find(file => file.path === item.path) || {}).data }))
			.filter(item => item.data)
		return { picked, total: ranked.length }
	}
	catch (error) {
		throw fail('读取仓库文件失败：' + ((error && error.message) || '未知错误'), 502)
	}
}

const analyzeRepo = async (options = {}) => {
	const repo = parseRepoRef(options.repo || options.input)
	if (!repo) throw fail('请输入 owner/repo 或 GitHub 仓库链接', 400)
	const existedBefore = Boolean(findRepoKey(readRepoRegistry(), repo))
	const skipIfMissing = Boolean(options.skipIfMissing)
	const cacheKey = `analyze:${repo}:${options.branch ? encodeURIComponent(options.branch) : 'auto'}`
	// 定时检索/批量重新拉取必须看到仓库的最新内容；自动任务传 refresh:true
	// 绕开 15 分钟缓存，普通点按仍然走缓存省额度。
	const cached = options.refresh ? null : cacheGet(cacheKey)
	if (cached) {
		// A cached analysis of a newly-typed repo still needs to create its
		// registry record; an existing record removed mid-flight must stay gone.
		if (!existedBefore && !skipIfMissing) {
			try { attachAnalysis(repo, cached) } catch (e) { swallow('admin/github.js#8', e) }
		}
		return decorateAnalysis(cached)
	}

	// 优先下载仓库 zip 自己扫：codeload 不计入 GitHub API 限额，
	// 未登录时这是最稳定的路径；本地限流也不会被 codeload 消耗。
	let picked = []
	let candidateTotal = 0
	let usedBranch = options.branch || null
	let source = 'zip'
	const branches = usedBranch ? [usedBranch] : ['main', 'master']
	let zipError = null
	for (const branch of branches) {
		try {
			const result = await probeZipOnce(repo, branch)
			picked = result.picked
			candidateTotal = result.total
			usedBranch = branch
			break
		}
		catch (error) { zipError = error }
	}

	// zip 不可用（仓库太大 / 分支不叫 main|master）才回落到文件树接口。
	let meta = null
	if (!picked.length) {
		source = 'tree'
		try { meta = await requestJson(`/repos/${repo}`) } catch (e) { swallow('admin/github.js#9', e) }
		usedBranch = usedBranch || (meta && meta.default_branch) || 'main'
		try {
			const treeData = await requestJson(`/repos/${repo}/git/trees/${encodeURIComponent(usedBranch)}?recursive=1`)
			const ranked = rankJsFiles(treeData.tree || [])
			candidateTotal = ranked.length
			picked = selectJsFiles(ranked, MAX_ANALYZE_FILES).map(item => ({ path: item.path, size: item.size, data: null }))
		}
		catch (error) {
			throw fail((zipError && zipError.message) || (error && error.message) || '读取仓库失败', 502)
		}
	}
	if (!picked.length) throw fail('该仓库没有可用的 .js 音源脚本（可能只发布压缩包或子目录过深）', 404)

	const items = await mapLimit(picked, PROBE_CONCURRENCY, async file => {
		const startedAt = Date.now()
		let buffer = file.data
		if (!buffer) {
			try { buffer = await downloadText(rawUrl(repo, usedBranch, file.path)) }
			catch (error) {
				return { path: file.path, size: file.size, valid: false, error: (error && error.message) || '下载失败', probe: null, meta: null, ms: Date.now() - startedAt }
			}
		}
		const text = buffer.toString('utf8')
		const header = scriptInfo.parseHeader(text)
		let valid = true
		let error = null
		try { sources.validateSourceContent(text) }
		catch (problem) { valid = false; error = (problem && problem.message) || '校验失败' }
		const probe = valid ? await probeContent(text, `${repo}:${file.path}`) : { ok: false, platforms: {}, best: null, error: '校验未通过，跳过加载' }
		return {
			path: file.path,
			size: buffer.length,
			valid,
			error: error || (probe.ok ? null : probe.error),
			meta: { name: (probe.meta && probe.meta.name) || header.name, version: (probe.meta && probe.meta.version) || header.version, description: header.description, author: header.author },
			probe: { ok: probe.ok, platforms: probe.platforms, best: probe.best },
			score: capabilityScore(probe),
			ms: Date.now() - startedAt,
		}
	})
	items.sort((a, b) => b.score - a.score || Number(b.valid) - Number(a.valid))
	const result = cacheSet(cacheKey, {
		repo,
		branch: usedBranch,
		source,
		htmlUrl: (meta && meta.html_url) || `https://github.com/${repo}`,
		stars: (meta && meta.stargazers_count) || 0,
		updatedAt: (meta && meta.updated_at) || null,
		at: Date.now(),
		candidateTotal: Math.max(candidateTotal, items.length),
		analyzedCount: items.length,
		truncated: Math.max(candidateTotal, items.length) > items.length,
		items,
	})
	try { attachAnalysis(repo, result, { skipIfRemoved: existedBefore || skipIfMissing }) } catch (e) { swallow('admin/github.js#10', e) }
	return decorateAnalysis(result)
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
		try { fs.unlinkSync(temporary) } catch (e) { swallow('admin/github.js#11', e) }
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
		catch (error) { swallow('admin/github.js#12', error) }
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
		const requestedLabel = target && target.label ? String(target.label).trim().slice(0, 80) : ''
		try {
			// The auto-importer already downloaded and sandbox-tested this exact
			// script; reuse those bytes instead of downloading a second copy.
			let buffer = target.content
				? (Buffer.isBuffer(target.content) ? target.content : Buffer.from(target.content))
				: null
			let usedBranch = target.branch || branch
			if (!buffer) {
				const fetched = await fetchScript({ repo, branch, path: filePath })
				buffer = fetched.buffer
				usedBranch = fetched.branch
			}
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
			const label = requestedLabel || (probe.meta && probe.meta.name) || header.name || path.basename(filePath, '.js')
			let savedName
			let skippedSame = ''
			await sourceService.withMutationLock(`source:${sources.sanitizeName(label) || label}`, () => {
				// 同一脚本的新版本会替换旧版本，而不是继续堆出 -2、-3 的副本。
				const superseded = sourceService.supersedeFamily(label, text)
				if (superseded.duplicate) { skippedSame = superseded.duplicate; return }
				for (const name of superseded.moved || []) delete origins[name]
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
			if (skippedSame) {
				failed.push({ path: filePath, error: `内容与已有音源完全相同（${skippedSame}），已跳过` })
				continue
			}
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
				const entry = sources.resolveEntry(name)
				const currentHeader = entry ? scriptInfo.parseHeader(fs.readFileSync(entry.path, 'utf8')) : {}
				const currentIdentity = {
					name: currentHeader.name || path.basename(name, '.js'),
					author: currentHeader.author || '',
				}
				const remoteIdentity = {
					name: header.name || currentIdentity.name,
					author: header.author || '',
				}
				if (!sameSourceIdentity(currentIdentity, remoteIdentity)) {
					origin.checkedAt = Date.now()
					originChanges[name] = origin
					failed.push({
						name,
						error: `远端脚本身份已变化（本地：${currentIdentity.name}${currentIdentity.author ? ' / ' + currentIdentity.author : ''}；远端：${remoteIdentity.name}${remoteIdentity.author ? ' / ' + remoteIdentity.author : ''}），已跳过覆盖`,
					})
					return
				}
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
	try { fs.writeFileSync(syncFile(), JSON.stringify(state, null, '\t')) } catch (e) { swallow('admin/github.js#13', e) }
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

// 检索缓存 15 分钟，自动导入不能每次点击都重新分析；5 分钟节流足够覆盖
// “搜一次、补一次”的日常操作，又不会把 GitHub 接口额度打空。
const AUTO_HARVEST_THROTTLE_MS = 5 * 60 * 1000
let lastAutoHarvestAt = 0

function scheduleAutoHarvest(items) {
	if (!config.github.autoImport) return false
	if (!Array.isArray(items) || !items.length) return false
	if (harvest.running) return false
	const at = Date.now()
	if (at - lastAutoHarvestAt < AUTO_HARVEST_THROTTLE_MS) return false
	lastAutoHarvestAt = at
	Promise.resolve()
		.then(() => autoHarvest(items))
		.catch(error => {
			harvest.running = false
			harvest.failed.push({ repo: '-', error: (error && error.message) || '自动分析失败' })
		})
	return true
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
				let tested = null
				try {
					tested = await testScript({ repo: repo.fullName, branch: analysis.branch, path: item.path, label })
				}
				catch (error) {
					harvest.failed.push({ repo: repo.fullName, path: item.path, error: (error && error.message) || '测试失败' })
					continue
				}
				if (!tested || tested.passed < 1) {
					const reason = !tested || tested.total <= 0
						? '没有可测平台/音质'
						: `通过 ${tested.passed}/${tested.total}${tested.degraded ? `，降级 ${tested.degraded}` : ''}`
					harvest.skipped += 1
					harvest.notes.push(`${label} 未通过测试（${reason}），未导入`)
					continue
				}
				try {
					const result = await importItems({
						repo: repo.fullName,
						branch: tested.fetched.branch,
						items: [{ path: item.path, label: tested.label, content: tested.fetched.buffer, branch: tested.fetched.branch }],
						dedupeHash: true,
						hashIndex,
					})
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
		const importedNames = harvest.imported.map(item => item && item.name).filter(Boolean)
		if (importedNames.length) {
			try { require('./auto-pipeline').enqueue(importedNames) } catch (error) { swallow('admin/github.js#14', error) }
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

// ---- 批量分析（只分析，不自动导入） ----
// 用来替代“一个仓库一个仓库点分析”。任务在服务端串行跑，关掉弹窗或刷新
// 页面都不会中断；前端只轮询进度，完成后再刷新收录列表。
const batchAnalysis = {
	running: false,
	startedAt: 0,
	finishedAt: 0,
	totalRepos: 0,
	repoIndex: 0,
	currentRepo: null,
	analyzed: [],
	failed: [],
	cancelled: false,
}

const batchAnalysisSnapshot = () => Object.assign({}, batchAnalysis, {
	analyzed: batchAnalysis.analyzed.slice(),
	failed: batchAnalysis.failed.slice(),
})

const startBatchAnalysis = (options = {}) => {
	if (batchAnalysis.running) {
		return Object.assign(batchAnalysisSnapshot(), {
			started: false,
			message: '已有分析任务正在运行，请稍候。',
		})
	}
	const all = repoList()
	let list
	if (Array.isArray(options.repos)) {
		const byName = new Map(all.map(item => [String(item.fullName || '').toLowerCase(), item]))
		list = options.repos
			.map(item => (typeof item === 'string' ? item : (item && item.fullName)))
			.map(parseRepoRef)
			.filter(Boolean)
			.map(repo => {
				const existing = byName.get(repo.toLowerCase())
				return existing
					? { fullName: existing.fullName, defaultBranch: existing.defaultBranch || null, fromRegistry: true }
					: { fullName: repo, defaultBranch: null, fromRegistry: false }
			})
	}
	else {
		list = all
			.filter(item => !options.onlyMissing || (!item.analysis && !item.analysisError))
			.map(item => ({ fullName: item.fullName, defaultBranch: item.defaultBranch || null, fromRegistry: true }))
	}
	list = list.filter((item, index, arr) => item && item.fullName
		&& arr.findIndex(other => other.fullName.toLowerCase() === item.fullName.toLowerCase()) === index)
	if (!list.length) {
		return Object.assign(batchAnalysisSnapshot(), {
			started: false,
			message: '没有需要分析的仓库。',
		})
	}
	Object.assign(batchAnalysis, {
		running: true,
		startedAt: Date.now(),
		finishedAt: 0,
		totalRepos: list.length,
		repoIndex: 0,
		currentRepo: null,
		analyzed: [],
		failed: [],
		cancelled: false,
	})
	Promise.resolve().then(async () => {
		try {
			for (const item of list) {
				if (batchAnalysis.cancelled) break
				batchAnalysis.repoIndex += 1
				batchAnalysis.currentRepo = item.fullName
				try {
					const result = await analyzeRepo({ repo: item.fullName, branch: item.defaultBranch, skipIfMissing: item.fromRegistry })
					batchAnalysis.analyzed.push({
						repo: item.fullName,
						items: (result.items || []).length,
						usable: (result.items || []).filter(entry => entry.valid && entry.probe && entry.probe.ok).length,
					})
				}
				catch (error) {
					const message = (error && error.message) || '分析失败'
					batchAnalysis.failed.push({ repo: item.fullName, error: message })
					if (item.fromRegistry) {
						try { recordAnalysisFailure(item.fullName, message) } catch (e) { swallow('admin/github.js#15', e) }
					}
				}
			}
		}
		finally {
			batchAnalysis.running = false
			batchAnalysis.finishedAt = Date.now()
			batchAnalysis.currentRepo = null
		}
	}).catch(error => {
		batchAnalysis.running = false
		batchAnalysis.finishedAt = Date.now()
		batchAnalysis.currentRepo = null
		batchAnalysis.failed.push({ repo: '-', error: (error && error.message) || '批量分析失败' })
	})
	return Object.assign(batchAnalysisSnapshot(), {
		started: true,
		message: `已开始分析 ${list.length} 个仓库，后台顺序执行。`,
	})
}

const stopBatchAnalysis = () => {
	if (!batchAnalysis.running) {
		return Object.assign(batchAnalysisSnapshot(), { stopped: false, message: '当前没有分析任务。' })
	}
	batchAnalysis.cancelled = true
	return Object.assign(batchAnalysisSnapshot(), { stopped: true, message: '正在停止，当前仓库完成分析后停止。' })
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
		analysis: batchAnalysisSnapshot(),
		rate: githubClient.rateStatus(),
		mirrors: (config.github.mirrors || []).length,
	}
}

const pullRepo = async (options = {}) => {
	const repo = parseRepoRef(options.repo || options.input)
	if (!repo) throw fail('请输入 owner/repo 或 GitHub 仓库链接', 400)
	const origins = pruneOrigins()
	const tracked = Object.keys(origins).filter(name => origins[name].repo === repo)
	if (!tracked.length) {
		// An untracked repository is a discovery candidate, not a confirmation
		// to import the whole repo. Return its analysis so the UI can show the
		// script list and let the user choose exactly what to import.
		const analysis = await analyzeRepo({ repo, branch: options.branch })
		return Object.assign({ mode: 'analyze', repo }, analysis, {
			ok: true,
			message: '仓库未导入过，已返回脚本分析结果；请选择需要导入的脚本。',
		})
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
	fetchScript,
	testScript,
	pull,
	pullRepo,
	runPull,
	runRepoPull,
	status,
	decorateAnalysis,
	startAutoPull,
	stopAutoPull,
	setAuto,
	parseRepoRef,
	repoList,
	removeRepo,
	removeUnanalyzed,
	recordAnalysisFailure,
	startBatchAnalysis,
	stopBatchAnalysis,
	batchAnalysisSnapshot,
	mergeRepoRegistry,
	renameOrigin,
	storedAnalysis,
	harvestSnapshot,
	autoHarvest,
	readOrigins,
	__testing: {
		fetchDownload,
		probeContent,
		rankJsFiles,
		selectJsFiles,
		requestJson,
		attachAnalysis,
		readRepoRegistry,
		writeRepoRegistry,
		downloadCandidates: githubClient.downloadCandidates,
		rateStatus: githubClient.rateStatus,
		resetRate: githubClient.resetRate,
	},
}
