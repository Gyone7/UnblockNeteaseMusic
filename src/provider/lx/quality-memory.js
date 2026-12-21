const { swallow } = require('../../util/swallow')
// Long-lived routing memory.
//
// The URL cache only lives for a few minutes and is wiped on restart. What is
// worth keeping much longer is "which source/platform actually delivered this
// song at this quality" and "which cells keep succeeding". Ranking the next
// request with that knowledge turns a 30-cell column scan into one or two
// attempts, which is what makes quality switching feel instant after a restart.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const config = require('../../config')
const qualityMeta = require('../../quality-meta')

// 已下线档位（jyeffect / spatial*）的历史记录归一到 hires。
const normalizeQuality = quality => qualityMeta.normalizeRetiredQuality(quality)

const FILE = () => path.join(config.sources.dir, '.quality-memory.json')
const MAX_CELLS = 4000
const MAX_SONGS = 2500
const SONG_TTL = 24 * 60 * 60 * 1000

let state = { version: 1, cells: {}, songs: {} }
let loaded = false
let saveTimer = null

const now = () => Date.now()
const sourceKey = file => path.basename(String(file || ''))
const cellKey = (file, platform, quality) => `${sourceKey(file)}|${platform || ''}|${quality || ''}`
const identityOf = info => String(
	(info && (info.id || info.songmid)) ||
	[info && info.name, info && (info.artists || []).map(artist => artist && artist.name).filter(Boolean).join('、')].join('|') ||
	'unknown',
)

const readState = file => {
	try {
		const text = fs.readFileSync(file, 'utf8')
		if (!text || !text.trim()) return null
		const data = JSON.parse(text)
		return data && typeof data === 'object' ? data : null
	}
	catch (error) {
		return null
	}
}

const newestCell = (a, b) => {
	const at = value => Math.max(Number(value && value.lastOkAt) || 0, Number(value && value.lastFailAt) || 0)
	const wins = at(b) > at(a) ? b : a
	// Counts from both generations are additive: losing the primary should not
	// erase the evidence that a cell worked before the restart.
	return Object.assign({}, wins, {
		ok: Math.max(Number(a && a.ok) || 0, Number(b && b.ok) || 0),
		fail: Math.max(Number(a && a.fail) || 0, Number(b && b.fail) || 0),
		lastOkAt: Math.max(Number(a && a.lastOkAt) || 0, Number(b && b.lastOkAt) || 0),
		lastFailAt: Math.max(Number(a && a.lastFailAt) || 0, Number(b && b.lastFailAt) || 0),
	})
}

const load = () => {
	if (loaded) return state
	loaded = true
	const raw = readState(FILE())
	const backup = readState(`${FILE()}.bak`)
	if (!raw && !backup) return state
	const cells = {}
	const songs = {}
	for (const layer of [backup, raw]) {
		if (!layer) continue
		for (const [key, entry] of Object.entries(layer.cells || {})) {
			if (!entry || typeof entry !== 'object') continue
			const parts = key.split('|')
			const file = parts[0]
			const platform = parts[1] || ''
			const quality = normalizeQuality(parts[2] || '')
			if (entry.tier) entry.tier = normalizeQuality(entry.tier) || quality
			const nextKey = cellKey(file, platform, quality)
			cells[nextKey] = cells[nextKey] ? newestCell(cells[nextKey], entry) : entry
		}
		for (const [identity, bucket] of Object.entries(layer.songs || {})) {
			if (!bucket || typeof bucket !== 'object') continue
			const target = songs[identity] || {}
			for (const [quality, route] of Object.entries(bucket)) {
				if (!route || typeof route !== 'object') continue
				const normalized = normalizeQuality(quality)
				const outRoute = Object.assign({}, route)
				outRoute.quality = normalizeQuality(outRoute.quality) || normalized
				outRoute.tier = normalizeQuality(outRoute.tier) || normalized
				const current = target[normalized]
				if (!current || (Number(route.at) || 0) > (Number(current.at) || 0)) target[normalized] = outRoute
			}
			songs[identity] = target
		}
	}
	state = { version: 1, cells, songs }
	return state
}

const prune = () => {
	const cutoff = now() - SONG_TTL
	for (const [identity, qualities] of Object.entries(state.songs)) {
		for (const [quality, route] of Object.entries(qualities || {})) {
			if (!route || !route.at || route.at < cutoff) delete qualities[quality]
		}
		if (!Object.keys(qualities || {}).length) delete state.songs[identity]
	}
	const songs = Object.entries(state.songs)
	if (songs.length > MAX_SONGS) {
		songs.sort((a, b) => {
			const at = value => Math.max(0, ...Object.values(value[1] || {}).map(item => item && item.at || 0))
			return at(a) - at(b)
		})
		for (const [identity] of songs.slice(0, songs.length - MAX_SONGS)) delete state.songs[identity]
	}
	const cells = Object.entries(state.cells)
	if (cells.length > MAX_CELLS) {
		cells.sort((a, b) => (a[1].lastOkAt || a[1].lastFailAt || 0) - (b[1].lastOkAt || b[1].lastFailAt || 0))
		for (const [key] of cells.slice(0, cells.length - MAX_CELLS)) delete state.cells[key]
	}
}

