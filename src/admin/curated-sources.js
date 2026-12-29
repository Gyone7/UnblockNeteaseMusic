'use strict'

// 精选音源站同步。
//
// 从人工维护、持续筛选音源的站点读取清单（状态 JSON / Release ZIP / README
// 在线导入章节），下载候选脚本后在本地 LX 沙箱里重新实测，只有真正取到
// 可播放链接的脚本才会导入。外部站点的“已测试”只做预筛选，不能替代本地
// 校验：不同项目的测试歌曲、音质档位和音频校验规则并不相同。
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const config = require('../config')
const githubClient = require('./github-client')
const sources = require('./sources')
const sourceService = require('./source-service')
const scriptInfo = require('../provider/lx/script-info')
const activity = require('../provider/lx/activity')
const tester = require('./tester')
const { readZip } = require('./zip')
const { swallow } = require('../util/swallow')

const PRESETS = [
	{
		id: 'cf-anheplayer',
		title: 'AnhePlayer 洛雪音源状态',
		kind: 'cf-status',
		url: 'https://raw.githubusercontent.com/raclen/cf-anheplayer/main/public/sources-status.json',
		sourcesBase: 'https://raw.githubusercontent.com/raclen/cf-anheplayer/main/sources/',
		homepage: 'https://github.com/raclen/cf-anheplayer',
		description: '读取站点定期检测过的「可用 / 部分可用」洛雪音源，本地重新测试通过后导入。',
	},
	{
		id: 'guoyue-lxmusic',
		title: 'guoyue2010/lxmusic- Release',
		kind: 'release-zip',
		repo: 'guoyue2010/lxmusic-',
		homepage: 'https://github.com/guoyue2010/lxmusic-',
		description: '同步上游最新正式 Release 压缩包中「优质」「一般」目录的 JS 音源。',
	},
	{
		id: 'pdone-remote',
		title: 'pdone/lx-music-source 在线列表',
		kind: 'readme-remote',
		url: 'https://raw.githubusercontent.com/pdone/lx-music-source/main/README.md',
		homepage: 'https://github.com/pdone/lx-music-source',
		description: '解析 README「在线导入」章节里的原始链接与加速镜像。',
	},
	{
		id: 'lx-77f77',
		title: 'LX Music 音源直通车（77f77）',
		kind: 'lx-page',
		url: 'https://77f77.48364836.xyz/lx/',
		homepage: 'https://77f77.48364836.xyz/lx/',
		description: '解析页面目录 allFiles，取最新版本的「优质」音源，本地重新测试通过后导入。',
	},
]
const PRESET_BY_ID = new Map(PRESETS.map(site => [site.id, site]))
const CUSTOM_KINDS = ['json-list', 'readme-remote']
const MAX_CUSTOM_SITES = 20
const TICK_MS = 60 * 1000
const STARTUP_GRACE_MS = 2 * 60 * 1000
const MAX_LOG = 80

const DEFAULT_SETTINGS = {
	enabled: true,
	intervalHours: 12,
	concurrency: 2,
	candidateLimit: 20,
	testTimeout: 25000,
}

const configFile = () => path.join(config.sources.dir, '.curated-config.json')
const originFile = () => path.join(config.sources.dir, '.curated-origin.json')

const fail = (message, status = 400) => {
	const error = new Error(message)
	error.status = status
	return error
}
const messageOf = error => String((error && error.message) || error || '未知错误').slice(0, 500)
const clampInt = (value, min, max, fallback) => {
	const parsed = Number(value)
	if (!Number.isFinite(parsed)) return fallback
	return Math.min(max, Math.max(min, Math.round(parsed)))
}
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
const cleanText = (value, max = 120) => String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
const normalizeHttpUrl = raw => {
	const text = String(raw == null ? '' : raw).trim()
	if (!text) return null
	try {
		const parsed = new URL(text)
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
		return parsed.href
	}
	catch (error) { return null }
}
const fileNameFromUrl = url => {
	try {
		const base = path.basename(new URL(url).pathname)
		return base ? decodeURIComponent(base) : 'source.js'
	}
	catch (error) { return 'source.js' }
}

const readJsonFile = file => {
	try {
		const data = JSON.parse(fs.readFileSync(file, 'utf8'))
		return data && typeof data === 'object' && !Array.isArray(data) ? data : null
	}
	catch (error) { return null }
}

const writeJsonAtomic = (target, value) => {
	fs.mkdirSync(path.dirname(target), { recursive: true })
	const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
	try {
		fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8')
		fs.renameSync(temporary, target)
	}
	finally {
		try { fs.unlinkSync(temporary) } catch (error) { swallow('admin/curated-sources.js#1', error) }
	}
}

const normalizeSettings = input => {
	const raw = input && typeof input === 'object' ? input : {}
	return {
		enabled: raw.enabled === undefined ? DEFAULT_SETTINGS.enabled : Boolean(raw.enabled),
		intervalHours: clampInt(raw.intervalHours, 1, 168, DEFAULT_SETTINGS.intervalHours),
		concurrency: clampInt(raw.concurrency, 1, 6, DEFAULT_SETTINGS.concurrency),
		candidateLimit: clampInt(raw.candidateLimit, 1, 200, DEFAULT_SETTINGS.candidateLimit),
		testTimeout: clampInt(raw.testTimeout, 5000, 120000, DEFAULT_SETTINGS.testTimeout),
	}
}

const normalizeCustomSite = (site, index) => {
	if (!site || typeof site !== 'object') return null
	const url = normalizeHttpUrl(site.url)
	if (!url) return null
	const kind = CUSTOM_KINDS.includes(site.kind) ? site.kind : 'json-list'
	const title = cleanText(site.title, 60) || `自定义精选源 ${index + 1}`
	const id = cleanText(site.id, 60) || `custom-${sha256(`${kind}\n${url}`).slice(0, 10)}`
	if (!/^[A-Za-z0-9._-]{1,60}$/.test(id) || PRESET_BY_ID.has(id)) return null
	return { id, title, kind, url, enabled: site.enabled !== false }
}

