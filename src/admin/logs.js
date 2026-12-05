const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const config = require('../config')

const DEFAULT_LIMITS = Object.freeze({
	get source() { return config.logs.quotaSource },
	get other() { return config.logs.quotaOther },
})
const LIMIT_BOUNDS = Object.freeze({
	source: { min: 50, max: 2000 },
	other: { min: 20, max: 1000 },
})
const PENDING_TTL = 10 * 60 * 1000
const STALE_PENDING_MS = 60 * 1000
const NOISE_BUCKET_MS = 60 * 1000
const FLUSH_DELAY_MS = 400
const MAX_JOURNAL_BYTES = config.logs.maxBytes
const JOURNAL_KEEP_DAYS = config.logs.keepDays
const RESPONSE_PREVIEW_LIMIT = 12 * 1024
const META_RETRY_MS = 10 * 60 * 1000
const META_CONCURRENCY = 2
const META_QUEUE_MAX = 40
const META_GAP_MS = 60
const REDACTED = '[redacted]'

// High-frequency client polling is aggregated into one record per minute.
// The aggregate keeps the request count and time span, so it still supports
// later analysis without taking hundreds of slots away from source logs.
const NOISE_RULES = [
	{
		key: 'autopay-sign-status',
		label: '自动续费状态轮询',
		bucketMs: NOISE_BUCKET_MS,
		test: value => /^\/api\/autopay\/web\/sign\/status$/i.test(value || ''),
	},
	{
		key: 'play-state-report',
		label: '播放状态上报',
		bucketMs: NOISE_BUCKET_MS,
		test: value => /\/relay\/play\/state$/i.test(value || ''),
	},
	{
		key: 'clock-time',
		label: '时间校准',
		bucketMs: NOISE_BUCKET_MS,
		test: value => /(\/clock\/|\/time$|\/clock$)/i.test(value || ''),
	},
]

const dir = () => config.sources.dir
const journalDir = () => path.join(dir(), '.request-logs')
const legacyFile = () => path.join(dir(), '.request-log.json')
const configFile = () => path.join(dir(), '.request-log-config.json')

let items = null
let flushTimer = null
let sequence = 0
let limits = null
let activeFile = null
let lastCleanupAt = 0
let notifyTimer = null
const dirty = new Set()
const listeners = new Set()

const clamp = (value, min, max, fallback) => {
	const number = Number(value)
	if (!Number.isFinite(number)) return fallback
	return Math.max(min, Math.min(max, Math.round(number)))
}

const normalizeLimits = input => {
	const source = clamp(input && input.source, LIMIT_BOUNDS.source.min, LIMIT_BOUNDS.source.max, DEFAULT_LIMITS.source)
	const other = clamp(input && input.other, LIMIT_BOUNDS.other.min, LIMIT_BOUNDS.other.max, DEFAULT_LIMITS.other)
	return { max: source + other, source, other }
}

const getLimits = () => {
	if (limits) return limits
	try {
		limits = normalizeLimits(JSON.parse(fs.readFileSync(configFile(), 'utf8')))
	}
	catch (error) {
		limits = normalizeLimits(DEFAULT_LIMITS)
	}
	return limits
}

const pad = value => String(value).padStart(2, '0')
const dayStamp = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const journalRank = name => {
	const base = name.replace(/\.jsonl$/, '')
	const match = /^(\d{4}-\d{2}-\d{2})(?:-(\d+))?$/.exec(base)
	return match ? `${match[1]}|${String(Number(match[2] || 0)).padStart(6, '0')}` : base
}
const journalFiles = () => {
	try {
		return fs.readdirSync(journalDir())
		.filter(name => name.endsWith('.jsonl'))
		.sort((a, b) => journalRank(a).localeCompare(journalRank(b)))
		.map(name => path.join(journalDir(), name))
	}
	catch (error) {
		return []
	}
}

const pickJournalPath = () => {
	const today = dayStamp(new Date())
	const files = journalFiles()
	if (activeFile && fs.existsSync(activeFile)) {
		const name = path.basename(activeFile)
		if (name.startsWith(today) && fs.statSync(activeFile).size < MAX_JOURNAL_BYTES) return activeFile
	}
	let target = path.join(journalDir(), today + '.jsonl')
	if (fs.existsSync(target)) {
		if (fs.statSync(target).size < MAX_JOURNAL_BYTES) {
			activeFile = target
			return target
		}
		let index = 1
		do {
			target = path.join(journalDir(), `${today}-${pad(index)}.jsonl`)
			index++
		} while (fs.existsSync(target) && fs.statSync(target).size >= MAX_JOURNAL_BYTES)
	}
	activeFile = target
	return target
}

const cleanupJournals = () => {
	const now = Date.now()
	if (now - lastCleanupAt < 60 * 60 * 1000) return
	lastCleanupAt = now
	const cutoff = now - JOURNAL_KEEP_DAYS * 24 * 60 * 60 * 1000
	for (const file of journalFiles()) {
		if (file === activeFile) continue
		try {
			if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file)
		}
		catch (error) {}
	}
}

const serializeSnapshots = list => list
	.map(record => {
		try { return JSON.stringify({v: 2, rid: record.rid, record}) }
		catch (error) { return null }
	})
	.filter(Boolean)
	.join('\n') + (list.length ? '\n' : '')

const writeSnapshotFile = (target, list) => {
	fs.mkdirSync(journalDir(), {recursive: true})
	const temp = target + '.tmp'
	fs.writeFileSync(temp, serializeSnapshots(list), 'utf8')
	fs.renameSync(temp, target)
}

// A snapshot journal is append-only during normal operation. Each line is the
// latest complete state of one request, not a partial patch, so a crash can
// only lose the current 400ms flush window instead of the whole log file.
const appendSnapshots = list => {
	if (!list.length) return
	fs.mkdirSync(journalDir(), {recursive: true})
	cleanupJournals()
	let target = pickJournalPath()
	if (fs.existsSync(target) && fs.statSync(target).size >= MAX_JOURNAL_BYTES) {
		activeFile = null
		target = pickJournalPath()
	}
	fs.appendFileSync(target, serializeSnapshots(list), 'utf8')
}

const readSnapshots = file => {
	const map = new Map()
	let text = ''
	try { text = fs.readFileSync(file, 'utf8') }
	catch (error) { return map }
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue
		try {
			const entry = JSON.parse(line)
			const record = entry && (entry.record || entry)
			if (record && record.rid) map.set(record.rid, record)
		}
		catch (error) {}
	}
	return map
}

const loadJournal = () => {
	const files = journalFiles()
	if (!files.length) return migrateLegacy()
	const wanted = getLimits().max * 4
	const map = new Map()
	// Newest file first; within a file the last snapshot of a rid wins.
	// Stop once enough recent unique requests have been reconstructed.
	for (let index = files.length - 1; index >= 0; index--) {
		const part = readSnapshots(files[index])
		for (const [rid, record] of part) {
			if (!map.has(rid)) map.set(rid, record)
		}
		if (map.size >= wanted) break
	}
	activeFile = files[files.length - 1]
	return Array.from(map.values())
}

