'use strict'

// 导入后的零点击流水线：解析能力 → 快速体检 → 连续两轮零通过自动隔离。
//
// 刻意只在管理台 server 启动后跑：测试里 require 这个模块不会发起任何网络请求，
// 只有 enqueue 之后才会排队；start() 由 admin.start() 调用。
const config = require('../config')
const sources = require('./sources')
const tester = require('./tester')
const sourceService = require('./source-service')

const MAX_JOBS = 80

const messageOf = error => (error && error.message) || String(error || '未知错误')

const createPipeline = (deps = {}) => {
	const cfg = deps.config || config
	const sourceStore = deps.sources || sources
	const testerApi = deps.tester || tester
	const service = deps.sourceService || sourceService
	const schedule = deps.setTimeout || setTimeout
	const cancel = deps.clearTimeout || clearTimeout
	const clock = deps.now || (() => Date.now())

	const queue = []
	const queued = new Set()
	const jobs = new Map()
	// 同一音源连续体检全失败的次数。只在内存里累计：进程重启后重新从 0 开始，
	// 宁可多测一轮，也不把一次网络抖动带到下一次启动。
	const strikes = new Map()
	const retries = new Map()
	const timers = new Set()
	let running = false
	let started = false
	let active = null
	let dedupePending = false
	let lastDedupe = null
	let lastRunAt = 0
	let lastFinishedAt = 0

	const enabled = () => Boolean(cfg.admin.autoPipeline)
	const inspectEnabled = () => Boolean(cfg.admin.autoInspect)
	const healthEnabled = () => Boolean(cfg.admin.autoHealthCheck)
	const quarantineEnabled = () => Boolean(cfg.admin.autoQuarantine)
	const dedupeEnabled = () => Boolean(cfg.admin.autoDedupe)

	const exists = name => {
		try { return Boolean(sourceStore.resolveEntry(name)) }
		catch (error) { return false }
	}

	const trimJobs = () => {
		if (jobs.size <= MAX_JOBS) return
		for (const [name, job] of jobs) {
			if (jobs.size <= MAX_JOBS) break
			if (name === active) continue
			if (['queued', 'inspecting', 'testing', 'warning'].includes(job.phase)) continue
			jobs.delete(name)
		}
	}

	const setJob = (name, patch) => {
		const job = Object.assign({ name, at: clock() }, jobs.get(name) || {}, patch)
		jobs.set(name, job)
		trimJobs()
		return job
	}

	const snapshot = () => {
		const now = clock()
		const nextRetryAt = Array.from(jobs.values()).reduce((min, job) => {
			const at = Number(job.retryAt) || 0
			if (at <= now) return min
			return min && min <= at ? min : at
		}, 0)
		return {
			enabled: enabled(),
			started,
			running,
			current: active,
			pending: queue.slice(),
			jobs: Array.from(jobs.values()).map(job => Object.assign({}, job)),
			strikes: Object.fromEntries(strikes),
			lastRunAt,
			lastFinishedAt,
			nextRetryAt,
			lastDedupe: lastDedupe ? Object.assign({}, lastDedupe) : null,
		}
	}

	const scheduleRetry = name => {
		if (retries.has(name) || !started) return
		const retryAt = clock() + Math.max(1, Number(cfg.admin.autoRetryMs) || 0)
		const timer = schedule(() => {
			retries.delete(name)
			timers.delete(timer)
			if (!exists(name)) return
			enqueue([name])
		}, Math.max(1, Number(cfg.admin.autoRetryMs) || 0))
		if (timer && timer.unref) timer.unref()
		retries.set(name, timer)
		timers.add(timer)
		setJob(name, { retryAt })
	}

	const quarantine = name => {
		const result = service.disableSources ? service.disableSources([name]) : null
		const disabled = (result && result.disabled) || []
		if (!disabled.length) {
			const failed = (result && result.failed) || []
			const reason = (failed[0] && failed[0].error) || '停用失败'
			setJob(name, { phase: 'error', error: reason, finishedAt: clock() })
			return
		}
		strikes.delete(name)
		const timer = retries.get(name)
		if (timer) {
			cancel(timer)
			timers.delete(timer)
			retries.delete(name)
		}
		setJob(name, {
			phase: 'quarantined',
			note: '连续两轮体检全部失败，已移到 .disabled/，可随时恢复',
			finishedAt: clock(),
		})
	}

	const runOne = async name => {
		if (!exists(name)) {
			jobs.delete(name)
			return
		}
		setJob(name, { phase: 'inspecting', error: null, note: '正在读取平台与音质声明', startedAt: clock() })
		if (inspectEnabled()) {
			let result
			try {
				result = await testerApi.inspectSource(name, {
					loadTimeout: Math.max(1000, Number(cfg.admin.autoInspectTimeoutMs) || 12000),
				})
				if (!result || !result.ok) throw new Error((result && result.error) || '音源初始化失败')
			}
			catch (error) {
				setJob(name, { phase: 'error', error: messageOf(error), finishedAt: clock() })
				return
			}
		}
		// 解析完先落一个“已解析”快照，体检失败也不会把能力信息丢掉。
		setJob(name, { phase: 'done', note: '能力已解析', finishedAt: clock() })

		if (!healthEnabled()) return
		setJob(name, { phase: 'testing', note: '正在快速体检', startedAt: clock() })

		let health
		try {
			health = await testerApi.quickTest(name, {
				totalTimeout: Math.max(3000, Number(cfg.admin.autoHealthTimeoutMs) || 20000),
				loadTimeout: Math.max(2000, Number(cfg.admin.autoHealthSourceTimeoutMs) || 9000),
			})
		}
		catch (error) {
			setJob(name, { phase: 'error', error: messageOf(error), finishedAt: clock() })
			return
		}
		if (!exists(name)) {
			jobs.delete(name)
			return
		}

		const passed = Number(health && health.passed) || 0
		const degraded = Number(health && health.degraded) || 0
		const total = Number(health && health.total) || 0
		const usable = passed + degraded

		if (total <= 0) {
			strikes.delete(name)
			setJob(name, { phase: 'done', note: '未声明可测平台，跳过体检', health, finishedAt: clock() })
			return
		}
		if (usable > 0) {
			strikes.delete(name)
			setJob(name, {
				phase: 'done',
				note: `体检通过 ${passed}/${total}${degraded ? `（降级 ${degraded}）` : ''}`,
				health,
				finishedAt: clock(),
			})
			return
		}

		const strike = (strikes.get(name) || 0) + 1
		strikes.set(name, strike)
		if (strike < 2 || !quarantineEnabled()) {
			setJob(name, {
				phase: 'warning',
				note: `体检全部失败（${strike}/2），${Math.round((Number(cfg.admin.autoRetryMs) || 0) / 60000)} 分钟后复测`,
				health,
				finishedAt: clock(),
			})
			scheduleRetry(name)
			return
		}
		setJob(name, { phase: 'testing', note: '第二轮体检仍全部失败，正在隔离', health })
		quarantine(name)
	}

	const pump = async () => {
		if (running) return
		running = true
		try {
			while (queue.length) {
				const name = queue.shift()
				queued.delete(name)
				active = name
				try { await runOne(name) }
				catch (error) { setJob(name, { phase: 'error', error: messageOf(error), finishedAt: clock() }) }
				active = null
			}
		}
		finally {
			active = null
			running = false
			lastRunAt = clock()
			lastFinishedAt = lastRunAt
			if (dedupePending) {
				dedupePending = false
				if (dedupeEnabled() && service.dedupeSources) {
					try {
						lastDedupe = service.dedupeSources({ fuzzy: true })
						for (const item of (lastDedupe.moved || [])) {
							jobs.delete(item.name)
							retries.delete(item.name)
						}
					}
					catch (error) {
						lastDedupe = { error: messageOf(error), moved: [], groups: 0 }
					}
				}
			}
		}
	}

	function enqueue(names) {
		if (!enabled() || !Array.isArray(names)) return snapshot()
		for (const raw of names) {
			const name = String(raw == null ? '' : raw).trim()
			if (!name || queued.has(name) || active === name) continue
			if (!exists(name)) continue
			queued.add(name)
			queue.push(name)
			dedupePending = true
			setJob(name, { phase: 'queued', error: null, note: '等待自动解析', at: clock(), finishedAt: 0, retryAt: 0 })
		}
		if (started && queue.length && !running) schedule(pump, 0)
		return snapshot()
	}

	const start = () => {
		if (started || !enabled()) return snapshot()
		started = true
		if (queue.length) schedule(pump, 0)
		return snapshot()
	}

	// 测试与维护入口：清空队列、撤掉复测定时器，不改变已完成状态。
	const stop = () => {
		started = false
		queue.length = 0
		queued.clear()
		for (const timer of timers) cancel(timer)
		timers.clear()
		retries.clear()
		return snapshot()
	}

	// 测试用：同步把当前队列跑完（不依赖 start 的异步调度）。
	const flush = async () => {
		started = true
		await pump()
		return snapshot()
	}

	return { enqueue, start, stop, flush, snapshot, __testing: { enqueue, start, stop, flush, snapshot } }
}

const pipeline = createPipeline()

module.exports = Object.assign({}, pipeline, {
	createPipeline,
	__testing: Object.assign({}, pipeline.__testing, { createPipeline }),
})
