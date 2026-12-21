const { swallow } = require('../util/swallow')
'use strict'

// 自动音源检索：定时去 GitHub 找音源仓库 → 分析脚本 → 多线程实测 → 只导入能用的。
//
// 与 github.js 的分工：github.js 只负责“访问 GitHub、下载、分析、写入 origin”；
// 本模块负责“什么时候跑、跑哪些仓库、测试并发、留下什么记录”。这样自动化
// 状态（.github-auto.json）和仓库登记（.github-repos.json）互不污染。
const fs = require('fs')
const path = require('path')
const config = require('../config')
const activity = require('../provider/lx/activity')
const github = require('./github')
const sources = require('./sources')

const TICK_MS = 30 * 1000
const CATCH_UP_MS = 10 * 60 * 1000
const MAX_LOG = 200

const DEFAULTS = {
	enabled: true,
	times: ['03:00'],
	concurrency: 2,
	repoLimit: 10,
	scriptLimit: 6,
	testTimeout: 25000,
	autoImport: true,
	refreshTracked: true,
	minScore: 40,
}

const stateFile = () => path.join(config.sources.dir, '.github-auto.json')

const numberIn = (value, min, max, fallback) => {
	const parsed = Number(value)
	if (!Number.isFinite(parsed)) return fallback
	return Math.min(max, Math.max(min, Math.round(parsed)))
}

const normalizeTimes = input => {
	const list = Array.isArray(input) ? input : String(input || '').split(/[,，\s]+/)
	const out = []
	for (const raw of list) {
		const text = String(raw || '').trim()
		const match = text.match(/^(\d{1,2}):(\d{2})$/)
		if (!match) continue
		const hour = Number(match[1])
		const minute = Number(match[2])
		if (hour > 23 || minute > 59) continue
		const value = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
		if (!out.includes(value)) out.push(value)
	}
	return out.sort()
}

const readState = () => {
	let raw = {}
	try { raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) || {} } catch (error) { raw = {} }
	const times = normalizeTimes(raw.times)
	return {
		enabled: raw.enabled === undefined ? DEFAULTS.enabled : Boolean(raw.enabled),
		times: times.length ? times : DEFAULTS.times.slice(),
		concurrency: numberIn(raw.concurrency, 1, 8, DEFAULTS.concurrency),
		repoLimit: numberIn(raw.repoLimit, 1, 30, DEFAULTS.repoLimit),
		scriptLimit: numberIn(raw.scriptLimit, 1, 12, DEFAULTS.scriptLimit),
		testTimeout: numberIn(raw.testTimeout, 5000, 120000, DEFAULTS.testTimeout),
		autoImport: raw.autoImport === undefined ? DEFAULTS.autoImport : Boolean(raw.autoImport),
		refreshTracked: raw.refreshTracked === undefined ? DEFAULTS.refreshTracked : Boolean(raw.refreshTracked),
		minScore: numberIn(raw.minScore, 0, 200, DEFAULTS.minScore),
		lastRunAt: Number(raw.lastRunAt) || 0,
		lastResult: raw.lastResult || null,
		slots: raw.slots && typeof raw.slots === 'object' ? raw.slots : {},
		repos: raw.repos && typeof raw.repos === 'object' ? raw.repos : {},
	}
}

const writeState = patch => {
	const current = readStateRaw()
	const next = Object.assign(current, patch)
	try {
		fs.mkdirSync(config.sources.dir, { recursive: true })
		fs.writeFileSync(stateFile(), JSON.stringify(next, null, '\t'))
	}
	catch (error) { swallow('admin/github-auto.js#1', error) }
	return next
}

// 写盘用原始对象：readState() 会补齐默认值，回写会把默认值固化，无法区分
// “用户没设过”和“用户显式设成默认值”。
const readStateRaw = () => {
	try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) || {} }
	catch (error) { return {} }
}