const migrateLegacy = () => {
	const legacy = legacyFile()
	if (!fs.existsSync(legacy)) return []
	try {
		const data = JSON.parse(fs.readFileSync(legacy, 'utf8'))
		const list = Array.isArray(data)
			? data.slice(-getLimits().max * 4).map(normalize).filter(Boolean)
			: []
		trim(list)
		const target = pickJournalPath()
		writeSnapshotFile(target, list)
		activeFile = target
		try { fs.renameSync(legacy, legacy + '.migrated-' + Date.now()) }
		catch (error) {}
		return list
	}
	catch (error) {
		return []
	}
}

const compactJournal = () => {
	const list = read()
	trim(list)
	const target = pickJournalPath()
	writeSnapshotFile(target, list)
	activeFile = target
	for (const file of journalFiles()) {
		if (file === target) continue
		try { fs.unlinkSync(file) }
		catch (error) {}
	}
	dirty.clear()
}

const setLimits = patch => {
	const current = getLimits()
	const next = normalizeLimits({
		source: patch && patch.source != null ? patch.source : current.source,
		other: patch && patch.other != null ? patch.other : current.other,
	})
	fs.mkdirSync(dir(), {recursive: true})
	const target = configFile()
	const temp = target + '.tmp'
	fs.writeFileSync(temp, JSON.stringify(next), 'utf8')
	fs.renameSync(temp, target)
	limits = next
	compactJournal()
	return next
}

const nextRid = () => Date.now().toString(36) + '-' + (++sequence).toString(36)

const weightOf = record => Math.max(1, Number(record && record.count) || 1)
const isPlaybackPath = value => /\/song\/enhance\/(player|download)\/url/i.test(value || '')
const findTrack = require('../provider/find')
const metaPending = new Set()
const metaQueued = new Set()
const metaQueue = []
let metaRunning = 0
let metaTimer = null

const pumpMetaQueue = () => {
	if (metaTimer) return
	metaTimer = setTimeout(() => {
		metaTimer = null
		runMetaQueue()
	}, META_GAP_MS)
	if (metaTimer.unref) metaTimer.unref()
}

const runMetaQueue = () => {
	while (metaRunning < META_CONCURRENCY && metaQueue.length) {
		const rid = metaQueue.shift()
		if (!metaQueued.has(rid)) continue
		metaQueued.delete(rid)
		const record = find(rid)
		if (!record) {
			metaPending.delete(rid)
			continue
		}
		const id = (Array.isArray(record.trackIds) ? record.trackIds : []).find(Boolean)
		if (!id) {
			metaPending.delete(rid)
			continue
		}
		metaRunning++
		findTrack(String(id))
		.then(info => {
			if (!info || !info.name) return
			const singer = (info.artists || [])
				.map(artist => artist && artist.name)
				.filter(Boolean)
				.join('、')
			update(record.rid, {
				name: info.name,
				singer,
				album: (info.album && info.album.name) || '',
				metaSource: 'netease-detail',
			})
		})
		.catch(() => {})
		.then(() => {
			metaPending.delete(rid)
			metaRunning--
			pumpMetaQueue()
		})
	}
}

// Playback responses only contain a song id. Resolve name/singer/album
// asynchronously from the public song-detail endpoint so a direct original
// delivery is still readable instead of showing only "#123456".
const enrichTrack = record => {
	if (!record || record.name || !isPlaybackPath(record.path)) return
	const checked = Number(record.metaCheckedAt) || 0
	if (checked && Date.now() - checked < META_RETRY_MS) return
	if (metaPending.has(record.rid)) return
	const id = (Array.isArray(record.trackIds) ? record.trackIds : []).find(Boolean)
	if (!id) return
	if (metaQueue.length >= META_QUEUE_MAX) return
	record.metaCheckedAt = Date.now()
	metaPending.add(record.rid)
	metaQueued.add(record.rid)
	metaQueue.push(record.rid)
	pumpMetaQueue()
}

