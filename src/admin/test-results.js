const { swallow } = require('../util/swallow')
const fs = require('fs')
const path = require('path')
const config = require('../config')
const qualityMeta = require('../quality-meta')

// 已下线档位（jyeffect / spatial*）的历史报告行归一到 hires。
const normalizeQuality = quality => qualityMeta.normalizeRetiredQuality(quality)
const normalizeRow = row => {
	if (!row || typeof row !== 'object') return row
	const out = Object.assign({}, row, { quality: normalizeQuality(row.quality) })
	if (out.error) out.error = qualityMeta.normalizeLegacyText(String(out.error))
	if (Array.isArray(out.results)) out.results = out.results.map(normalizeRow)
	if (Array.isArray(out.sources)) {
		out.sources = out.sources.map(source => {
			const ns = Object.assign({}, source)
			if (ns.quality) ns.quality = normalizeQuality(ns.quality)
			if (ns.error) ns.error = qualityMeta.normalizeLegacyText(String(ns.error))
			if (Array.isArray(ns.results)) ns.results = ns.results.map(normalizeRow)
			return ns
		})
	}
	return out
}

const MAX_RESULTS = config.testResults.maxResults
const MAX_SEARCHES = config.testResults.maxSearches
const SAVE_DELAY_MS = config.testResults.saveDelayMs

const dir = () => config.sources.dir
const file = () => config.sources.testResultsFile || path.join(dir(), '.test-results.json')

const empty = () => ({
	version: 1,
	updatedAt: 0,
	running: false,
	plan: null,
	searches: [],
	results: [],
	done: null,
	error: null,
})

let state = null
let saveTimer = null

const load = () => {
	if (state) return state
	try {
		const parsed = JSON.parse(fs.readFileSync(file(), 'utf8'))
		if (parsed && typeof parsed === 'object') {
			state = {
				version: 1,
				updatedAt: Number(parsed.updatedAt) || 0,
				// A persisted true cannot outlive the process that ran the test.
				running: false,
				plan: parsed.plan || null,
				searches: Array.isArray(parsed.searches) ? parsed.searches.slice(0, MAX_SEARCHES) : [],
				results: Array.isArray(parsed.results) ? parsed.results.slice(0, MAX_RESULTS).map(normalizeRow) : [],
				done: parsed.done || null,
				error: parsed.error || null,
			}
			return state
		}
	}
	catch (error) { swallow('admin/test-results.js#1', error) }
	state = empty()
	return state
}

const persistNow = () => {
	if (saveTimer) {
		clearTimeout(saveTimer)
		saveTimer = null
	}
	if (!state) return
	try {
		fs.mkdirSync(dir(), { recursive: true })
		const target = file()
		const temp = target + '.tmp'
		fs.writeFileSync(temp, JSON.stringify(state), 'utf8')
		fs.renameSync(temp, target)
	}
	catch (error) { swallow('admin/test-results.js#2', error) }
}

const schedule = () => {
	if (saveTimer) clearTimeout(saveTimer)
	saveTimer = setTimeout(persistNow, SAVE_DELAY_MS)
	if (saveTimer.unref) saveTimer.unref()
}

const keyOf = result => [
	String((result && result.source) || ''),
	String((result && result.platform) || ''),
	String((result && result.quality) || ''),
].join('\u0000')

const begin = () => {
	state = Object.assign(empty(), {
		updatedAt: Date.now(),
		running: true,
	})
	persistNow()
	return snapshot()
}

const record = (event, payload) => {
	const current = load()
	if (event === 'plan') {
		current.plan = payload || null
		current.running = true
	}
	else if (event === 'search') {
		current.searches.push(payload)
		if (current.searches.length > MAX_SEARCHES) current.searches = current.searches.slice(-MAX_SEARCHES)
	}
	else if (event === 'result') {
		const planFiles = current.plan && Array.isArray(current.plan.sourceFiles)
			? current.plan.sourceFiles.map(file => String(file || ''))
			: null
		// A source removed while a test is still running must not write its late
		// result back into the report.
		if (planFiles && planFiles.length && payload && payload.sourceFile
			&& !planFiles.includes(String(payload.sourceFile))) return
		const key = keyOf(payload)
		const index = current.results.findIndex(item => keyOf(item) === key)
		if (index >= 0) current.results[index] = payload
		else current.results.push(payload)
		if (current.results.length > MAX_RESULTS) current.results = current.results.slice(-MAX_RESULTS)
	}
	else if (event === 'done') {
		// If every source in the plan disappeared, do not resurrect a stale
		// terminal summary for the deleted source.
		if (!current.plan) {
			current.done = null
			current.running = false
		}
		else {
			const planFiles = Array.isArray(current.plan.sourceFiles)
				? current.plan.sourceFiles.map(file => String(file || ''))
				: null
			let nextDone = payload || null
			if (planFiles && nextDone && Array.isArray(nextDone.sources)) {
				const sources = nextDone.sources.filter(item => planFiles.includes(String((item && item.sourceFile) || '')))
				if (sources.length !== nextDone.sources.length) {
					const sum = key => sources.reduce((total, item) => total + (Number(item && item[key]) || 0), 0)
					const total = sum('total')
					const passed = sum('passed')
					const degraded = sum('degraded')
					const skipped = sum('skipped')
					nextDone = Object.assign({}, nextDone, {
						sources,
						total,
						passed,
						degraded,
						skipped,
						failed: Math.max(0, total - passed - degraded),
					})
				}
			}
			current.done = nextDone
			current.running = false
		}
	}
	else if (event === 'error') {
		current.error = payload || { message: 'unknown error' }
		current.running = false
	}
	current.updatedAt = Date.now()
	schedule()
}

