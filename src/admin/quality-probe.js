const { swallow } = require('../util/swallow')
// Background recovery probe for banned source×platform×quality cells.
//
// Normal client traffic skips banned cells, so something has to check whether
// the upstream source recovered. This scheduler runs at low frequency, one cell
// at a time, and uses the same tester/probe path as the manual test page. A
// successful probe unbans that exact cell; a failed probe leaves the ban.
const qualityHealth = require('../provider/lx/quality-health')

const intervalMs = () => {
	const raw = Number(process.env.LX_QUALITY_PROBE_INTERVAL_MS)
	if (Number.isFinite(raw) && raw >= 0) return Math.trunc(raw)
	return 5 * 60 * 1000
}
const batchSize = () => {
	const raw = Number(process.env.LX_QUALITY_PROBE_BATCH)
	return Number.isFinite(raw) && raw >= 1 ? Math.min(20, Math.trunc(raw)) : 3
}

let timer = null
let running = false
let startedAt = 0
let lastRun = null

const runNow = async (options = {}) => {
	if (running) return lastRun || { skipped: true, reason: 'running' }
	running = true
	startedAt = Date.now()
	const limit = Math.max(1, Math.min(20, Number(options.limit) || batchSize()))
	const tester = require('./tester')
	const results = []
	try {
		const banned = qualityHealth.listBanned().slice(0, limit)
		for (const item of banned) {
			try {
				const result = await tester.probeQuality(item.source, item.platform, item.quality, {
					sourceTimeout: Number(options.sourceTimeout) || 12000,
					totalTimeout: Number(options.totalTimeout) || 30000,
				})
				results.push({
					source: item.source,
					displayName: result.source,
					platform: item.platform,
					quality: item.quality,
					ok: Boolean(result.ok),
					error: result.error || null,
				})
			}
			catch (error) {
				qualityHealth.recordFailure(item.source, item.platform, item.quality, {
					error: (error && error.message) || '探测异常',
					probe: true,
				})
				results.push({
					source: item.source,
					displayName: undefined,
					platform: item.platform,
					quality: item.quality,
					ok: false,
					error: (error && error.message) || '探测异常',
				})
			}
		}
		lastRun = { startedAt, finishedAt: Date.now(), tested: results.length, results }
	}
	finally {
		running = false
	}
	return lastRun
}

const schedule = () => {
	const wait = intervalMs()
	if (timer) clearTimeout(timer)
	if (wait <= 0) {
		timer = null
		return
	}
	timer = setTimeout(async () => {
		try { await runNow() }
		catch (error) { swallow('admin/quality-probe.js#1', error) }
		schedule()
	}, wait)
	if (typeof timer.unref === 'function') timer.unref()
}

const start = () => {
	if (timer || intervalMs() <= 0) return false
	schedule()
	return true
}

const stop = () => {
	if (timer) clearTimeout(timer)
	timer = null
}

const status = () => ({
	enabled: intervalMs() > 0,
	intervalMs: intervalMs(),
	batch: batchSize(),
	running,
	lastRun,
})

module.exports = { start, stop, runNow, status }