const SENSITIVE_KEY = /^(?:access[_-]?token|refresh[_-]?token|token|cookie|authorization|auth|session(?:id)?|csrf|password|secret|api[_-]?key|apikey|uid|userid|phone|mobile|email)$/i
const SENSITIVE_QUERY = /(^|[?&\s])((?:access[_-]?token|refresh[_-]?token|token|cookie|authorization|auth|session(?:id)?|csrf|password|secret|api[_-]?key|apikey|uid|userid|phone|mobile|email)=)([^&\s"'<>]+)/gi
const SENSITIVE_JSON = /("(?:access[_-]?token|refresh[_-]?token|token|cookie|authorization|auth|session(?:id)?|csrf|password|secret|api[_-]?key|apikey|uid|userid|phone|mobile|email)"\s*:\s*)("(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?)/gi
const redactText = value => {
	if (value == null) return value
	return String(value)
		.replace(SENSITIVE_QUERY, '$1$2' + REDACTED)
		.replace(SENSITIVE_JSON, '$1' + REDACTED)
		.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ' + REDACTED)
}
const redactValue = (value, depth = 0, seen) => {
	if (value == null) return value
	if (typeof value === 'string') return redactText(value)
	if (typeof value !== 'object') return value
	if (depth > 8) return '[truncated]'
	const marker = seen || new WeakSet()
	if (marker.has(value)) return '[circular]'
	marker.add(value)
	if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1, marker))
	const result = {}
	for (const key of Object.keys(value)) {
		result[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactValue(value[key], depth + 1, marker)
	}
	return result
}
const redactPreview = value => {
	if (typeof value !== 'string' || !value) return value
	try {
		const parsed = JSON.parse(value)
		const next = JSON.stringify(redactValue(parsed))
		return next === value ? value : next
	}
	catch (error) {
		return redactText(value)
	}
}
const redactMatch = match => {
	if (!match || typeof match !== 'object') return match
	let changed = false
	for (const key of ['error', 'url', 'detail']) {
		if (typeof match[key] === 'string') {
			const next = redactText(match[key])
			if (next !== match[key]) { match[key] = next; changed = true }
		}
	}
	if (Array.isArray(match.tried)) {
		match.tried.forEach(step => {
			if (!step || typeof step !== 'object') return
			for (const key of ['error', 'url', 'detail']) {
				if (typeof step[key] === 'string') {
					const next = redactText(step[key])
					if (next !== step[key]) { step[key] = next; changed = true }
				}
			}
		})
	}
	return changed
}
const limitPreview = (record, changed) => {
	if (typeof record.responsePreview === 'string' && record.responsePreview.length > RESPONSE_PREVIEW_LIMIT) {
		record.responsePreview = record.responsePreview.slice(0, RESPONSE_PREVIEW_LIMIT)
		record.responseTruncated = true
		return true
	}
	return changed
}
const sanitizeRecord = record => {
	if (!record || typeof record !== 'object') return record
	let changed = false
	for (const key of ['query', 'error', 'responsePreview']) {
		if (typeof record[key] === 'string') {
			const next = key === 'responsePreview' ? redactPreview(record[key]) : redactText(record[key])
			if (next !== record[key]) { record[key] = next; changed = true }
		}
	}
	if (record.param && typeof record.param === 'object') {
		const next = redactValue(record.param)
		if (JSON.stringify(next) !== JSON.stringify(record.param)) { record.param = next; changed = true }
	}
	if (Array.isArray(record.matches)) {
		record.matches.forEach(match => { if (redactMatch(match)) changed = true })
	}
	if (limitPreview(record, false)) changed = true
	if (changed) record.redacted = true
	return record
}
const sanitizePatch = patch => {
	if (!patch || typeof patch !== 'object') return patch
	const next = Object.assign({}, patch)
	let changed = false
	for (const key of ['query', 'error', 'responsePreview']) {
		if (typeof next[key] === 'string') {
			const value = key === 'responsePreview' ? redactPreview(next[key]) : redactText(next[key])
			if (value !== next[key]) { next[key] = value; changed = true }
		}
	}
	if (next.param && typeof next.param === 'object') {
		const value = redactValue(next.param)
		if (JSON.stringify(value) !== JSON.stringify(next.param)) { next.param = value; changed = true }
	}
	if (limitPreview(next, false)) changed = true
	if (changed) next.redacted = true
	return next
}

// A request is only a "source" record when the proxy actually called an
// external music source for it. Judging by outcome alone was wrong: a plain
// passthrough request that the client or upstream failed also ends as
// success/failed, and it used to leak into "换源失败" and inflate the source
// quota with traffic that never touched a source at all.
const hasSourceAttempt = record => {
	if (!record) return false
	if (record.source) return true
	const matches = Array.isArray(record.matches) ? record.matches : []
	return matches.some(match => match && (
		match.source
		|| (Array.isArray(match.tried) && match.tried.length > 0)
		|| (Array.isArray(match.triedSources) && match.triedSources.length > 0)
	))
}

const isNoiseRecord = record => Boolean(record && (record.noise || record.kind === 'aggregate'))

const isSourceRecord = record => hasSourceAttempt(record)

// Split a failed request into "tried a source and failed" versus "never reached
// a source" (upstream 4xx/5xx, parse error, client abort) so the log filters
// describe what actually happened.
const failureKind = record => {
	if (!record || (record.outcome || 'pending') !== 'failed') return null
	if (record.kind === 'blocked') return null
	return hasSourceAttempt(record) ? 'source-fail' : 'upstream-fail'
}

const normalize = (record, index) => {
	if (!record || typeof record !== 'object') return null
	record.at = Number(record.at) || Date.now()
	if (!record.rid) record.rid = 'legacy-' + String(record.at || index) + '-' + index
	if (!Number.isFinite(Number(record.count)) || Number(record.count) < 1) record.count = 1
	else record.count = Number(record.count)
	if (!Number.isFinite(Number(record.firstAt))) record.firstAt = record.at
	if (!Number.isFinite(Number(record.lastAt))) record.lastAt = record.at
	if (!Array.isArray(record.matches)) {
		record.matches = []
		// Migrate the first version of the log (one match per record) into a
		// request record with one embedded match.
		if (record.kind === 'request' && record.source) {
			record.matches.push({
				at: record.at,
				source: record.source,
				platform: record.platform || null,
				platformName: record.platformName || null,
				quality: record.quality || null,
				ok: Boolean(record.ok),
				error: record.error || null,
				ms: record.ms || record.durationMs || null,
				attempts: record.attempts || 0,
				tried: Array.isArray(record.tried) ? record.tried : [],
				triedSources: Array.isArray(record.triedSources) ? record.triedSources : [],
				matched: record.matched || null,
				name: record.name || '',
				singer: record.singer || '',
				album: record.album || '',
			})
		}
	}
	if (record.kind === 'aggregate' && !Array.isArray(record.samples)) record.samples = []
	// Older builds captured EAPI bytes as a UTF-8 string, which shows up as
	// control-character garbage in the detail modal. Drop those previews; new
	// responses are decoded to JSON before being stored.
	if (typeof record.responsePreview === 'string') {
		const control = (record.responsePreview.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length
		if (control > Math.max(4, record.responsePreview.length * 0.05)) {
			record.responsePreview = undefined
			record.responseTruncated = false
			record.error = record.error || '旧日志响应正文为密文，已自动隐藏'
		}
	}
	if (!record.outcome) {
		if (record.kind === 'blocked') record.outcome = 'blocked'
		else if (record.matches.some(match => match.ok)) record.outcome = 'success'
		else if (record.matches.length) record.outcome = 'failed'
		else if (record.status >= 200 && record.status < 400) record.outcome = 'direct'
		else record.outcome = 'pending'
	}
	return sanitizeRecord(record)
}

const noiseRule = value => NOISE_RULES.find(rule => rule.test(value)) || null
const aggregateRid = key => 'agg-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)

const createAggregate = (key, rule, bucket, sample) => ({
	at: Number(sample.at) || Date.now(),
	firstAt: Number(sample.at) || Date.now(),
	lastAt: Number(sample.at) || Date.now(),
	rid: aggregateRid(key),
	kind: 'aggregate',
	aggKey: key,
	noise: true,
	noiseLabel: rule.label,
	bucketMs: rule.bucketMs,
	bucketStart: bucket,
	count: 0,
	matches: [],
	samples: [],
	durationSum: 0,
	durationCount: 0,
	durationMs: null,
	durationMinMs: null,
	durationMaxMs: null,
	outcome: sample.outcome || 'direct',
	method: sample.method || '',
	path: sample.path || '',
	urlPath: sample.urlPath || '',
	host: sample.host || '',
	ua: sample.ua || '',
	query: sample.query || '',
	param: sample.param || null,
	bodyBytes: sample.bodyBytes || null,
	status: sample.status || null,
	error: sample.error || null,
})

const mergeAggregate = (target, group) => {
	const times = group.map(record => Number(record.at)).filter(Boolean)
	const durations = group.map(record => Number(record.durationMs)).filter(value => Number.isFinite(value) && value >= 0)
	const first = times.length ? Math.min(...times) : Number(target.firstAt) || Number(target.at) || 0
	const last = times.length ? Math.max(...times) : Number(target.lastAt) || Number(target.at) || 0
	const prevCount = Number(target.count) || 0

	target.firstAt = Math.min(Number(target.firstAt) || first, first)
	target.lastAt = Math.max(Number(target.lastAt) || last, last)
	target.at = target.lastAt
	target.count = prevCount + group.length

	const prevSum = Number(target.durationSum) || (Number(target.durationMs) || 0) * prevCount
	const prevDurationCount = Number(target.durationCount)
		|| (Number(target.durationMs) != null ? prevCount : 0)
	target.durationSum = prevSum + durations.reduce((sum, value) => sum + value, 0)
	target.durationCount = prevDurationCount + durations.length
	target.durationMs = target.durationCount
		? Math.round(target.durationSum / target.durationCount)
		: (target.durationMs != null ? target.durationMs : null)
	if (durations.length) {
		target.durationMinMs = Math.min(Number(target.durationMinMs) || durations[0], ...durations)
		target.durationMaxMs = Math.max(Number(target.durationMaxMs) || durations[0], ...durations)
	}

	const latest = group[group.length - 1]
	;['status', 'error', 'host', 'ua', 'method', 'path', 'urlPath', 'query', 'param', 'bodyBytes', 'outcome'].forEach(key => {
		if (latest[key] !== undefined) target[key] = latest[key]
	})
	target.noise = true
	target.samples = (Array.isArray(target.samples) ? target.samples : [])
		.concat(group.map(record => ({
			at: record.at,
			status: record.status || null,
			durationMs: record.durationMs != null ? record.durationMs : null,
			rid: record.rid || null,
		})))
		.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))
		.slice(-5)
}

const compactNoise = list => {
	const groups = new Map()
	for (const record of list) {
		if (!record || record.kind === 'aggregate') continue
		if ((record.outcome || 'pending') === 'pending') continue
		const rule = noiseRule(record.path || record.urlPath || '')
		if (!rule) continue
		const bucket = Math.floor((Number(record.at) || 0) / rule.bucketMs) * rule.bucketMs
		const key = rule.key + '|' + bucket
		if (!groups.has(key)) groups.set(key, { rule, bucket, records: [] })
		groups.get(key).records.push(record)
	}
	if (!groups.size) return

	const existing = new Map()
	list.forEach(record => {
		if (record.kind === 'aggregate' && record.aggKey) existing.set(record.aggKey, record)
	})

	const remove = new Set()
	groups.forEach((group, key) => {
		let target = existing.get(key)
		if (!target) {
			target = createAggregate(key, group.rule, group.bucket, group.records[0])
			list.push(target)
			existing.set(key, target)
		}
		mergeAggregate(target, group.records)
		group.records.forEach(record => remove.add(record))
	})

	for (let index = list.length - 1; index >= 0; index--) {
		if (remove.has(list[index])) list.splice(index, 1)
	}
}

// Requests normally finish when the response pipeline ends. A client can
// disappear before that, or a proxy request can fail after a log was created;
// those records must not stay "处理中" forever. A short grace period also
// avoids mislabeling a genuinely slow request, while the 10-minute trim below
// remains the hard retention guard.
const sweepPending = list => {
	const now = Date.now()
	let changed = false
	list.forEach(record => {
		if (!record || (record.outcome || 'pending') !== 'pending') return
		const startedAt = Number(record.at) || now
		if (now - startedAt < STALE_PENDING_MS) return
		record.outcome = 'failed'
		record.matchState = 'interrupted'
		record.directReason = 'request-interrupted'
		record.error = record.error || '请求超过 60 秒未收到完整响应，已标记为中断（客户端可能已断开）'
		record.responseAt = record.responseAt || now
		record.durationMs = record.durationMs != null ? record.durationMs : (now - startedAt)
		if (isPlaybackPath(record.path)) record.delivery = 'failed'
		dirty.add(record.rid)
		changed = true
	})
	if (changed) schedule()
	return changed
}

const read = () => {
	if (items) {
		sweepPending(items)
		return items
	}
	try {
		items = loadJournal().slice(-getLimits().max * 4).map(normalize).filter(Boolean)
	}
	catch (error) {
		items = []
	}
	sweepPending(items)
	trim(items)
	return items
}

const flush = () => {
	if (flushTimer) {
		clearTimeout(flushTimer)
		flushTimer = null
	}
	try {
		const list = read()
		trim(list)
		const records = []
		for (const rid of dirty) {
			const record = list.find(item => item.rid === rid)
			if (record) records.push(record)
		}
		if (records.length) appendSnapshots(records)
		dirty.clear()
	}
	catch (error) {
		// Keep dirty entries and retry; a transient disk error must not turn
		// into an unhandled rejection in the proxy request path.
		if (config.logs.debug) console.error('log flush failed', error)
		if (!flushTimer) {
			flushTimer = setTimeout(flush, 1000)
			if (flushTimer.unref) flushTimer.unref()
		}
	}
}

const notify = () => {
	if (notifyTimer) return
	notifyTimer = setTimeout(() => {
		notifyTimer = null
		for (const listener of listeners) {
			try { listener() }
			catch (error) {}
		}
	}, 350)
	if (notifyTimer.unref) notifyTimer.unref()
}

const subscribe = listener => {
	if (typeof listener !== 'function') return () => {}
	listeners.add(listener)
	return () => listeners.delete(listener)
}

// Delayed write keeps a burst of client requests from blocking the event loop
// with one synchronous file write per API call. The journal append is still
// synchronous, but it writes only the changed snapshots, not the whole list.
const schedule = () => {
	notify()
	if (flushTimer) return
	flushTimer = setTimeout(flush, FLUSH_DELAY_MS)
	if (flushTimer.unref) flushTimer.unref()
}

// Source records get a reserved quota so a chatty client endpoint cannot
// evict useful switch-source history. Direct/passthrough traffic keeps the
// remaining slots; stale pending requests are eventually dropped.
const trim = list => {
	compactNoise(list)

	const now = Date.now()
	for (let index = 0; index < list.length;) {
		const record = list[index]
		if ((record.outcome || 'pending') === 'pending'
			&& now - (Number(record.at) || now) > PENDING_TTL) {
			list.splice(index, 1)
			continue
		}
		index++
	}

	list.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))

	let sourceCount = 0
	let otherCount = 0
	list.forEach(record => {
		// Playback lookups are too valuable to be evicted by chatty client
		// endpoints, so they share the reserved source bucket for retention.
		if (isSourceRecord(record) || isPlaybackPath(record.path)) sourceCount++
		else otherCount++
	})

	const { source: sourceLimit, other: otherLimit } = getLimits()
	let overSource = Math.max(0, sourceCount - sourceLimit)
	let overOther = Math.max(0, otherCount - otherLimit)
	for (let index = 0; index < list.length && (overSource > 0 || overOther > 0);) {
		const record = list[index]
		const pendingFresh = (record.outcome || 'pending') === 'pending'
			&& now - (Number(record.at) || now) < PENDING_TTL
		// Never evict an in-flight request before its response updates the record.
		if (pendingFresh) {
			index++
			continue
		}
		if ((isSourceRecord(record) || isPlaybackPath(record.path)) && overSource > 0) {
			list.splice(index, 1)
			dirty.delete(record.rid)
			overSource--
			continue
		}
		if (!(isSourceRecord(record) || isPlaybackPath(record.path)) && overOther > 0) {
			list.splice(index, 1)
			dirty.delete(record.rid)
			overOther--
			continue
		}
		index++
	}
}

