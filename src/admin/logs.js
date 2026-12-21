const store = require('./log-store')
const query = require('./log-query')
const qualityMeta = require('../quality-meta')

// Entry layer for request-log ingestion. Persistence, journal rotation and
// retention live in log-store.js; filtering, paging and statistics live in
// log-query.js. Callers keep using this module as the single facade.

const begin = record => {
	const entry = Object.assign({
		at: Date.now(),
		rid: store.nextRid(),
		count: 1,
		matches: [],
		outcome: 'pending',
	}, store.sanitizeRecord(Object.assign({}, record)))
	return store.append(entry)
}

const update = (rid, patch) => {
	const record = store.find(rid)
	if (!record) return null
	Object.assign(record, store.sanitizePatch(patch))
	store.touch(record.rid)
	return record
}

const appendMatch = (rid, match) => {
	const record = store.find(rid)
	if (!record) return null
	const wrapper = store.sanitizeRecord({matches: [Object.assign({ at: Date.now() }, match)]})
	const safe = wrapper.matches[0]
	// 退役档位名（jyeffect / spatial*）写入时归一到 hires，内存与后续持久化一致。
	if (safe.quality) safe.quality = qualityMeta.normalizeRetiredQuality(safe.quality)
	if (safe.requestedQuality) safe.requestedQuality = qualityMeta.normalizeRetiredQuality(safe.requestedQuality)
	if (safe.error) safe.error = qualityMeta.normalizeLegacyText(String(safe.error))
	if (wrapper.redacted || safe.redacted) record.redacted = true
	record.matches.push(safe)
	// The request may still be in flight; finish() gives the final status.
	record.outcome = record.matches.some(item => item.ok) ? 'success' : 'failed'
	store.trim(store.read())
	store.touch(record.rid)
	return record
}

const finish = (rid, patch) => {
	const record = store.find(rid)
	if (!record) return null
	const originDegraded = record.delivery === 'origin-degraded'
	Object.assign(record, store.sanitizePatch(patch))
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
			record.matchState = store.isPlaybackPath(record.path) ? 'not-needed' : 'not-applicable'
		}
		if (!record.directReason) {
			record.directReason = store.isPlaybackPath(record.path) ? 'playable' : 'non-playback'
		}
	}
	else if (record.status) {
		record.outcome = 'failed'
		record.matchState = 'failed'
	}
	if (!record.delivery || record.delivery === 'pending') {
		if (!store.isPlaybackPath(record.path)) record.delivery = null
		else if (record.outcome === 'success') record.delivery = 'source'
		else if (record.outcome === 'direct') record.delivery = 'origin'
		else if (record.outcome === 'failed') record.delivery = 'failed'
	}
	store.trim(store.read())
	store.touch(record.rid)
	store.enrichTrack(record)
	return record
}

module.exports = {
	DEFAULT_LIMITS: store.DEFAULT_LIMITS,
	LIMIT_BOUNDS: store.LIMIT_BOUNDS,
	FILTERS: query.FILTERS,
	PAGE_SIZE: query.PAGE_SIZE,
	add: begin,
	begin,
	update,
	appendMatch,
	finish,
	list: query.list,
	paged: query.paged,
	query: query.query,
	counted: query.counted,
	detail: query.detail,
	summary: query.summary,
	facets: query.facets,
	exportData: query.exportData,
	storageInfo: store.storageInfo,
	clear: store.clear,
	limits: store.limits,
	setLimits: store.setLimits,
	file: store.file,
	legacyFile: store.legacyFile,
	journalDir: store.journalDir,
	flush: store.flush,
	subscribe: store.subscribe,
}