const persistNow = () => {
	if (saveTimer) {
		clearTimeout(saveTimer)
		saveTimer = null
	}
	load()
	prune()
	try {
		fs.mkdirSync(path.dirname(FILE()), { recursive: true })
		const target = FILE()
		try {
			if (fs.statSync(target).size > 2) fs.copyFileSync(target, `${target}.bak`)
		}
		catch (error) { swallow('provider/lx/quality-memory.js#1', error) }
		const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
		fs.writeFileSync(temporary, JSON.stringify(state), 'utf8')
		fs.renameSync(temporary, target)
	}
	catch (error) { swallow('provider/lx/quality-memory.js#2', error) }
}

const persist = () => {
	if (saveTimer) return
	saveTimer = setTimeout(persistNow, 1500)
	if (typeof saveTimer.unref === 'function') saveTimer.unref()
}

const recordSuccess = (file, platform, quality, detail = {}) => {
	if (!file || !platform || !quality) return
	load()
	const key = cellKey(file, platform, quality)
	const entry = state.cells[key] || { ok: 0, fail: 0 }
	entry.ok = (Number(entry.ok) || 0) + 1
	entry.lastOkAt = now()
	entry.ms = Number(detail.ms) || entry.ms || 0
	entry.tier = detail.tier || quality
	state.cells[key] = entry
	persist()
}

const recordFailure = (file, platform, quality, detail = {}) => {
	if (!file || !platform || !quality) return
	load()
	const key = cellKey(file, platform, quality)
	const entry = state.cells[key] || { ok: 0, fail: 0 }
	entry.fail = (Number(entry.fail) || 0) + 1
	entry.lastFailAt = now()
	entry.ms = Number(detail.ms) || entry.ms || 0
	state.cells[key] = entry
	persist()
}

const scoreOf = (file, platform, quality) => {
	load()
	const entry = state.cells[cellKey(file, platform, quality)]
	if (!entry) return 0
	const ok = Number(entry.ok) || 0
	const fail = Number(entry.fail) || 0
	const rate = ok + fail > 0 ? ok / (ok + fail) : 0
	const last = Number(entry.lastOkAt) || 0
	const recency = last ? Math.max(0, 1 - (now() - last) / (12 * 60 * 60 * 1000)) : 0
	const speed = Number(entry.ms) > 0 ? Math.max(0, 1 - Math.min(1, Number(entry.ms) / 8000)) : 0.5
	return rate * 100 + recency * 30 + speed * 10 - Math.min(20, fail)
}

const rememberSong = (info, requestedQuality, route) => {
	if (!info || !requestedQuality || !route || !route.sourceFile) return
	load()
	const identity = identityOf(info)
	const bucket = state.songs[identity] || {}
	bucket[requestedQuality] = {
		sourceFile: sourceKey(route.sourceFile),
		platform: route.platform || '',
		quality: route.quality || requestedQuality,
		tier: route.specTier || route.quality || requestedQuality,
		at: now(),
	}
	state.songs[identity] = bucket
	persist()
}

const recallSong = (info, requestedQuality) => {
	if (!info || !requestedQuality) return null
	load()
	const route = state.songs[identityOf(info)] && state.songs[identityOf(info)][requestedQuality]
	if (!route || !route.sourceFile) return null
	if (route.at && now() - route.at > SONG_TTL) return null
	return route
}

// Move the source that last served this exact song/quality to the front. The
// rest of the ordering (quality column, failure history) is left untouched.
const prepareSourceList = (info, requestedQuality, list) => {
	const sourceList = Array.isArray(list) ? list.slice() : []
	const preferred = recallSong(info, requestedQuality)
	if (!preferred) return sourceList
	const index = sourceList.findIndex(context => sourceKey(context.file) === preferred.sourceFile)
	if (index > 0) {
		const [item] = sourceList.splice(index, 1)
		sourceList.unshift(item)
	}
	return sourceList
}

// Stable ranking inside one quality column. Song memory wins first, then the
// cell's own success rate/recency. Equal scores keep the original source order.
const rankCandidates = (info, requestedQuality, candidates) => {
	const list = Array.isArray(candidates) ? candidates : []
	const preferred = recallSong(info, requestedQuality)
	return list
		.map((candidate, index) => ({ candidate, index }))
		.sort((a, b) => {
			const aPreferred = preferred && sourceKey(a.candidate.source.file) === preferred.sourceFile
				&& a.candidate.platform === preferred.platform ? 1 : 0
			const bPreferred = preferred && sourceKey(b.candidate.source.file) === preferred.sourceFile
				&& b.candidate.platform === preferred.platform ? 1 : 0
			if (aPreferred !== bPreferred) return bPreferred - aPreferred
			const aScore = scoreOf(a.candidate.source.file, a.candidate.platform, a.candidate.quality)
			const bScore = scoreOf(b.candidate.source.file, b.candidate.platform, b.candidate.quality)
			if (aScore !== bScore) return bScore - aScore
			return a.index - b.index
		})
		.map(item => item.candidate)
}

const stats = () => {
	load()
	return {
		cells: Object.keys(state.cells).length,
		songs: Object.keys(state.songs).length,
	}
}

module.exports = {
	recordSuccess,
	recordFailure,
	scoreOf,
	rememberSong,
	recallSong,
	prepareSourceList,
	rankCandidates,
	stats,
	flush: persistNow,
}