const begin = record => {
	const list = read()
	const entry = Object.assign({
		at: Date.now(),
		rid: nextRid(),
		count: 1,
		matches: [],
		outcome: 'pending',
	}, sanitizeRecord(Object.assign({}, record)))
	list.push(entry)
	dirty.add(entry.rid)
	trim(list)
	schedule()
	return entry
}

const find = rid => read().find(record => record.rid === rid) || null

const update = (rid, patch) => {
	const record = find(rid)
	if (!record) return null
	Object.assign(record, sanitizePatch(patch))
	dirty.add(record.rid)
	schedule()
	return record
}

const appendMatch = (rid, match) => {
	const record = find(rid)
	if (!record) return null
	const wrapper = sanitizeRecord({matches: [Object.assign({ at: Date.now() }, match)]})
	const safe = wrapper.matches[0]
	if (wrapper.redacted || safe.redacted) record.redacted = true
	record.matches.push(safe)
	// The request may still be in flight; finish() gives the final status.
	record.outcome = record.matches.some(item => item.ok) ? 'success' : 'failed'
	dirty.add(record.rid)
	trim(read())
	schedule()
	return record
}

const finish = (rid, patch) => {
	const record = find(rid)
	if (!record) return null
	const originDegraded = record.delivery === 'origin-degraded'
	Object.assign(record, sanitizePatch(patch))
	if (originDegraded || record.delivery === 'origin-degraded') {
		// 换源失败后回退到网易原曲：客户端有可播地址，不应算换源失败。
		record.outcome = 'direct'
		record.matchState = 'not-needed'
		record.directReason = record.directReason || 'quality-degraded'
	}
	else if (record.kind === 'blocked') {
		record.outcome = 'blocked'
		record.matchState = 'blocked'
	}
	else if (record.matches.some(match => match.ok)) {
		record.outcome = 'success'
		record.matchState = 'matched'
		record.error = null
	}
	else if (record.matches.length) {
		record.outcome = 'failed'
		record.matchState = 'failed'
	}
	else if (record.matchState === 'matching') {
		record.outcome = 'failed'
		record.matchState = 'match-error'
		record.directReason = record.directReason || 'match-error'
	}
	else if (['match-error', 'no-data', 'parse-error'].includes(record.matchState)) {
		record.outcome = 'failed'
	}
	else if (record.error) {
		record.outcome = 'failed'
		record.matchState = record.matchState && record.matchState !== 'pending'
			? record.matchState
			: 'interrupted'
		record.directReason = record.directReason || 'request-interrupted'
	}
	else if (record.status >= 200 && record.status < 400) {
		record.outcome = 'direct'
		if (!record.matchState) {
			record.matchState = isPlaybackPath(record.path) ? 'not-needed' : 'not-applicable'
		}
		if (!record.directReason) {
			record.directReason = isPlaybackPath(record.path) ? 'playable' : 'non-playback'
		}
	}
	else if (record.status) {
		record.outcome = 'failed'
		record.matchState = 'failed'
	}
	if (!record.delivery || record.delivery === 'pending') {
		if (!isPlaybackPath(record.path)) record.delivery = null
		else if (record.outcome === 'success') record.delivery = 'source'
		else if (record.outcome === 'direct') record.delivery = 'origin'
		else if (record.outcome === 'failed') record.delivery = 'failed'
	}
	dirty.add(record.rid)
	trim(read())
	schedule()
	enrichTrack(record)
	return record
}