const readConfig = () => {
	const raw = readJsonFile(configFile()) || {}
	const rawSettings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {}
	const settings = normalizeSettings(rawSettings)
	const overrides = {}
	if (raw.overrides && typeof raw.overrides === 'object') {
		for (const [id, value] of Object.entries(raw.overrides)) {
			if (PRESET_BY_ID.has(id) && value && typeof value === 'object') {
				overrides[id] = { enabled: value.enabled !== false }
			}
		}
	}
	const customSites = []
	const seen = new Set()
	if (Array.isArray(raw.customSites)) {
		for (const item of raw.customSites) {
			const site = normalizeCustomSite(item, customSites.length)
			if (!site || seen.has(site.id) || customSites.length >= MAX_CUSTOM_SITES) continue
			seen.add(site.id)
			customSites.push(site)
		}
	}
	const siteState = {}
	if (raw.siteState && typeof raw.siteState === 'object' && !Array.isArray(raw.siteState)) {
		for (const [id, value] of Object.entries(raw.siteState)) {
			if (PRESET_BY_ID.has(id) || seen.has(id)) siteState[id] = value
		}
	}
	return {
		settings,
		overrides,
		customSites,
		siteState,
		lastRunAt: Number(raw.lastRunAt) || 0,
		lastResult: raw.lastResult && typeof raw.lastResult === 'object' ? raw.lastResult : null,
	}
}

const writeConfig = cfg => writeJsonAtomic(configFile(), cfg)

const allSites = (cfg = readConfig()) => {
	const custom = cfg.customSites.map(site => Object.assign({ preset: false }, site))
	const presets = PRESETS.map(site => Object.assign({}, site, {
		preset: true,
		enabled: !cfg.overrides[site.id] || cfg.overrides[site.id].enabled !== false,
	}))
	return presets.concat(custom)
}
const findSite = (id, cfg = readConfig()) => allSites(cfg).find(site => site.id === id) || null

const readOrigins = () => {
	const raw = readJsonFile(originFile())
	return raw && typeof raw === 'object' ? raw : {}
}
const writeOrigins = origins => writeJsonAtomic(originFile(), origins)
const disabledNameSet = () => {
	try { return new Set(sources.listDisabled().map(item => item.name)) }
	catch (error) { return new Set() }
}
const pruneOrigins = (origins, disabledNames = disabledNameSet()) => {
	for (const name of Object.keys(origins)) {
		if (!sources.resolveEntry(name) && !disabledNames.has(name)) delete origins[name]
	}
	return origins
}

const publicSite = (site, cfg, origins) => {
	const state = cfg.siteState[site.id] || {}
	let originCount = 0
	for (const [name, origin] of Object.entries(origins)) {
		if (origin && origin.siteId === site.id && sources.resolveEntry(origin.name || name)) originCount += 1
	}
	return {
		id: site.id,
		title: site.title,
		kind: site.kind,
		url: site.url || site.homepage || '',
		homepage: site.homepage || null,
		description: site.description || '',
		preset: Boolean(site.preset),
		enabled: site.enabled !== false,
		originCount,
		lastSyncAt: Number(state.lastSyncAt) || 0,
		lastResult: state.lastResult || null,
	}
}

const nextRunAt = cfg => {
	if (!cfg.settings.enabled) return 0
	if (!cfg.lastRunAt) return 0
	return cfg.lastRunAt + cfg.settings.intervalHours * 3600 * 1000
}

// ---- 清单解析 ----

const isUnavailableStatus = status => ['unavailable', 'fail', 'failed', 'down', 'disabled', 'error'].includes(String(status || '').toLowerCase())

const parseCfStatus = (payload, site = {}) => {
	const list = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.sources) ? payload.sources : null)
	if (!list) throw new Error('状态清单缺少 sources 数组')
	const base = normalizeHttpUrl(site.sourcesBase) || 'https://raw.githubusercontent.com/raclen/cf-anheplayer/main/sources/'
	const out = []
	for (const record of list) {
		if (!record || typeof record !== 'object') continue
		const status = String(record.status || '').toLowerCase()
		if (status && status !== 'available' && status !== 'partial') continue
		const stats = record.stats && typeof record.stats === 'object' ? record.stats : null
		if (stats && Number(stats.total) > 0 && Number(stats.ok) === 0) continue
		const originUrl = normalizeHttpUrl(record.originUrl)
		const sourceUrl = normalizeHttpUrl(record.sourceUrl)
		let url = originUrl || sourceUrl
		let mirror = originUrl && sourceUrl && sourceUrl !== originUrl ? sourceUrl : normalizeHttpUrl(record.mirror)
		const file = String(record.file || '').replace(/^\/+/, '')
		if (!url && file) {
			url = normalizeHttpUrl(base + file.split('/').map(encodeURIComponent).join('/'))
		}
		if (!url) continue
		const keyBase = cleanText(record.id || file || url, 160)
		out.push({
			key: `cf:${keyBase}`,
			name: cleanText(record.name || record.title || path.basename(file || fileNameFromUrl(url), '.js'), 80) || 'source',
			url,
			mirror: mirror && mirror !== url ? mirror : null,
			homepage: normalizeHttpUrl(record.homepage) || site.homepage || null,
			upstreamStatus: status || null,
			file: file || null,
		})
	}
	return out
}

const parseReadme = (text, site = {}) => {
	const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
	const start = lines.findIndex(line => line.trim() === '## 在线导入')
	if (start < 0) throw new Error('README 缺少「在线导入」章节')
	let end = lines.length
	for (let index = start + 1; index < lines.length; index += 1) {
		if (lines[index].startsWith('## ')) { end = index; break }
	}
	const section = lines.slice(start + 1, end)
	const entries = []
	let current = null
	const flush = () => {
		if (!current) return
		const blocks = []
		const re = /```[^\n]*\n([\s\S]*?)\n```/g
		let match
		while ((match = re.exec(current.lines.join('\n')))) blocks.push(match[1].trim())
		if (!blocks.length) return
		const url = normalizeHttpUrl(blocks[0])
		// 说明性小节可能也带代码块，不是音源链接就跳过，不能让整个清单失败。
		if (!url) return
		const mirror = normalizeHttpUrl(blocks[1]) || null
		entries.push({
			key: `readme:${url}`,
			name: cleanText(current.title, 80) || path.basename(fileNameFromUrl(url), '.js'),
			url,
			mirror: mirror && mirror !== url ? mirror : null,
			homepage: site.homepage || null,
			upstreamStatus: 'listed',
		})
	}
	for (const line of section) {
		const heading = /^###\s+(.+?)\s*$/.exec(line)
		if (heading) {
			flush()
			current = { title: cleanText(heading[1], 80), lines: [] }
		}
		else if (current) current.lines.push(line)
	}
	flush()
	if (!entries.length) throw new Error('README 中没有解析到在线音源')
	return entries
}

