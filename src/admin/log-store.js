const { swallow } = require('../util/swallow')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const config = require('../config')
const findTrack = require('../provider/find')
const qualityMeta = require('../quality-meta')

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
		catch (error) { swallow('admin/log-store.js#1', error) }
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
		catch (error) { swallow('admin/log-store.js#2', error) }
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
		catch (error) { swallow('admin/log-store.js#3', error) }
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
		catch (error) { swallow('admin/log-store.js#4', error) }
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
			Object.assign(record, sanitizePatch({
				name: info.name,
				singer,
				album: (info.album && info.album.name) || '',
				metaSource: 'netease-detail',
			}))
			dirty.add(record.rid)
			schedule()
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

// ── 退役档位名（jyeffect / spatial*）归一 ──────────────────────────────
// 档位名字段走 normalizeRetiredQuality（只剔退役名，保留内部档位名 master/hires…）；
// 自由文本字段走 normalizeLegacyText（退役名 + “高清臻音”展示名一并替换）。
const retiredQuality = value => (value ? qualityMeta.normalizeRetiredQuality(value) : value)
const retiredText = value => (value == null ? value : qualityMeta.normalizeLegacyText(String(value)))

const normalizeStepRetired = step => {
	if (!step || typeof step !== 'object') return
	if (step.quality) step.quality = retiredQuality(step.quality)
	if (step.requestedQuality) step.requestedQuality = retiredQuality(step.requestedQuality)
	for (const key of ['error', 'url', 'detail']) {
		if (typeof step[key] === 'string') step[key] = retiredText(step[key])
	}
}

const normalizeMatchRetired = match => {
	if (!match || typeof match !== 'object') return
	if (match.quality) match.quality = retiredQuality(match.quality)
	if (match.requestedQuality) match.requestedQuality = retiredQuality(match.requestedQuality)
	for (const key of ['error', 'url', 'detail']) {
		if (typeof match[key] === 'string') match[key] = retiredText(match[key])
	}
	if (Array.isArray(match.tried)) match.tried.forEach(normalizeStepRetired)
	if (match.matched && typeof match.matched === 'object') {
		for (const key of ['name', 'singer', 'album', 'albumName']) {
			if (typeof match.matched[key] === 'string') match.matched[key] = retiredText(match.matched[key])
		}
	}
}

const normalizeParamRetired = param => {
	if (!param || typeof param !== 'object') return param
	const next = Array.isArray(param) ? param.slice() : Object.assign({}, param)
	for (const [key, value] of Object.entries(next)) {
		if (key === 'level' || key === 'quality' || key === 'requestedQuality') next[key] = retiredQuality(value)
		else if (typeof value === 'string') next[key] = retiredText(value)
		else if (value && typeof value === 'object') next[key] = normalizeParamRetired(value)
	}
	return next
}

const normalizeRecordRetired = record => {
	if (!record || typeof record !== 'object') return record
	if (record.quality) record.quality = retiredQuality(record.quality)
	if (record.requestedQuality) record.requestedQuality = retiredQuality(record.requestedQuality)
	if (record.error) record.error = retiredText(record.error)
	for (const textKey of ['query', 'responsePreview', 'finalVipPreview', 'finalPreview']) {
		if (typeof record[textKey] === 'string') record[textKey] = retiredText(record[textKey])
	}
	if (record.param) record.param = normalizeParamRetired(record.param)
	if (Array.isArray(record.tried)) record.tried.forEach(normalizeStepRetired)
	if (Array.isArray(record.matches)) record.matches.forEach(normalizeMatchRetired)
	if (Array.isArray(record.samples)) record.samples.forEach(normalizeRecordRetired)
	return record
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
	normalizeRecordRetired(record)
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
	normalizeRecordRetired(next)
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
	// 退役档位名（jyeffect / spatial*）在旧日志记录/命中明细/步骤/参数/文案里
	// 归一到 hires，避免老缓存把退役档位名泄漏到接口/页面/导出。
	normalizeRecordRetired(record)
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
			catch (error) { swallow('admin/log-store.js#5', error) }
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

const find = rid => read().find(record => record.rid === rid) || null

const append = entry => {
	const list = read()
	list.push(entry)
	dirty.add(entry.rid)
	trim(list)
	schedule()
	return entry
}

const touch = rid => {
	dirty.add(rid)
	schedule()
}

const storageInfo = () => {
	const files = journalFiles()
	let bytes = 0
	files.forEach(file => {
		try { bytes += fs.statSync(file).size }
		catch (error) { swallow('admin/log-store.js#6', error) }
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
	metaPending.clear()
	try { fs.rmSync(journalDir(), {recursive: true, force: true}) }
	catch (error) { swallow('admin/log-store.js#7', error) }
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
	read,
	find,
	append,
	touch,
	trim,
	clear,
	flush,
	subscribe,
	storageInfo,
	limits: getLimits,
	setLimits,
	file: () => activeFile || pickJournalPath(),
	legacyFile,
	journalDir,
	nextRid,
	weightOf,
	isPlaybackPath,
	isNoiseRecord,
	isSourceRecord,
	hasSourceAttempt,
	failureKind,
	enrichTrack,
	sanitizeRecord,
	sanitizePatch,
}