const errorInfo = record => {
	const error = String(record && record.error || '')
	const state = record && record.matchState
	// 换源未命中但网易原曲仍可播放：这是“降级成功”，不是错误，
	// 否则日志错误分组会把正常回退统计成转发异常。
	if (record && (record.delivery === 'origin-degraded' || record.directReason === 'quality-degraded')) return null
	if (state === 'interrupted') return {key: 'interrupted', label: '请求中断'}
	if (state === 'parse-error') return {key: 'parse', label: '响应解析失败'}
	if (record && Number(record.status) >= 500) return {key: 'upstream-5xx', label: '上游 5xx'}
	if (record && Number(record.status) >= 400) return {key: 'upstream-4xx', label: '上游 4xx'}
	if (/超时|timeout/i.test(error)) {
		return hasSourceAttempt(record)
			? {key: 'timeout', label: '音源超时'}
			: {key: 'request-timeout', label: '请求超时'}
	}
	if (/探测|probe|格式不符|音质不符|不可用|invalid/i.test(error)) return {key: 'probe', label: '直链探测异常'}
	if (state === 'no-data') return {key: 'no-data', label: '响应无歌曲数据'}
	if (state === 'match-error') return {key: 'match', label: '未拿到可用歌曲信息'}
	if (error) {
		return hasSourceAttempt(record)
			? {key: 'source-error', label: '音源错误'}
			: {key: 'forward-error', label: '转发异常'}
	}
	if (record && record.outcome === 'failed') return {key: 'other', label: '其他失败'}
	return null
}