const saveSettings = patch => {
	const raw = readStateRaw()
	if (patch.enabled !== undefined) raw.enabled = Boolean(patch.enabled)
	if (patch.times !== undefined) {
		const times = normalizeTimes(patch.times)
		raw.times = times.length ? times : DEFAULTS.times.slice()
	}
	if (patch.concurrency !== undefined) raw.concurrency = numberIn(patch.concurrency, 1, 8, DEFAULTS.concurrency)
	if (patch.repoLimit !== undefined) raw.repoLimit = numberIn(patch.repoLimit, 1, 30, DEFAULTS.repoLimit)
	if (patch.scriptLimit !== undefined) raw.scriptLimit = numberIn(patch.scriptLimit, 1, 12, DEFAULTS.scriptLimit)
	if (patch.testTimeout !== undefined) raw.testTimeout = numberIn(patch.testTimeout, 5000, 120000, DEFAULTS.testTimeout)
	if (patch.autoImport !== undefined) raw.autoImport = Boolean(patch.autoImport)
	if (patch.refreshTracked !== undefined) raw.refreshTracked = Boolean(patch.refreshTracked)
	if (patch.minScore !== undefined) raw.minScore = numberIn(patch.minScore, 0, 200, DEFAULTS.minScore)
	writeState(raw)
	startScheduler()
	return status().settings
}

const mapLimit = async (items, limit, worker) => {
	const list = Array.isArray(items) ? items : []
	const results = new Array(list.length)
	let cursor = 0
	const width = Math.max(1, Math.min(Number(limit) || 1, list.length || 1))
	await Promise.all(Array.from({ length: Math.min(width, Math.max(1, list.length)) }, async () => {
		for (;;) {
			const index = cursor
			cursor += 1
			if (index >= list.length) return
			results[index] = await worker(list[index], index)
		}
	}))
	return results
}

const progress = {
	running: false,
	phase: null,
	cancelled: false,
	startedAt: 0,
	finishedAt: 0,
	current: null,
	total: 0,
	index: 0,
	counters: { repos: 0, scripts: 0, imported: 0, usable: 0, rejected: 0, disabled: 0, updated: 0, unchanged: 0, failed: 0 },
	imported: [],
	rejected: [],
	failed: [],
	log: [],
}

const resetProgress = () => {
	Object.assign(progress, {
		running: true,
		phase: 'discover',
		cancelled: false,
		startedAt: Date.now(),
		finishedAt: 0,
		current: null,
		total: 0,
		index: 0,
		counters: { repos: 0, scripts: 0, imported: 0, usable: 0, rejected: 0, disabled: 0, updated: 0, unchanged: 0, failed: 0 },
		imported: [],
		rejected: [],
		failed: [],
		log: [],
	})
}

const log = message => {
	progress.log.push({ at: Date.now(), message: String(message || '') })
	if (progress.log.length > MAX_LOG) progress.log.splice(0, progress.log.length - MAX_LOG)
}

const snapshot = () => ({
	running: progress.running,
	phase: progress.phase,
	startedAt: progress.startedAt,
	finishedAt: progress.finishedAt,
	current: progress.current,
	total: progress.total,
	index: progress.index,
	counters: Object.assign({}, progress.counters),
	imported: progress.imported.slice(-40),
	rejected: progress.rejected.slice(-40),
	failed: progress.failed.slice(-40),
	log: progress.log.slice(-40),
})

const repoStats = () => readState().repos

const recordRepo = (fullName, patch) => {
	if (!fullName) return
	const raw = readStateRaw()
	raw.repos = raw.repos || {}
	raw.repos[fullName] = Object.assign({ fullName }, raw.repos[fullName] || {}, patch, { at: Date.now() })
	writeState(raw)
}

const repoRows = () => {
	const stats = repoStats()
	return github.repoList().map(item => {
		const extra = stats[item.fullName] || {}
		const analysis = item.analysis || null
		const scripts = analysis && Array.isArray(analysis.items) ? analysis.items.length : 0
		const usableScripts = analysis && Array.isArray(analysis.items)
			? analysis.items.filter(entry => entry.valid && entry.probe && entry.probe.ok).length
			: 0
		return {
			fullName: item.fullName,
			htmlUrl: item.htmlUrl || `https://github.com/${item.fullName}`,
			description: item.description || '',
			stars: item.stars || 0,
			defaultBranch: item.defaultBranch || 'main',
			lastSeenAt: item.lastSeenAt || 0,
			lastAnalyzedAt: item.lastAnalyzedAt || 0,
			lastPullAt: item.lastPullAt || 0,
			originCount: item.originCount || 0,
			sourceNames: item.sourceNames || [],
			scripts,
			usableScripts,
			imported: Number(extra.imported) || 0,
			disabled: Number(extra.disabled) || 0,
			lastScanAt: Number(extra.lastScanAt) || 0,
			lastRefreshAt: Number(extra.lastRefreshAt) || 0,
			lastNote: extra.note || '',
		}
	})
}