const parseJsonList = (payload, site = {}) => {
	const list = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.sources) ? payload.sources : null)
	if (!list) throw new Error('清单缺少 sources 数组')
	const out = []
	for (const item of list) {
		if (!item || typeof item !== 'object') continue
		if (item.ok === false || isUnavailableStatus(item.status)) continue
		const stats = item.stats && typeof item.stats === 'object' ? item.stats : null
		if (stats && Number(stats.total) > 0 && Number(stats.ok) === 0) continue
		const url = normalizeHttpUrl(item.url || item.sourceUrl || item.rawUrl || item.downloadUrl)
		if (!url) continue
		const mirror = normalizeHttpUrl(item.mirror || item.mirrorUrl || item.proxyUrl)
		const key = cleanText(item.id || item.key || url, 160)
		out.push({
			key: `list:${key}`,
			name: cleanText(item.name || item.title || item.id || path.basename(fileNameFromUrl(url), '.js'), 80) || 'source',
			url,
			mirror: mirror && mirror !== url ? mirror : null,
			homepage: normalizeHttpUrl(item.homepage) || site.homepage || null,
			upstreamStatus: cleanText(item.status, 30) || null,
		})
	}
	return out
}

const parseReleaseZip = (buffer, site = {}) => {
	if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer || '')
	if (!buffer.length) throw new Error('Release 压缩包为空')
	if (buffer.length > 16 * 1024 * 1024) throw new Error('Release 压缩包超过 16MB 上限')
	const entries = readZip(buffer, {
		maxArchiveBytes: 16 * 1024 * 1024,
		maxEntries: 500,
		maxTotalBytes: 64 * 1024 * 1024,
		maxEntryBytes: 4 * 1024 * 1024,
	})
	const out = []
	const seen = new Set()
	for (const entry of entries) {
		if (!/\.js$/i.test(entry.name)) continue
		const parts = entry.name.split('/')
		const category = parts.find(part => part === '优质' || part === '一般')
		if (!category) continue
		const base = parts[parts.length - 1]
		if (!base || base.startsWith('.')) continue
		const key = `release:${category}/${base}`
		if (seen.has(key)) continue
		seen.add(key)
		out.push({
			key,
			name: base.replace(/\.js$/i, ''),
			url: site.homepage ? `${site.homepage}#${encodeURIComponent(category)}/${encodeURIComponent(base)}` : '',
			mirror: null,
			homepage: site.homepage || null,
			upstreamStatus: category,
			path: entry.name,
			content: entry.data,
		})
	}
	return out
}

// 从页面内嵌脚本里读取 `const allFiles = [...]` 这类 JSON 数组字面量。
// 按括号层级扫描并跳过字符串，避免文件名里出现 `]` 时截断。
const extractScriptArray = (html, variable) => {
	const pattern = new RegExp(`(?:const|let|var)\\s+${variable}\\s*=\\s*\\[`)
	const match = pattern.exec(html)
	if (!match) return null
	const start = match.index + match[0].length - 1
	let depth = 0
	let quote = ''
	let escaped = false
	for (let index = start; index < html.length; index += 1) {
		const ch = html[index]
		if (quote) {
			if (escaped) escaped = false
			else if (ch === '\\') escaped = true
			else if (ch === quote) quote = ''
			continue
		}
		if (ch === '"' || ch === "'") { quote = ch; continue }
		if (ch === '[') depth += 1
		else if (ch === ']') {
			depth -= 1
			if (depth === 0) {
				try { return JSON.parse(html.slice(start, index + 1)) }
				catch (error) { return null }
			}
		}
	}
	return null
}

// 页面内置的加速前缀（如 FASTEST_PROXY = "https://gh-proxy.com/"）。
const pageProxyPrefix = html => {
	const match = /(?:const|let|var)\s+FASTEST_PROXY\s*=\s*["']([^"']+)["']/.exec(html)
	if (!match) return null
	const prefix = normalizeHttpUrl(match[1])
	if (!prefix) return null
	return prefix.endsWith('/') ? prefix : `${prefix}/`
}

const LX_PAGE_CATEGORIES = ['优质']
const versionDateKey = version => {
	const match = /v?(\d{6})/i.exec(String(version || ''))
	return match ? Number(match[1]) : 0
}
const matchesCategory = (category, wanted) => category === wanted
	|| category.startsWith(`${wanted}-`)
	|| category.startsWith(`${wanted}_`)