const summarize = record => {
	const matches = record.matches || []
	const firstOk = matches.find(match => match.ok) || matches[matches.length - 1] || null
	const outcome = record.outcome || 'pending'
	const playback = isPlaybackPath(record.path)
	const attemptedSources = []
	const attemptedSteps = []
	matches.forEach(match => {
		const sources = Array.isArray(match.triedSources) ? match.triedSources : []
		sources.forEach(source => {
			if (source && !attemptedSources.includes(source)) attemptedSources.push(source)
		})
		const tried = Array.isArray(match.tried) ? match.tried : []
		tried.forEach(step => {
			attemptedSteps.push(step)
			if (step && step.source && !attemptedSources.includes(step.source)) attemptedSources.push(step.source)
		})
	})
	let matchState = record.matchState
	if (!matchState) {
		if (outcome === 'success') matchState = 'matched'
		else if (outcome === 'failed') matchState = 'failed'
		else if (outcome === 'blocked') matchState = 'blocked'
		else if (outcome === 'direct') matchState = playback ? 'not-needed' : 'not-applicable'
		else matchState = 'pending'
	}
	const directReason = record.directReason
		|| (outcome === 'direct' ? (playback ? 'playable' : 'non-playback') : null)
	const delivery = record.delivery
		|| (outcome === 'success' ? 'source'
			: playback && outcome === 'direct' ? 'origin'
				: playback && outcome === 'failed' ? 'failed' : null)
	const tried = firstOk && Array.isArray(firstOk.tried)
		? firstOk.tried.map(step => ({source: step.source, platform: step.platform, quality: step.quality, ok: step.ok}))
		: []
	const triedSources = firstOk && Array.isArray(firstOk.triedSources) ? firstOk.triedSources : []
	const info = outcome === 'failed' ? errorInfo(record) : null
	return {
		rid: record.rid,
		at: record.at,
		firstAt: record.firstAt || record.at,
		lastAt: record.lastAt || record.at,
		count: weightOf(record),
		aggregated: record.kind === 'aggregate',
		noiseLabel: record.noiseLabel || null,
		directKind: outcome === 'direct' ? (playback ? 'playback' : 'passthrough') : null,
		directReason,
		delivery,
		matchState,
		kind: record.kind || 'request',
		method: record.method || '',
		path: record.path || '',
		urlPath: record.urlPath || '',
		host: record.host || '',
		ua: record.ua || '',
		status: record.status || null,
		outcome,
		failureSide: failureKind(record) === 'upstream-fail' ? 'upstream' : (failureKind(record) === 'source-fail' ? 'source' : null),
		sourceAttempted: hasSourceAttempt(record),
		durationMs: record.durationMs != null ? record.durationMs : null,
		durationMinMs: record.durationMinMs != null ? record.durationMinMs : null,
		durationMaxMs: record.durationMaxMs != null ? record.durationMaxMs : null,
		error: outcome === 'success' ? null : (record.error || null),
		errorKey: info && info.key || null,
		errorLabel: info && info.label || null,
		redacted: Boolean(record.redacted),
		trackIds: Array.isArray(record.trackIds) ? record.trackIds.slice(0, 20) : [],
		source: firstOk ? firstOk.source : null,
		sourceOk: Boolean(firstOk),
		attemptedSource: attemptedSources[0] || null,
		attemptedSources,
		sourceAttempts: attemptedSteps.length,
		platform: firstOk ? firstOk.platform : null,
		platformName: firstOk ? firstOk.platformName : null,
		quality: firstOk ? firstOk.quality : null,
		// 透传 provider 标注的"请求档位 vs 实际交付档位"降级标记，
		// 让管理台能区分"精确交付"与"静默降级到低档"。
		degraded: Boolean(firstOk && firstOk.degraded),
		requestedQuality: firstOk ? (firstOk.requestedQuality || null) : null,
		requestedLevel: record.param && record.param.level
			? String(record.param.level).toLowerCase()
			: null,
		// 旧版 PC 客户端把“超清母带 (Master)”也发成 level=lossless，代理只能靠
		// LX_UPGRADE_LOSSLESS_TO_MASTER 兼容取母带。把这条兼容标记透出，
		// 管理台才能区分“客户端真要 lossless”与“界面选 Master、请求却是 lossless”。
		masterCompat: Boolean(
			config.switch.upgradeLosslessToMaster
			&& record.param
			&& String(record.param.level || '').toLowerCase() === 'lossless'
			&& firstOk
			&& String(firstOk.requestedQuality || '').toLowerCase() === 'master'
		),
		requestedEncodeType: record.param && record.param.encodeType
			? String(record.param.encodeType).toLowerCase()
			: null,
		attempts: firstOk ? Math.max(Number(firstOk.attempts) || 0, attemptedSteps.length) : attemptedSteps.length,
		cached: Boolean(firstOk && firstOk.cached),
		tried,
		triedSources,
		matched: firstOk ? firstOk.matched : null,
		name: (firstOk && firstOk.name) || record.name || '',
		singer: (firstOk && firstOk.singer) || record.singer || '',
		album: (firstOk && firstOk.album) || record.album || '',
		metaSource: record.metaSource
			|| (playback && !firstOk && record.name ? 'netease-detail' : null),
		matchCount: matches.length,
	}
}

const FILTERS = ['all', 'source', 'success', 'failed', 'upstream', 'blocked', 'direct', 'playback', 'noise', 'pending']
const PAGE_SIZE = 20

const matchesFilter = (record, filter) => {
	const outcome = record.outcome || 'pending'
	if (filter === 'all') return true
	if (filter === 'source') return isSourceRecord(record)
	if (filter === 'playback') return isPlaybackPath(record.path)
	if (filter === 'noise') return isNoiseRecord(record)
	// "换源失败" must mean a source was really tried; everything else that
	// failed belongs to "上游失败".
	if (filter === 'failed') return failureKind(record) === 'source-fail'
	if (filter === 'upstream') return failureKind(record) === 'upstream-fail'
	if (filter === 'success') return outcome === 'success'
	if (filter === 'direct') return outcome === 'direct' && !isNoiseRecord(record)
	return outcome === filter
}

const timeBounds = options => {
	let from = Number(options && options.from)
	let to = Number(options && options.to)
	from = Number.isFinite(from) && from > 0 ? from : null
	to = Number.isFinite(to) && to > 0 ? to : null
	if (from != null && to != null && from > to) [from, to] = [to, from]
	return { from, to }
}

const inTimeRange = (record, from, to) => {
	const at = Number(record && record.at) || 0
	if (from != null && at < from) return false
	if (to != null && at > to) return false
	return true
}

const normalizeOptions = options => {
	const source = options && options.source != null ? String(options.source).trim() : ''
	const platform = options && options.platform != null ? String(options.platform).trim() : ''
	const quality = options && options.quality != null ? String(options.quality).trim() : ''
	const error = options && options.error != null ? String(options.error).trim() : ''
	const q = options && options.q != null ? String(options.q).trim().toLowerCase().slice(0, 160) : ''
	const filter = FILTERS.includes(options && options.filter) ? options.filter : 'all'
	const { from, to } = timeBounds(options)
	return {
		filter, q,
		source: source.slice(0, 180),
		platform: platform.slice(0, 20),
		quality: quality.slice(0, 30),
		error: error.slice(0, 40),
		from, to,
	}
}