const status = () => ({
	settings: (() => {
		const state = readState()
		return {
			enabled: state.enabled,
			times: state.times,
			concurrency: state.concurrency,
			repoLimit: state.repoLimit,
			scriptLimit: state.scriptLimit,
			testTimeout: state.testTimeout,
			autoImport: state.autoImport,
			refreshTracked: state.refreshTracked,
			minScore: state.minScore,
		}
	})(),
	lastRunAt: readState().lastRunAt,
	lastResult: readState().lastResult,
	nextRunAt: nextRunAt(),
	progress: snapshot(),
	repos: repoRows(),
	rate: require('./github-client').rateStatus(),
})

const nextRunAt = () => {
	const state = readState()
	if (!state.enabled || !state.times.length) return 0
	const now = new Date()
	const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
	let best = 0
	for (const time of state.times) {
		const [hour, minute] = time.split(':').map(Number)
		const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0)
		if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1)
		if (!best || target.getTime() < best) best = target.getTime()
	}
	return best
}

// ---- 抓取 + 测试 ----

const originsOfRepo = repo => {
	const origins = github.readOrigins ? github.readOrigins() : {}
	const tracked = new Map()
	for (const name of Object.keys(origins)) {
		const origin = origins[name]
		if (origin && origin.repo === repo) tracked.set(origin.path, name)
	}
	return tracked
}

// 先下载候选脚本，在临时文件里跑真实取链测试；只有至少一个平台/音质
// 精确通过，才调用 importItems 写入音源库。测试失败不会出现在管理台，
// 也不会留下 health/capabilities/quality-ban 记录。
const testCandidate = async (repo, branch, item, settings) => {
	const label = String((item.meta && item.meta.name) || path.basename(item.path, '.js')).trim() || path.basename(item.path, '.js')
	return github.testScript({
		repo,
		branch,
		path: item.path,
		label,
		totalTimeout: settings.testTimeout,
	})
}

const importCandidates = async (repo, branch, candidates, settings) => {
	if (!settings.autoImport || !candidates.length) return []
	progress.phase = 'test'
	progress.total = candidates.length
	progress.index = 0
	const tested = await mapLimit(candidates, settings.concurrency, async item => {
		if (progress.cancelled) return { item, cancelled: true }
		progress.index += 1
		const label = String((item.meta && item.meta.name) || path.basename(item.path, '.js'))
		progress.current = label
		try {
			return { item, tested: await testCandidate(repo, branch, item, settings) }
		}
		catch (error) {
			return { item, error: (error && error.message) || '测试失败' }
		}
	})

	const imported = []
	for (const record of tested) {
		if (progress.cancelled) break
		const item = record.item
		const label = String((item.meta && item.meta.name) || path.basename(item.path, '.js'))
		if (record.cancelled) continue
		if (record.error) {
			progress.counters.failed += 1
			progress.failed.push({ repo, path: item.path, error: `测试失败：${record.error}` })
			log(`${repo}：${label} 测试失败，未导入（${record.error}）`)
			continue
		}
		const result = record.tested
		// 只认真正通过的音质；0/5 或仅“降级 1”都不算通过，宁可少导。
		if (!result || result.passed < 1) {
			const reason = !result || result.total <= 0
				? '没有可测平台/音质'
				: `通过 ${result.passed}/${result.total}${result.degraded ? `，降级 ${result.degraded}` : ''}`
			progress.counters.rejected += 1
			progress.rejected.push({ repo, name: label, passed: result ? result.passed : 0, degraded: result ? result.degraded : 0, total: result ? result.total : 0, error: reason })
			log(`${repo}：${label} 未通过测试（${reason}），未导入`)
			continue
		}
		try {
			const resultImport = await github.importItems({
				repo,
				branch: result.fetched.branch,
				items: [{
					path: item.path,
					label: result.label,
					content: result.fetched.buffer,
					branch: result.fetched.branch,
				}],
				dedupeHash: true,
			})
			for (const entry of resultImport.imported || []) {
				imported.push({ repo, name: entry.name, passed: result.passed, degraded: result.degraded, total: result.total })
				progress.counters.imported += 1
				progress.counters.usable += 1
				progress.imported.push({
					repo,
					name: entry.name,
					passed: result.passed,
					degraded: result.degraded,
					total: result.total,
					usable: true,
				})
				// 预测试没有写盘，导入成功后再把这次真实结果落到该音源名下。
				sources.recordHealth(entry.name, {
					passed: result.passed,
					degraded: result.degraded,
					total: result.total,
					skipped: result.health && result.health.skipped,
					declared: result.health && result.health.declared,
					mode: 'auto-import',
				})
				log(`${repo}：${result.label} 通过并导入（${result.passed}/${result.total}${result.degraded ? `，降级 ${result.degraded}` : ''}）`)
			}
			for (const failure of resultImport.failed || []) {
				if (!String(failure.error || '').includes('完全相同')) {
					progress.counters.failed += 1
					progress.failed.push({ repo, path: item.path, error: failure.error })
				}
			}
		}
		catch (error) {
			progress.counters.failed += 1
			progress.failed.push({ repo, path: item.path, error: (error && error.message) || '导入失败' })
		}
	}
	return imported
}