// 解析「LX Music 音源直通车」类页面：allFiles 里是各版本 × 分类的 JS 目录。
// 只取最新版本的「优质」音源；同一版本同时提供普通版与「安卓6兼容」版时取后者，
// 避免同名音源在同一轮里互相覆盖。
const parseLxPage = (html, site = {}) => {
	const text = String(html == null ? '' : html)
	if (!text.trim()) throw new Error('音源直通车页面为空')
	const files = extractScriptArray(text, 'allFiles')
	if (!Array.isArray(files)) throw new Error('页面中没有找到音源目录（allFiles）')
	const categories = Array.isArray(site.categories) && site.categories.length
		? site.categories.map(item => cleanText(item, 40)).filter(Boolean)
		: LX_PAGE_CATEGORIES
	const proxy = pageProxyPrefix(text)
	const records = []
	for (const item of files) {
		if (!item || typeof item !== 'object') continue
		const name = cleanText(item.name, 160)
		if (!/\.js$/i.test(name)) continue
		const category = cleanText(item.category, 60)
		if (!categories.some(wanted => matchesCategory(category, wanted))) continue
		const url = normalizeHttpUrl(item.url)
		if (!url) continue
		records.push({
			name,
			version: cleanText(item.version, 60),
			category,
			path: cleanText(item.path, 300),
			url,
		})
	}
	if (!records.length) throw new Error('页面音源目录中没有可用候选')
	const latest = records.reduce((max, item) => Math.max(max, versionDateKey(item.version)), 0)
	let pool = latest ? records.filter(item => versionDateKey(item.version) === latest) : records
	const compat = pool.filter(item => item.version.includes('安卓6兼容'))
	if (compat.length) pool = compat
	const out = []
	const seenNames = new Set()
	for (const item of pool) {
		const name = item.name.replace(/\.js$/i, '')
		if (!name || seenNames.has(name)) continue
		seenNames.add(name)
		out.push({
			key: `lxpage:${item.path || `${item.version}/${item.category}/${item.name}`}`,
			name,
			url: item.url,
			mirror: proxy ? `${proxy}${item.url}` : null,
			homepage: site.homepage || null,
			upstreamStatus: item.category,
			version: item.version,
		})
	}
	return out
}

const fetchBuffer = async (url, timeoutMs, label) => {
	const buffer = await githubClient.fetchDownload(url, timeoutMs, label)
	return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '')
}

const collectReleaseCandidates = async site => {
	const repo = String(site.repo || '').trim()
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('Release 仓库格式无效')
	const release = await githubClient.requestJson(`/repos/${repo}/releases/latest`)
	if (!release || release.draft || release.prerelease) throw new Error('上游最新版本不是正式 Release')
	const assets = Array.isArray(release.assets) ? release.assets : []
	const zips = assets.filter(asset => asset && typeof asset.name === 'string' && /\.zip$/i.test(asset.name) && asset.state !== 'starter')
	if (zips.length !== 1) throw new Error('上游 Release 未提供唯一 ZIP 资产')
	const asset = zips[0]
	const tag = String(release.tag_name || '').trim()
	if (!tag) throw new Error('上游 Release 缺少标签')
	const downloadUrl = normalizeHttpUrl(asset.browser_download_url)
		|| normalizeHttpUrl(`https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`)
	if (!downloadUrl) throw new Error('无法构造 Release 下载地址')
	const buffer = await fetchBuffer(downloadUrl, 60000, '精选音源压缩包')
	return parseReleaseZip(buffer, site)
}

const collectCandidates = async site => {
	if (site.kind === 'release-zip') return collectReleaseCandidates(site)
	if (site.kind === 'cf-status') {
		const url = normalizeHttpUrl(site.url)
		if (!url) throw new Error('精选源站地址无效')
		const buffer = await fetchBuffer(url, 30000, '精选音源状态清单')
		let payload
		try { payload = JSON.parse(buffer.toString('utf8')) }
		catch (error) { throw new Error('状态清单不是有效的 JSON') }
		return parseCfStatus(payload, site)
	}
	if (site.kind === 'readme-remote') {
		const url = normalizeHttpUrl(site.url)
		if (!url) throw new Error('精选源站地址无效')
		const buffer = await fetchBuffer(url, 30000, '精选音源 README')
		return parseReadme(buffer.toString('utf8'), site)
	}
	if (site.kind === 'json-list') {
		const url = normalizeHttpUrl(site.url)
		if (!url) throw new Error('精选源站地址无效')
		const buffer = await fetchBuffer(url, 30000, '精选音源清单')
		let payload
		try { payload = JSON.parse(buffer.toString('utf8')) }
		catch (error) { throw new Error('音源清单不是有效的 JSON') }
		return parseJsonList(payload, site)
	}
	if (site.kind === 'lx-page') {
		const url = normalizeHttpUrl(site.url)
		if (!url) throw new Error('精选源站地址无效')
		const buffer = await fetchBuffer(url, 30000, '精选音源页面')
		return parseLxPage(buffer.toString('utf8'), site)
	}
	throw new Error(`不支持的精选源类型：${site.kind}`)
}

const uniqueCandidates = list => {
	const out = []
	const seenKey = new Set()
	const seenUrl = new Set()
	for (const item of list || []) {
		if (!item || !item.url && !item.content) continue
		const urlKey = normalizeHttpUrl(item.url) || item.url || ''
		const key = item.key || urlKey
		if (seenKey.has(key) || (urlKey && seenUrl.has(urlKey))) continue
		seenKey.add(key)
		if (urlKey) seenUrl.add(urlKey)
		out.push(item)
	}
	return out
}

// ---- 下载、测试、导入 ----

const downloadCandidate = async candidate => {
	if (candidate.content) return Buffer.isBuffer(candidate.content) ? candidate.content : Buffer.from(candidate.content)
	const urls = []
	for (const raw of [candidate.url, candidate.mirror]) {
		const url = normalizeHttpUrl(raw)
		if (url && !urls.includes(url)) urls.push(url)
	}
	if (!urls.length) throw new Error('候选音源缺少有效下载地址')
	const errors = []
	for (const url of urls) {
		try {
			const buffer = await fetchBuffer(url, 25000, '精选音源')
			if (!buffer.length) throw new Error('下载内容为空')
			if (buffer.length > config.admin.maxImportBytes) throw new Error('音源文件体积超过导入上限')
			return buffer
		}
		catch (error) {
			errors.push(messageOf(error))
		}
	}
	throw new Error(errors.join('；') || '音源下载失败')
}

const mapLimit = async (items, limit, worker) => {
	const list = Array.isArray(items) ? items : []
	const results = new Array(list.length)
	if (!list.length) return results
	let cursor = 0
	const width = Math.max(1, Math.min(Number(limit) || 1, list.length))
	await Promise.all(Array.from({ length: width }, async () => {
		for (;;) {
			const index = cursor
			cursor += 1
			if (index >= list.length) return
			results[index] = await worker(list[index], index)
		}
	}))
	return results
}