const sourceNamesOf = record => {
	const names = [record.source]
	for (const match of (Array.isArray(record.matches) ? record.matches : [])) {
		if (match.source) names.push(match.source)
		for (const source of (Array.isArray(match.triedSources) ? match.triedSources : [])) names.push(source)
		for (const step of (Array.isArray(match.tried) ? match.tried : [])) if (step && step.source) names.push(step.source)
	}
	return [...new Set(names.filter(Boolean))]
}
const platformsOf = record => {
	const result = [record.platform]
	for (const match of (Array.isArray(record.matches) ? record.matches : [])) {
		if (match.platform) result.push(match.platform)
		for (const step of (Array.isArray(match.tried) ? match.tried : [])) if (step && step.platform) result.push(step.platform)
	}
	return [...new Set(result.filter(Boolean))]
}
const qualitiesOf = record => {
	const result = [record.quality]
	for (const match of (Array.isArray(record.matches) ? record.matches : [])) {
		if (match.quality) result.push(match.quality)
		for (const step of (Array.isArray(match.tried) ? match.tried : [])) if (step && step.quality) result.push(step.quality)
	}
	return [...new Set(result.filter(Boolean))]
}
const searchText = record => {
	const parts = [
		record.name, record.singer, record.album, record.source, record.platform, record.platformName,
		record.quality, record.error, record.rid, record.path, record.urlPath, record.host, record.ua,
		record.noiseLabel, record.param ? JSON.stringify(record.param) : '',
	]
	for (const match of (Array.isArray(record.matches) ? record.matches : [])) {
		parts.push(match.source, match.platform, match.platformName, match.quality, match.error)
		if (match.matched) parts.push(match.matched.name, match.matched.singer, match.matched.albumName)
		for (const source of (Array.isArray(match.triedSources) ? match.triedSources : [])) parts.push(source)
		for (const step of (Array.isArray(match.tried) ? match.tried : [])) {
			parts.push(step && step.source, step && step.platform, step && step.quality, step && step.error)
		}
	}
	return parts.filter(Boolean).join(' ').toLowerCase()
}
const recordMatchesOptions = (record, options) => {
	if (!inTimeRange(record, options.from, options.to)) return false
	if (options.q && !searchText(record).includes(options.q)) return false
	if (options.source && !sourceNamesOf(record).includes(options.source)) return false
	if (options.platform && !platformsOf(record).includes(options.platform)) return false
	if (options.quality && !qualitiesOf(record).includes(options.quality)) return false
	if (options.error) {
		const info = errorInfo(record)
		if (!info || info.key !== options.error) return false
	}
	return true
}
const filteredRecords = (options, includeOutcome = true) => {
	const opts = normalizeOptions(options)
	return read()
		.filter(record => recordMatchesOptions(record, opts))
		.filter(record => !includeOutcome || matchesFilter(record, opts.filter))
}

const counted = options => {
	const opts = normalizeOptions(options)
	const counts = { all: 0, source: 0, success: 0, failed: 0, upstream: 0, direct: 0, blocked: 0, playback: 0, noise: 0, pending: 0 }
	read().forEach(record => {
		if (!recordMatchesOptions(record, opts)) return
		const weight = weightOf(record)
		counts.all += weight
		const outcome = record.outcome || 'pending'
		const fail = failureKind(record)
		if (outcome === 'success') counts.success += weight
		else if (fail === 'source-fail') counts.failed += weight
		else if (fail === 'upstream-fail') counts.upstream += weight
		else if (outcome === 'direct') { if (!isNoiseRecord(record)) counts.direct += weight }
		else if (outcome === 'blocked') counts.blocked += weight
		else if (outcome === 'pending') counts.pending += weight
		if (isSourceRecord(record)) counts.source += weight
		if (isPlaybackPath(record.path)) counts.playback += weight
		if (isNoiseRecord(record)) counts.noise += weight
	})
	return counts
}

const paged = (options = {}) => {
	const opts = normalizeOptions(options)
	const pageSize = Math.max(1, Math.min(Number(options.pageSize) || PAGE_SIZE, 100))
	const requestedPage = Math.max(1, Number(options.page) || 1)
	const filtered = filteredRecords(opts, true)
		.slice()
		.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
	const total = filtered.length
	const events = filtered.reduce((sum, record) => sum + weightOf(record), 0)
	const aggregated = filtered.filter(record => record.kind === 'aggregate').length
	const pages = Math.max(1, Math.ceil(total / pageSize))
	const page = Math.min(requestedPage, pages)
	const pageItems = filtered.slice((page - 1) * pageSize, page * pageSize)
	pageItems.forEach(enrichTrack)
	return {
		items: pageItems.map(summarize),
		total,
		events,
		aggregated,
		page,
		pageSize,
		pages,
		filter: opts.filter,
	}
}

const percentile = (values, ratio) => {
	if (!values.length) return null
	const index = Math.max(0, Math.min(values.length - 1, Math.ceil(values.length * ratio) - 1))
	return values[index]
}
const durationStats = records => {
	const values = records
		.map(record => Number(record.durationMs))
		.filter(value => Number.isFinite(value) && value >= 0)
		.sort((a, b) => a - b)
	if (!values.length) return { count: 0, avgMs: null, p50Ms: null, p95Ms: null, p99Ms: null }
	const sum = values.reduce((total, value) => total + value, 0)
	return {
		count: values.length,
		avgMs: Math.round(sum / values.length),
		p50Ms: percentile(values, .5),
		p95Ms: percentile(values, .95),
		p99Ms: percentile(values, .99),
	}
}
const timeSeries = (records, endAt) => {
	const bucketMs = 60 * 1000
	const count = 30
	const end = Math.floor(Number(endAt || Date.now()) / bucketMs) * bucketMs
	const buckets = Array.from({length: count}, (_, index) => ({
		at: end - (count - index - 1) * bucketMs,
		all: 0,
		success: 0,
		failed: 0,
	}))
	for (const record of records) {
		const at = Number(record.at) || 0
		const index = Math.floor((at - buckets[0].at) / bucketMs)
		if (index < 0 || index >= buckets.length) continue
		const weight = weightOf(record)
		buckets[index].all += weight
		const outcome = record.outcome || 'pending'
		if (outcome === 'success') buckets[index].success += weight
		else if (outcome === 'failed') buckets[index].failed += weight
	}
	return buckets
}
const summary = options => {
	const opts = normalizeOptions(options)
	const all = filteredRecords(opts, false)
	const counts = { success: 0, failed: 0, upstream: 0, direct: 0, blocked: 0, pending: 0 }
	let events = 0
	let aggregated = 0
	let source = 0
	let playback = 0
	let playbackDirect = 0
	let playbackSuccess = 0
	let playbackFailed = 0
	let playbackBlocked = 0
	const errorGroups = new Map()
	const sourceGroups = new Map()
	all.forEach(record => {
		const weight = weightOf(record)
		const outcome = record.outcome || 'pending'
		const fail = failureKind(record)
		events += weight
		if (record.kind === 'aggregate') aggregated++
		if (isSourceRecord(record)) source += weight
		if (outcome === 'success') counts.success += weight
		else if (fail === 'source-fail') counts.failed += weight
		else if (fail === 'upstream-fail') counts.upstream += weight
		else if (outcome === 'direct') { if (!isNoiseRecord(record)) counts.direct += weight }
		else if (outcome === 'blocked') counts.blocked += weight
		else if (outcome === 'pending') counts.pending += weight
		if (isPlaybackPath(record.path)) {
			playback += weight
			if (outcome === 'direct') playbackDirect += weight
			else if (outcome === 'success') playbackSuccess += weight
			else if (outcome === 'failed') playbackFailed += weight
			else if (outcome === 'blocked') playbackBlocked += weight
		}
		const info = errorInfo(record)
		if (info) {
			const group = errorGroups.get(info.key) || {key: info.key, label: info.label, count: 0, lastAt: 0}
			group.count += weight
			group.lastAt = Math.max(group.lastAt, Number(record.at) || 0)
			errorGroups.set(info.key, group)
		}
		const sourceName = record.source || sourceNamesOf(record)[0]
		if (sourceName) {
			const group = sourceGroups.get(sourceName) || {name: sourceName, total: 0, success: 0, failed: 0, durationSum: 0, durationCount: 0}
			group.total += weight
			if (outcome === 'success') group.success += weight
			else if (outcome === 'failed') group.failed += weight
			if (Number.isFinite(Number(record.durationMs))) {
				group.durationSum += Number(record.durationMs)
				group.durationCount++
			}
			sourceGroups.set(sourceName, group)
		}
	})
	const duration = durationStats(all)
	const errorList = [...errorGroups.values()].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt).slice(0, 10)
	const sourceList = [...sourceGroups.values()]
		.sort((a, b) => b.failed - a.failed || b.total - a.total)
		.slice(0, 10)
		.map(group => ({
			name: group.name,
			total: group.total,
			success: group.success,
			failed: group.failed,
			rate: group.total ? group.success / group.total : 0,
			avgMs: group.durationCount ? Math.round(group.durationSum / group.durationCount) : null,
		}))
	return Object.assign({
		total: all.length,
		events,
		aggregated,
		source,
		playback,
		playbackDirect,
		playbackSuccess,
		playbackFailed,
		playbackBlocked,
		lastAt: all.length ? all.reduce((latest, record) => Math.max(latest, Number(record.at) || 0), 0) : null,
	}, counts, {
		performance: duration,
		errorGroups: errorList,
		sourceStats: sourceList,
		timeseries: timeSeries(all, opts.to || Date.now()),
		// Only requests that really tried a source are the denominator, and only
		// source-side failures the numerator.
		failureRate: source ? counts.failed / source : 0,
	})
}