const candidatesOf = (analysis, settings, tracked) => {
	const items = (analysis && Array.isArray(analysis.items)) ? analysis.items : []
	return items
		.filter(item => item && item.valid && item.probe && item.probe.ok)
		.filter(item => (Number(item.score) || 0) >= settings.minScore)
		.filter(item => !tracked.has(item.path))
		.sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
		.slice(0, Math.max(1, settings.scriptLimit))
}

const scanUnlocked = async () => {
	if (progress.running) {
		const error = new Error('已有检索任务正在运行')
		error.status = 409
		throw error
	}
	resetProgress()
	const settings = readState()
	let discovered = []
	try {
		progress.phase = 'discover'
		progress.current = 'GitHub 搜索'
		log('开始检索 GitHub 音源仓库')
		const found = await github.discover({ limit: settings.repoLimit, refresh: true, autoImport: false })
		discovered = (found && found.items) || []
		log(`检索到 ${discovered.length} 个候选仓库${found && found.cached ? '（命中缓存）' : ''}`)
	}
	catch (error) {
		progress.counters.failed += 1
		progress.failed.push({ repo: '-', error: (error && error.message) || '检索失败' })
		log('检索失败：' + ((error && error.message) || '未知错误'))
	}

	const recorded = github.repoList()
	const targets = []
	const seen = new Set()
	for (const item of discovered) {
		if (!item || !item.fullName || seen.has(item.fullName)) continue
		seen.add(item.fullName)
		targets.push({ fullName: item.fullName, branch: item.defaultBranch || null })
	}
	if (settings.refreshTracked) {
		// 已记录仓库按“最久没查过”排序，每轮最多检查 repoLimit 个，
		// 避免登记的仓库越攒越多、定时任务越跑越久。
		const stats = repoStats()
		const due = recorded
			.filter(item => item && item.fullName && !seen.has(item.fullName) && item.originCount)
			.sort((a, b) => (Number((stats[a.fullName] || {}).lastScanAt) || 0) - (Number((stats[b.fullName] || {}).lastScanAt) || 0))
			.slice(0, settings.repoLimit)
		for (const item of due) {
			seen.add(item.fullName)
			targets.push({ fullName: item.fullName, branch: item.defaultBranch || null })
		}
	}

	progress.phase = 'analyze'
	progress.total = targets.length
	progress.index = 0
	await mapLimit(targets, Math.min(2, settings.concurrency), async target => {
		if (progress.cancelled) return
		// Keep the client's first-track experience ahead of repository analysis.
		await activity.waitIdle(10000)
		if (progress.cancelled) return
		progress.index += 1
		progress.current = target.fullName
		if (progress.cancelled) return
		let analysis = null
		try {
			analysis = await github.analyzeRepo({ repo: target.fullName, branch: target.branch, refresh: true })
			progress.counters.repos += 1
			progress.counters.scripts += (analysis.items || []).length
			recordRepo(target.fullName, { lastScanAt: Date.now() })
		}
		catch (error) {
			progress.counters.failed += 1
			progress.failed.push({ repo: target.fullName, error: (error && error.message) || '分析失败' })
			recordRepo(target.fullName, { note: `分析失败：${(error && error.message) || ''}` })
			return
		}
		const tracked = originsOfRepo(target.fullName)
		const candidates = candidatesOf(analysis, settings, tracked)
		if (!candidates.length) return
		const imported = await importCandidates(target.fullName, analysis.branch, candidates, settings)
		if (imported.length) {
			const before = Number((repoStats()[target.fullName] || {}).imported) || 0
			recordRepo(target.fullName, { imported: before + imported.length })
		}
	})
	// 被刷新过的已跟踪仓库：顺带检查上游是否更新了脚本内容。
	if (settings.refreshTracked && !progress.cancelled) {
		progress.phase = 'refresh'
		const trackedRepos = targets
			.map(item => item.fullName)
			.filter(repo => originsOfRepo(repo).size > 0)
		progress.total = trackedRepos.length
		progress.index = 0
		await mapLimit(trackedRepos, Math.min(2, settings.concurrency), async repo => {
			if (progress.cancelled) return
			await activity.waitIdle(10000)
			if (progress.cancelled) return
			progress.index += 1
			progress.current = repo
			if (progress.cancelled) return
			try {
				const result = await github.pull({ repo, persist: false })
				progress.counters.updated += (result.updated || []).length
				progress.counters.unchanged += Number(result.unchanged) || 0
				recordRepo(repo, { lastRefreshAt: Date.now() })
			}
			catch (error) {
				progress.counters.failed += 1
				progress.failed.push({ repo, error: (error && error.message) || '更新检查失败' })
			}
		})
	}

	progress.phase = 'done'
	progress.running = false
	progress.finishedAt = Date.now()
	progress.current = null
	const result = {
		at: progress.finishedAt,
		source: 'scan',
		repos: progress.counters.repos,
		scripts: progress.counters.scripts,
		imported: progress.counters.imported,
		usable: progress.counters.usable,
		rejected: progress.counters.rejected,
		disabled: progress.counters.disabled,
		updated: progress.counters.updated,
		failed: progress.counters.failed,
		ms: progress.finishedAt - progress.startedAt,
	}
	writeState({ lastRunAt: result.at, lastResult: result })
	log(`完成：通过并导入 ${result.imported} 个，未通过 ${result.rejected} 个`)
	return snapshot()
}

