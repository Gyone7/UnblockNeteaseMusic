const fs = require('fs')
const path = require('path')
const config = require('../config')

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
				results: Array.isArray(parsed.results) ? parsed.results.slice(0, MAX_RESULTS) : [],
				done: parsed.done || null,
				error: parsed.error || null,
			}
			return state
		}
	}
	catch (error) {}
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
	catch (error) {}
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
		const key = keyOf(payload)
		const index = current.results.findIndex(item => keyOf(item) === key)
		if (index >= 0) current.results[index] = payload
		else current.results.push(payload)
		if (current.results.length > MAX_RESULTS) current.results = current.results.slice(-MAX_RESULTS)
	}
	else if (event === 'done') {
		current.done = payload || null
		current.running = false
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

const snapshot = () => {
	const current = load()
	return JSON.parse(JSON.stringify(current))
}

module.exports = { begin, record, finish, clear, snapshot, file }