const facets = options => {
	const opts = normalizeOptions(options)
	const scope = Object.assign({}, opts, {source: '', platform: '', quality: '', error: ''})
	const records = read().filter(record => recordMatchesOptions(record, scope))
	const sources = new Set()
	const platforms = new Map()
	const qualities = new Set()
	const errors = new Map()
	const allErrors = new Map()
	records.forEach(record => {
		sourceNamesOf(record).forEach(name => sources.add(name))
		platformsOf(record).forEach(code => {
			if (!platforms.has(code)) platforms.set(code, record.platformName || record.platform || code)
		})
		qualitiesOf(record).forEach(quality => qualities.add(quality))
		const info = errorInfo(record)
		if (info) {
			errors.set(info.key, info.label)
			allErrors.set(info.key, info.label)
		}
	})
	return {
		sources: [...sources].sort().slice(0, 50).map(value => ({value, label: value})),
		platforms: [...platforms.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 12).map(([value, label]) => ({value, label})),
		qualities: [...qualities].sort().slice(0, 30).map(value => ({value, label: value})),
		errors: [...errors.entries()].map(([value, label]) => ({value, label})),
		allErrors: [...allErrors.entries()].map(([value, label]) => ({value, label})),
	}
}

const detail = rid => {
	const record = find(rid)
	if (!record) return null
	// Keep the raw attempt/sample arrays, but add the normalized fields used by
	// the detail modal (delivery, source, meta source, track ids).
	return Object.assign({}, record, summarize(record))
}

const summarizeForExport = record => {
	const item = summarize(record)
	return item
}
// CSV injection guard: a cell starting with = + - @ or a tab/carriage return
// can be evaluated as a formula when the export is opened in a spreadsheet.
// Prefix those cells with a single quote so every field stays inert data.
const csvCell = value => {
	const text = String(value == null ? '' : value)
	const guarded = /^[=+\-@\t\r]/.test(text) ? "'" + text : text
	return `"${guarded.replace(/"/g, '""')}"`
}
const exportData = (options = {}, format = 'json') => {
	const opts = normalizeOptions(options)
	const records = filteredRecords(opts, true).slice().sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))
	const entries = records.map(summarizeForExport)
	const stamp = new Date()
	const filename = `lx-logs-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`
	if (String(format).toLowerCase() === 'csv') {
		const headers = ['time', 'rid', 'method', 'path', 'status', 'outcome', 'matchState', 'delivery', 'source', 'platform', 'quality', 'name', 'singer', 'album', 'durationMs', 'errorKey', 'error']
		const lines = [headers.map(csvCell).join(',')]
		entries.forEach(item => {
			lines.push([
				new Date(Number(item.at) || 0).toISOString(),
				item.rid, item.method, item.path, item.status || '', item.outcome, item.matchState || '',
				item.delivery || '', item.source || '', item.platform || '', item.quality || '',
				item.name, item.singer, item.album, item.durationMs == null ? '' : item.durationMs,
				item.errorKey || '', item.error || '',
			].map(csvCell).join(','))
		})
		return {
			contentType: 'text/csv; charset=utf-8',
			filename: filename + '.csv',
			body: '\uFEFF' + lines.join('\n'),
		}
	}
	return {
		contentType: 'application/json; charset=utf-8',
		filename: filename + '.json',
		body: JSON.stringify({
			generatedAt: stamp.toISOString(),
			filter: opts.filter,
			from: opts.from,
			to: opts.to,
			total: entries.length,
			items: entries,
		}, null, 2),
	}
}

const storageInfo = () => {
	const files = journalFiles()
	let bytes = 0
	files.forEach(file => {
		try { bytes += fs.statSync(file).size }
		catch (error) {}
	})
	return {
		mode: 'jsonl',
		dir: journalDir(),
		active: activeFile ? path.basename(activeFile) : null,
		files: files.length,
		bytes,
		maxBytes: MAX_JOURNAL_BYTES,
		keepDays: JOURNAL_KEEP_DAYS,
	}
}

const clear = () => {
	if (flushTimer) {
		clearTimeout(flushTimer)
		flushTimer = null
	}
	metaQueue.length = 0
	metaQueued.clear()
	try { fs.rmSync(journalDir(), {recursive: true, force: true}) }
	catch (error) {}
	fs.mkdirSync(journalDir(), {recursive: true})
	activeFile = null
	const target = pickJournalPath()
	fs.writeFileSync(target, '', 'utf8')
	activeFile = target
	items = []
	dirty.clear()
	notify()
}

module.exports = {
	DEFAULT_LIMITS,
	LIMIT_BOUNDS,
	FILTERS,
	PAGE_SIZE,
	add: begin,
	begin,
	update,
	appendMatch,
	finish,
	list: (limit = 200) => {
		const count = Math.max(1, Math.min(Number(limit) || 200, getLimits().max))
		return read().slice(-count).reverse().map(summarize)
	},
	paged,
	counted,
	detail,
	summary,
	facets,
	exportData,
	storageInfo,
	clear,
	limits: getLimits,
	setLimits,
	file: () => activeFile || pickJournalPath(),
	legacyFile,
	journalDir,
	flush,
	subscribe,
}