// 批量重新拉取：既检查已跟踪脚本有没有更新，也把仓库里新出现的可用脚本导进来。
const refreshUnlocked = async (repos = []) => {
	if (progress.running) {
		const error = new Error('已有任务正在运行')
		error.status = 409
		throw error
	}
	const settings = readState()
	const list = (Array.isArray(repos) ? repos : [])
		.map(item => (typeof item === 'string' ? item : (item && item.fullName)))
		.map(name => String(name || '').trim())
		.filter(Boolean)
	if (!list.length) {
		const error = new Error('请选择要重新拉取的仓库')
		error.status = 400
		throw error
	}
	resetProgress()
	progress.phase = 'refresh'
	progress.total = list.length
	await mapLimit(list, Math.max(1, Math.min(2, settings.concurrency)), async repo => {
		if (progress.cancelled) return
		await activity.waitIdle(10000)
		if (progress.cancelled) return
		progress.index += 1
		progress.current = repo
		try {
			const result = await github.pull({ repo, persist: false })
			progress.counters.updated += (result.updated || []).length
			progress.counters.unchanged += Number(result.unchanged) || 0
			for (const failure of result.failed || []) {
				progress.counters.failed += 1
				progress.failed.push({ repo, error: failure.error || '拉取失败' })
			}
		}
		catch (error) {
			progress.counters.failed += 1
			progress.failed.push({ repo, error: (error && error.message) || '拉取失败' })
		}
		let analysis = null
		try {
			analysis = await github.analyzeRepo({ repo, refresh: true })
		}
		catch (error) {
			progress.failed.push({ repo, error: (error && error.message) || '分析失败' })
			recordRepo(repo, { lastRefreshAt: Date.now(), note: '分析失败' })
			return
		}
		const tracked = originsOfRepo(repo)
		const candidates = candidatesOf(analysis, settings, tracked)
		if (candidates.length) {
			await importCandidates(repo, analysis.branch, candidates, settings)
		}
		recordRepo(repo, { lastRefreshAt: Date.now(), note: '已重新拉取' })
	})
	progress.phase = 'done'
	progress.running = false
	progress.finishedAt = Date.now()
	progress.current = null
	const result = {
		at: progress.finishedAt,
		source: 'refresh',
		repos: list.length,
		imported: progress.counters.imported,
		usable: progress.counters.usable,
		rejected: progress.counters.rejected,
		disabled: progress.counters.disabled,
		updated: progress.counters.updated,
		unchanged: progress.counters.unchanged,
		failed: progress.counters.failed,
		ms: progress.finishedAt - progress.startedAt,
	}
	writeState({ lastRunAt: result.at, lastResult: result })
	log(`重新拉取完成：${list.length} 个仓库，更新 ${result.updated} 个，通过并导入 ${result.imported} 个，未通过 ${result.rejected} 个`)
	return snapshot()
}