const sourceHashIndex = () => {
	const index = new Map()
	let list = []
	try { list = sources.entries() } catch (error) { list = [] }
	for (const entry of list) {
		try {
			const hash = sha256(fs.readFileSync(entry.path))
			if (!index.has(hash)) index.set(hash, entry.name)
		}
		catch (error) { swallow('admin/curated-sources.js#2', error) }
	}
	return index
}

const identityName = value => String(value || '').trim().toLowerCase().replace(/\.js$/i, '')
const identityAuthor = value => String(value || '').trim().toLowerCase().split(/[\s/(（:：]/)[0]
const sameSourceIdentity = (left, right) => {
	if (!left || !right) return false
	if (identityName(left.name) !== identityName(right.name)) return false
	return !left.author || !right.author || identityAuthor(left.author) === identityAuthor(right.author)
}

const healthSummary = health => ({
	passed: Number(health && health.passed) || 0,
	degraded: Number(health && health.degraded) || 0,
	total: Number(health && health.total) || 0,
	skipped: Number(health && health.skipped) || 0,
	declared: Number(health && health.declared) || 0,
})

const recordHealth = (name, health, site) => {
	const summary = healthSummary(health)
	const failures = Array.isArray(health && health.results)
		? health.results
			.filter(item => item && !item.ok && !item.skipped)
			.slice(0, 4)
			.map(item => ({
				platform: item.platform,
				platformName: item.platformName || item.platform,
				quality: item.quality,
				error: String(item.error || item.hint || '未返回可播放链接').slice(0, 180),
			}))
		: []
	try {
		sources.recordHealth(name, {
			passed: summary.passed,
			degraded: summary.degraded,
			total: summary.total,
			skipped: summary.skipped,
			declared: summary.declared,
			mode: 'curated',
			keyword: site ? `精选:${site.title}` : null,
			failures,
		})
	}
	catch (error) { swallow('admin/curated-sources.js#3', error) }
	return summary
}

const findOrigin = (origins, siteId, key) => {
	for (const [name, origin] of Object.entries(origins)) {
		if (origin && origin.siteId === siteId && origin.key === key) {
			if (!origin.name) origin.name = name
			return origin
		}
	}
	return null
}

const applyImport = async (ctx, site, item, health) => {
	const { candidate, text, hash, mode } = item
	const header = scriptInfo.parseHeader(text)
	const label = cleanText(header.name || candidate.name || path.basename(fileNameFromUrl(candidate.url), '.js'), 80) || 'source'
	let origin = item.origin && sources.resolveEntry(item.origin.name) ? item.origin : null
	if (origin) {
		const entry = sources.resolveEntry(origin.name)
		const currentHeader = scriptInfo.parseHeader(fs.readFileSync(entry.path, 'utf8'))
		const current = {
			name: currentHeader.name || path.basename(origin.name, '.js'),
			author: currentHeader.author || '',
		}
		const remote = {
			name: header.name || current.name,
			author: header.author || '',
		}
		if (!sameSourceIdentity(current, remote)) {
			throw new Error(`远端脚本身份已变化（本地：${current.name}${current.author ? ' / ' + current.author : ''}；远端：${remote.name}${remote.author ? ' / ' + remote.author : ''}），已跳过覆盖`)
		}
		const duplicate = ctx.hashIndex.get(hash)
		if (duplicate && duplicate !== origin.name) {
			return { type: 'duplicate', name: duplicate, label }
		}
		sourceService.importSource(origin.name, text)
		if (origin.sha && origin.sha !== hash && ctx.hashIndex.get(origin.sha) === origin.name) ctx.hashIndex.delete(origin.sha)
		ctx.hashIndex.set(hash, origin.name)
		Object.assign(origin, {
			siteId: site.id,
			siteTitle: site.title,
			key: candidate.key,
			url: candidate.url || null,
			mirror: candidate.mirror || null,
			path: candidate.path || null,
			sha: hash,
			version: header.version || null,
			label,
			checkedAt: Date.now(),
			updatedAt: Date.now(),
		})
		const summary = recordHealth(origin.name, health, site)
		return { type: 'updated', name: origin.name, label, summary }
	}
	if (item.origin) delete ctx.origins[item.origin.name]
	const superseded = sourceService.supersedeFamily(label, text)
	if (superseded.duplicate) return { type: 'duplicate', name: superseded.duplicate, label }
	for (const moved of superseded.moved || []) delete ctx.origins[moved]
	const savedName = sources.uniqueName(label, text)
	if (!savedName) throw new Error('无法生成音源文件名')
	const saved = sourceService.importSource(savedName, text).name
	ctx.hashIndex.set(hash, saved)
	ctx.origins[saved] = {
		name: saved,
		siteId: site.id,
		siteTitle: site.title,
		key: candidate.key,
		url: candidate.url || null,
		mirror: candidate.mirror || null,
		path: candidate.path || null,
		sha: hash,
		version: header.version || null,
		label,
		importedAt: Date.now(),
		checkedAt: Date.now(),
	}
	const summary = recordHealth(saved, health, site)
	return { type: 'imported', name: saved, label, summary }
}

const emptyCounters = () => ({
	sites: 0,
	candidates: 0,
	tested: 0,
	imported: 0,
	updated: 0,
	unchanged: 0,
	duplicate: 0,
	rejected: 0,
	deferred: 0,
	skipped: 0,
	failed: 0,
})

const progress = {
	running: false,
	phase: 'idle',
	cancelled: false,
	startedAt: 0,
	finishedAt: 0,
	currentSite: null,
	current: null,
	total: 0,
	index: 0,
	counters: emptyCounters(),
	imported: [],
	rejected: [],
	failed: [],
	log: [],
}

const log = message => {
	progress.log.push({ at: Date.now(), message: String(message || '') })
	if (progress.log.length > MAX_LOG) progress.log.splice(0, progress.log.length - MAX_LOG)
}

const resetProgress = total => {
	Object.assign(progress, {
		running: true,
		phase: 'manifest',
		cancelled: false,
		startedAt: Date.now(),
		finishedAt: 0,
		currentSite: null,
		current: null,
		total: Number(total) || 0,
		index: 0,
		counters: emptyCounters(),
		imported: [],
		rejected: [],
		failed: [],
		log: [],
	})
}

const snapshot = () => ({
	running: progress.running,
	phase: progress.phase,
	cancelled: progress.cancelled,
	startedAt: progress.startedAt,
	finishedAt: progress.finishedAt,
	currentSite: progress.currentSite,
	current: progress.current,
	total: progress.total,
	index: progress.index,
	counters: Object.assign({}, progress.counters),
	imported: progress.imported.slice(-40),
	rejected: progress.rejected.slice(-40),
	failed: progress.failed.slice(-40),
	log: progress.log.slice(-40),
})

const syncOneSite = async (site, settings, ctx, testLimit) => {
	const counters = {
		candidates: 0,
		tested: 0,
		imported: 0,
		updated: 0,
		unchanged: 0,
		duplicate: 0,
		rejected: 0,
		deferred: 0,
		skipped: 0,
		failed: 0,
	}
	const startedAt = Date.now()
	progress.phase = 'manifest'
	progress.currentSite = site.title
	progress.current = `${site.title} · 读取清单`
	log(`${site.title}：开始读取精选清单`)
	const rawCandidates = await collectCandidates(site)
	const candidates = uniqueCandidates(rawCandidates)
	counters.candidates = candidates.length
	progress.counters.candidates += candidates.length
	if (!candidates.length) {
		log(`${site.title}：清单里没有可用候选`)
		return { ok: true, at: Date.now(), ms: Date.now() - startedAt, empty: true, ...counters }
	}

	// 下载 + 校验。下载阶段只做 I/O，不修改音源库。
	progress.phase = 'download'
	progress.total = candidates.length
	progress.index = 0
	const downloadConcurrency = Math.max(1, Math.min(4, settings.concurrency + 1))
	const prepared = await mapLimit(candidates, downloadConcurrency, async (candidate, index) => {
		if (progress.cancelled) return { candidate, skipped: true }
		const origin = findOrigin(ctx.origins, site.id, candidate.key)
		if (origin && ctx.disabledNames.has(origin.name)) return { candidate, disabled: true }
		try {
			const buffer = await downloadCandidate(candidate)
			const text = buffer.toString('utf8')
			sources.validateSourceContent(text)
			return {
				candidate,
				buffer,
				text,
				hash: sha256(buffer),
				origin: origin && sources.resolveEntry(origin.name) ? origin : null,
			}
		}
		catch (error) {
			return { candidate, error: messageOf(error) }
		}
		finally {
			progress.index = Math.max(progress.index, index + 1)
		}
	})

	const toTest = []
	let tested = 0
	const scheduledHashes = new Set()
	for (const item of prepared) {
		if (!item) continue
		if (item.skipped) { counters.skipped += 1; progress.counters.skipped += 1; continue }
		if (item.disabled) {
			counters.skipped += 1
			progress.counters.skipped += 1
			log(`${site.title}：${item.candidate.name} 已停用，跳过`)
			continue
		}
		if (item.error) {
			counters.failed += 1
			progress.counters.failed += 1
			progress.failed.push({ site: site.id, title: site.title, name: item.candidate.name, error: item.error })
			log(`${site.title}：${item.candidate.name} 下载或校验失败（${item.error}）`)
			continue
		}
		const { candidate, origin, hash } = item
		if (origin && origin.sha === hash) {
			origin.checkedAt = Date.now()
			counters.unchanged += 1
			progress.counters.unchanged += 1
			continue
		}
		const duplicate = ctx.hashIndex.get(hash) || (scheduledHashes.has(hash) ? '本轮其他候选' : null)
		if (duplicate && (!origin || duplicate !== origin.name)) {
			counters.duplicate += 1
			progress.counters.duplicate += 1
			log(`${site.title}：${candidate.name} 与已有音源 ${duplicate} 内容相同，跳过`)
			continue
		}
		if (tested >= testLimit) {
			counters.deferred += 1
			progress.counters.deferred += 1
			continue
		}
		tested += 1
		scheduledHashes.add(hash)
		toTest.push(Object.assign({}, item, { mode: origin ? 'update' : 'import' }))
	}
	counters.tested = tested
	progress.counters.tested += tested
	if (counters.deferred) log(`${site.title}：本轮达到候选测试上限 ${testLimit}，剩余 ${counters.deferred} 个留到下次同步`)

	if (toTest.length) {
		progress.phase = 'test'
		progress.total = toTest.length
		progress.index = 0
		let testedDone = 0
		const testResults = await mapLimit(toTest, settings.concurrency, async item => {
			if (progress.cancelled) return { item, skipped: true }
			await activity.waitIdle(10000)
			if (progress.cancelled) return { item, skipped: true }
			progress.current = `${site.title} · ${item.candidate.name}`
			try {
				const health = await tester.quickTestText(item.text, {
					name: item.candidate.name,
					totalTimeout: settings.testTimeout,
					loadTimeout: Math.min(12000, Math.max(3000, Math.round(settings.testTimeout / 2))),
				})
				return { item, health }
			}
			catch (error) {
				return { item, error: messageOf(error) }
			}
			finally {
				testedDone += 1
				progress.index = testedDone
			}
		})

		progress.phase = 'import'
		progress.current = `${site.title} · 导入通过项`
		await sourceService.withMutationLock('curated:origins', async () => {
			for (const result of testResults) {
				if (!result) continue
				const item = result.item
				if (result.skipped) { counters.skipped += 1; progress.counters.skipped += 1; continue }
				if (result.error) {
					counters.failed += 1
					progress.counters.failed += 1
					progress.failed.push({ site: site.id, title: site.title, name: item.candidate.name, error: result.error })
					log(`${site.title}：${item.candidate.name} 测试异常（${result.error}）`)
					continue
				}
				const summary = healthSummary(result.health)
				if (summary.passed < 1) {
					counters.rejected += 1
					progress.counters.rejected += 1
					const reason = !summary.total
						? '没有可测平台/音质'
						: `通过 ${summary.passed}/${summary.total}${summary.degraded ? `，降级 ${summary.degraded}` : ''}`
					progress.rejected.push({
						site: site.id,
						title: site.title,
						name: item.candidate.name,
						passed: summary.passed,
						degraded: summary.degraded,
						total: summary.total,
						error: reason,
					})
					log(`${site.title}：${item.candidate.name} 未通过本地测试（${reason}），未导入`)
					continue
				}
				try {
					const applied = await applyImport(ctx, site, item, result.health)
					if (applied.type === 'updated') {
						counters.updated += 1
						progress.counters.updated += 1
						progress.imported.push({
							site: site.id,
							title: site.title,
							name: applied.name,
							label: applied.label,
							action: 'updated',
							passed: applied.summary.passed,
							degraded: applied.summary.degraded,
							total: applied.summary.total,
						})
						log(`${site.title}：${applied.label} 通过并更新（${applied.summary.passed}/${applied.summary.total}）`)
					}
					else if (applied.type === 'duplicate') {
						counters.duplicate += 1
						progress.counters.duplicate += 1
						log(`${site.title}：${applied.label} 与已有音源 ${applied.name} 重复，跳过`)
					}
					else {
						counters.imported += 1
						progress.counters.imported += 1
						progress.imported.push({
							site: site.id,
							title: site.title,
							name: applied.name,
							label: applied.label,
							action: 'imported',
							passed: applied.summary.passed,
							degraded: applied.summary.degraded,
							total: applied.summary.total,
						})
						log(`${site.title}：${applied.label} 通过并导入（${applied.summary.passed}/${applied.summary.total}）`)
					}
				}
				catch (error) {
					counters.failed += 1
					progress.counters.failed += 1
					const message = messageOf(error)
					progress.failed.push({ site: site.id, title: site.title, name: item.candidate.name, error: message })
					log(`${site.title}：${item.candidate.name} 导入失败（${message}）`)
				}
			}
		})
	}
	writeOrigins(ctx.origins)
	const result = { ok: true, at: Date.now(), ms: Date.now() - startedAt, ...counters }
	log(`${site.title}：完成，候选 ${counters.candidates}，导入 ${counters.imported}，更新 ${counters.updated}，未通过 ${counters.rejected}，重复 ${counters.duplicate}，未变 ${counters.unchanged}`)
	return result
}

const recordSiteState = (id, patch) => {
	const cfg = readConfig()
	cfg.siteState[id] = Object.assign({}, cfg.siteState[id] || {}, patch)
	writeConfig(cfg)
}

const summarizeSiteResult = (result, site) => ({
	ok: result.ok !== false,
	at: result.at || Date.now(),
	ms: result.ms || 0,
	candidates: Number(result.candidates) || 0,
	tested: Number(result.tested) || 0,
	imported: Number(result.imported) || 0,
	updated: Number(result.updated) || 0,
	unchanged: Number(result.unchanged) || 0,
	duplicate: Number(result.duplicate) || 0,
	rejected: Number(result.rejected) || 0,
	deferred: Number(result.deferred) || 0,
	skipped: Number(result.skipped) || 0,
	failed: Number(result.failed) || 0,
	error: result.error || null,
	site: site ? site.id : null,
})

const syncUnlocked = async (options = {}) => {
	if (progress.running) throw fail('已有精选源同步任务正在运行', 409)
	const cfg = readConfig()
	const requestedSite = cleanText(options.siteId, 80)
	const sites = allSites(cfg).filter(site => requestedSite ? site.id === requestedSite : site.enabled)
	if (!sites.length) {
		throw fail(requestedSite ? `精选源站不存在：${requestedSite}` : '没有启用的精选源站', requestedSite ? 404 : 400)
	}
	const settings = cfg.settings
	const overrideLimit = Number(options.limit)
	const testLimit = Number.isFinite(overrideLimit) && overrideLimit > 0
		? clampInt(overrideLimit, 1, 200, settings.candidateLimit)
		: settings.candidateLimit
	resetProgress(sites.length)
	const origins = pruneOrigins(readOrigins())
	const disabledNames = disabledNameSet()
	const hashIndex = sourceHashIndex()
	const ctx = { origins, disabledNames, hashIndex }
	for (const site of sites) {
		if (progress.cancelled) break
		try {
			const result = await syncOneSite(site, settings, ctx, testLimit)
			recordSiteState(site.id, { lastSyncAt: result.at || Date.now(), lastResult: summarizeSiteResult(result, site) })
			progress.counters.sites += 1
		}
		catch (error) {
			const message = messageOf(error)
			const at = Date.now()
			progress.counters.failed += 1
			progress.failed.push({ site: site.id, title: site.title, error: message })
			log(`${site.title}：同步失败（${message}）`)
			recordSiteState(site.id, {
				lastSyncAt: at,
				lastResult: summarizeSiteResult({ ok: false, at, error: message }, site),
			})
		}
		writeOrigins(origins)
	}
	progress.running = false
	progress.phase = progress.cancelled ? 'done' : 'done'
	progress.finishedAt = Date.now()
	progress.current = null
	progress.currentSite = null
	const summary = {
		at: progress.finishedAt,
		trigger: options.trigger || 'manual',
		cancelled: Boolean(progress.cancelled),
		ms: progress.finishedAt - progress.startedAt,
		sites: progress.counters.sites,
		candidates: progress.counters.candidates,
		tested: progress.counters.tested,
		imported: progress.counters.imported,
		updated: progress.counters.updated,
		unchanged: progress.counters.unchanged,
		duplicate: progress.counters.duplicate,
		rejected: progress.counters.rejected,
		deferred: progress.counters.deferred,
		skipped: progress.counters.skipped,
		failed: progress.counters.failed,
	}
	const latest = readConfig()
	latest.lastRunAt = summary.at
	latest.lastResult = summary
	writeConfig(latest)
	log(`同步结束：导入 ${summary.imported}，更新 ${summary.updated}，未通过 ${summary.rejected}，失败 ${summary.failed}`)
	return snapshot()
}

const guard = runner => async (...args) => {
	try { return await runner(...args) }
	catch (error) {
		if (progress.running) {
			progress.running = false
			progress.phase = 'error'
			progress.finishedAt = Date.now()
			progress.current = null
			progress.currentSite = null
		}
		throw error
	}
}
const sync = guard(syncUnlocked)

const stop = () => {
	if (!progress.running) return { stopped: false, message: '当前没有运行中的精选源同步' }
	progress.cancelled = true
	log('收到停止指令，当前步骤完成后停止')
	return { stopped: true, message: '正在停止…' }
}
const isRunning = () => Boolean(progress.running)

// ---- 设置、站点管理、定时器 ----

const saveSettings = patch => {
	const cfg = readConfig()
	const input = patch && typeof patch === 'object' ? patch : {}
	const next = Object.assign({}, cfg.settings)
	for (const key of Object.keys(DEFAULT_SETTINGS)) {
		if (input[key] !== undefined) next[key] = input[key]
	}
	cfg.settings = normalizeSettings(next)
	writeConfig(cfg)
	startScheduler()
	return Object.assign({}, cfg.settings)
}

const saveSite = input => {
	const body = input && typeof input === 'object' ? input : {}
	const id = cleanText(body.id, 60)
	const cfg = readConfig()
	if (id && PRESET_BY_ID.has(id)) {
		const current = cfg.overrides[id] || { enabled: true }
		cfg.overrides[id] = { enabled: body.enabled === undefined ? current.enabled !== false : Boolean(body.enabled) }
		writeConfig(cfg)
		return publicSite(findSite(id, cfg), cfg, pruneOrigins(readOrigins()))
	}
	const existingIndex = id ? cfg.customSites.findIndex(site => site.id === id) : -1
	if (existingIndex >= 0) {
		const site = cfg.customSites[existingIndex]
		if (body.enabled !== undefined) site.enabled = Boolean(body.enabled)
		if (body.title !== undefined) {
			const title = cleanText(body.title, 60)
			if (!title) throw fail('请填写站点名称', 400)
			site.title = title
		}
		if (body.kind !== undefined) {
			if (!CUSTOM_KINDS.includes(body.kind)) throw fail('不支持的站点类型', 400)
			site.kind = body.kind
		}
		if (body.url !== undefined) {
			const url = normalizeHttpUrl(body.url)
			if (!url) throw fail('请填写有效的 http(s) 地址', 400)
			site.url = url
		}
		writeConfig(cfg)
		return publicSite(findSite(site.id, cfg), cfg, pruneOrigins(readOrigins()))
	}
	const title = cleanText(body.title, 60)
	if (!title) throw fail('请填写站点名称', 400)
	const url = normalizeHttpUrl(body.url)
	if (!url) throw fail('请填写有效的 http(s) 地址', 400)
	const kind = CUSTOM_KINDS.includes(body.kind) ? body.kind : 'json-list'
	if (cfg.customSites.length >= MAX_CUSTOM_SITES) throw fail(`最多添加 ${MAX_CUSTOM_SITES} 个自定义精选源`, 400)
	const nextId = `custom-${sha256(`${kind}\n${url}`).slice(0, 10)}`
	const duplicate = cfg.customSites.find(site => site.id === nextId)
	if (duplicate) {
		duplicate.title = title
		duplicate.enabled = body.enabled === undefined ? duplicate.enabled : Boolean(body.enabled)
	}
	else {
		cfg.customSites.push({ id: nextId, title, kind, url, enabled: body.enabled !== false })
	}
	writeConfig(cfg)
	return publicSite(findSite(nextId, cfg), cfg, pruneOrigins(readOrigins()))
}

const removeSite = id => {
	const target = cleanText(id, 60)
	const cfg = readConfig()
	if (PRESET_BY_ID.has(target)) throw fail('内置精选源不能删除，可以停用', 400)
	const index = cfg.customSites.findIndex(site => site.id === target)
	if (index < 0) throw fail('精选源不存在', 404)
	cfg.customSites.splice(index, 1)
	delete cfg.siteState[target]
	writeConfig(cfg)
	const origins = pruneOrigins(readOrigins())
	let originsRemoved = 0
	for (const name of Object.keys(origins)) {
		if (origins[name] && origins[name].siteId === target) {
			delete origins[name]
			originsRemoved += 1
		}
	}
	if (originsRemoved) writeOrigins(origins)
	return { removed: true, id: target, originsRemoved }
}

let timer = null
let schedulerStartedAt = 0
const tick = () => {
	if (progress.running) return
	if (schedulerStartedAt && Date.now() - schedulerStartedAt < STARTUP_GRACE_MS) return
	const cfg = readConfig()
	if (!cfg.settings.enabled) return
	if (!allSites(cfg).some(site => site.enabled)) return
	const interval = cfg.settings.intervalHours * 3600 * 1000
	// 首次部署没有历史同步记录时，先等一个完整周期（或等用户手动同步一次），
	// 避免服务刚重启就在后台批量测试大量候选音源，抢占正常播放的额度。
	const last = cfg.lastRunAt || schedulerStartedAt
	if (Date.now() - last < interval) return
	sync({ trigger: 'schedule' }).catch(error => {
		log(`定时同步失败：${messageOf(error)}`)
	})
}
const startScheduler = () => {
	if (timer) return
	schedulerStartedAt = Date.now()
	timer = setInterval(tick, TICK_MS)
	if (timer.unref) timer.unref()
}
const stopScheduler = () => {
	if (timer) clearInterval(timer)
	timer = null
}

const status = () => {
	const cfg = readConfig()
	const origins = pruneOrigins(readOrigins())
	return {
		ok: true,
		settings: cfg.settings,
		nextRunAt: nextRunAt(cfg),
		lastRunAt: cfg.lastRunAt,
		lastResult: cfg.lastResult,
		sites: allSites(cfg).map(site => publicSite(site, cfg, origins)),
		progress: snapshot(),
	}
}

module.exports = {
	PRESETS,
	status,
	sync,
	stop,
	isRunning,
	saveSettings,
	saveSite,
	removeSite,
	startScheduler,
	stopScheduler,
	readOrigins,
	__testing: {
		parseCfStatus,
		parseReadme,
		parseJsonList,
		parseReleaseZip,
		parseLxPage,
		uniqueCandidates,
		normalizeHttpUrl,
		syncOneSite,
	}
}