const finish = () => {
	const current = load()
	current.running = false
	current.updatedAt = Date.now()
	persistNow()
}

const clear = () => {
	state = Object.assign(empty(), { updatedAt: Date.now() })
	persistNow()
	return snapshot()
}

// A source can disappear or be renamed while its previous test report is still
// on disk. Keep the report consistent with the current source list instead of
// showing rows for a file that no longer exists.
const removeSource = (name, displayName) => {
	const current = load()
	const target = String(name || '')
	const display = String(displayName || target)
	if (!target && !display) return snapshot()
	let changed = false
	if (current.plan) {
		const files = Array.isArray(current.plan.sourceFiles) ? current.plan.sourceFiles : null
		const listed = Array.isArray(current.plan.sources) ? current.plan.sources : []
		if (files && files.length === listed.length) {
			const keep = files.map(file => String(file || '') !== target)
			const nextFiles = files.filter((file, index) => keep[index])
			const nextSources = listed.filter((source, index) => keep[index])
			if (nextFiles.length !== files.length) {
				current.plan = Object.assign({}, current.plan, { sourceFiles: nextFiles, sources: nextSources })
				changed = true
			}
		}
		else if (listed.length) {
			const next = listed.filter(source => String(source || '') !== display && String(source || '') !== target)
			if (next.length !== listed.length) {
				current.plan = Object.assign({}, current.plan, { sources: next })
				changed = true
			}
		}
		if (current.plan && Array.isArray(current.plan.sources) && !current.plan.sources.length) current.plan = null
	}
	const nextResults = current.results.filter(item => {
		const file = String((item && item.sourceFile) || '')
		// Prefer the exact file name; only fall back to the display name for old
		// rows, so two sources sharing one @name cannot delete each other's data.
		if (file) return file !== target
		return String((item && item.source) || '') !== display && String((item && item.source) || '') !== target
	})
	if (nextResults.length !== current.results.length) {
		current.results = nextResults
		changed = true
	}
	if (changed) {
		current.done = null
		current.updatedAt = Date.now()
		persistNow()
	}
	return snapshot()
}

const renameSource = (name, nextName, displayName) => {
	const current = load()
	const from = String(name || '')
	const to = String(nextName || '')
	const display = String(displayName || to)
	if (!from || !to || from === to) return snapshot()
	let changed = false
	if (current.plan) {
		const files = Array.isArray(current.plan.sourceFiles) ? current.plan.sourceFiles : null
		const listed = Array.isArray(current.plan.sources) ? current.plan.sources : null
		if (files) {
			const nextFiles = files.map(file => String(file || '') === from ? to : file)
			if (nextFiles.some((file, index) => file !== files[index])) {
				current.plan = Object.assign({}, current.plan, { sourceFiles: nextFiles })
				if (listed && listed.length === nextFiles.length)
					current.plan.sources = listed.map((source, index) => files[index] === from ? display : source)
				changed = true
			}
		}
	}
	const nextResults = current.results.map(item => {
		if (String((item && item.sourceFile) || '') !== from) return item
		changed = true
		return Object.assign({}, item, { sourceFile: to, source: display })
	})
	if (changed) {
		current.results = nextResults
		current.updatedAt = Date.now()
		persistNow()
	}
	return snapshot()
}

// Drop report rows whose source no longer exists. Older report files did not
// always persist sourceFile, so a row without it is matched by its display name.
const reconcile = validSources => {
	const current = load()
	const validFiles = new Set()
	const validNames = new Set()
	for (const item of validSources || []) {
		if (typeof item === 'string') {
			validFiles.add(item)
			validNames.add(item)
		}
		else if (item) {
			if (item.name) validFiles.add(String(item.name))
			if (item.display) validNames.add(String(item.display))
			if (item.displayName) validNames.add(String(item.displayName))
		}
	}
	let changed = false
	if (current.plan) {
		const files = Array.isArray(current.plan.sourceFiles) ? current.plan.sourceFiles : null
		const listed = Array.isArray(current.plan.sources) ? current.plan.sources : null
		if (files) {
			const keep = files.map(file => validFiles.has(String(file || '')))
			const nextFiles = files.filter((file, index) => keep[index])
			if (nextFiles.length !== files.length) {
				current.plan = Object.assign({}, current.plan, {
					sourceFiles: nextFiles,
					sources: listed && listed.length === files.length
						? listed.filter((source, index) => keep[index])
						: nextFiles,
				})
				changed = true
			}
		}
		else if (listed) {
			const next = listed.filter(source => validNames.has(String(source || '')) || validFiles.has(String(source || '')))
			if (next.length !== listed.length) {
				current.plan = Object.assign({}, current.plan, { sources: next })
				changed = true
			}
		}
		if (current.plan && Array.isArray(current.plan.sources) && !current.plan.sources.length) current.plan = null
	}
	const nextResults = current.results.filter(item => {
		const file = String((item && item.sourceFile) || '')
		if (file) return validFiles.has(file)
		const display = String((item && item.source) || '')
		return display ? validNames.has(display) : false
	})
	if (nextResults.length !== current.results.length) {
		current.results = nextResults
		changed = true
	}
	if (changed) {
		current.done = null
		current.updatedAt = Date.now()
		persistNow()
	}
	return snapshot()
}

const snapshot = () => {
	const current = load()
	return JSON.parse(JSON.stringify(current))
}

module.exports = { begin, record, finish, clear, removeSource, renameSource, reconcile, snapshot, file }