// 包一层兜底：任何未预料的异常都要把 running 复位，否则界面会永远停在“运行中”。
const guard = runner => async (...args) => {
	try { return await runner(...args) }
	catch (error) {
		progress.running = false
		progress.phase = 'error'
		progress.finishedAt = Date.now()
		progress.current = null
		progress.failed.push({ repo: '-', error: (error && error.message) || '任务异常' })
		throw error
	}
}

const scan = guard(scanUnlocked)
const refresh = guard(refreshUnlocked)

const stop = () => {
	if (!progress.running) return { stopped: false, message: '当前没有运行中的任务' }
	progress.cancelled = true
	log('收到停止指令，当前步骤完成后停止')
	return { stopped: true, message: '正在停止…' }
}

const removeRepos = names => {
	const list = (Array.isArray(names) ? names : [names]).filter(Boolean)
	const removed = []
	for (const name of list) {
		try {
			const result = github.removeRepo(name)
			if (result.removed) removed.push(name)
			const raw = readStateRaw()
			if (raw.repos) {
				for (const key of Object.keys(raw.repos)) {
					if (key.toLowerCase() === String(name).toLowerCase()) delete raw.repos[key]
				}
				writeState(raw)
			}
		}
		catch (error) { swallow('admin/github-auto.js#2', error) }
	}
	return { removed: removed.length, names: removed, total: repoRows().length }
}

// ---- 定时器 ----

let timer = null
let schedulerStartedAt = 0
const STARTUP_GRACE_MS = 2 * 60 * 1000

const todayKey = () => {
	const now = new Date()
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

const tick = () => {
	// A restart is not an invitation to start a 5-minute crawl. Give the proxy
	// time to serve the first tracks and let the user finish a quality switch
	// before any scheduled maintenance is allowed to fire.
	if (schedulerStartedAt && Date.now() - schedulerStartedAt < STARTUP_GRACE_MS) return
	const state = readState()
	if (!state.enabled || progress.running) return
	const now = new Date()
	const today = todayKey()
	for (const time of state.times) {
		if (state.slots[time] === today) continue
		const [hour, minute] = time.split(':').map(Number)
		const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0)
		const delta = now.getTime() - target.getTime()
		if (delta < 0 || delta > CATCH_UP_MS) continue
		const raw = readStateRaw()
		raw.slots = raw.slots || {}
		raw.slots[time] = today
		writeState(raw)
		log(`到达定时 ${time}，开始自动检索`)
		scan().catch(error => {
			progress.running = false
			progress.phase = 'error'
			progress.finishedAt = Date.now()
			progress.failed.push({ repo: '-', error: (error && error.message) || '定时检索失败' })
		})
		break
	}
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

module.exports = {
	status,
	scan,
	refresh,
	stop,
	saveSettings,
	removeRepos,
	repoRows,
	startScheduler,
	stopScheduler,
	__testing: {
		normalizeTimes,
		numberIn,
		mapLimit,
		readState,
		writeState,
		readStateRaw,
		tick,
		nextRunAt,
		resetProgress,
		importCandidates,
		testCandidate,
	},
}
