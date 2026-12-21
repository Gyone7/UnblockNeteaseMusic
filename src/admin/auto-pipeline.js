'use strict'

// 导入后的零点击流水线：解析能力 → 快速体检 → 连续两轮零通过自动隔离。
//
// 解析能力只加载脚本读取 `inited` 声明，彼此独立，可以少量并发；
// 快速体检会真实搜索/取链，继续串行。两段拆开后，批量导入时第二个音源
// 不必等第一个音源 50 秒的体检结束才拿到能力表。
//
// 刻意只在管理台 server 启动后跑：测试里 require 这个模块不会发起任何网络请求，
// 只有 enqueue 之后才会排队；start() 由 admin.start() 调用。
const config = require('../config')
const sources = require('./sources')
const tester = require('./tester')
const sourceService = require('./source-service')

const MAX_JOBS = 80
const MAX_STARTUP_RECHECK = 24

const messageOf = error => (error && error.message) || String(error || '未知错误')

const createPipeline = (deps = {}) => {
	const cfg = deps.config || config
	const sourceStore = deps.sources || sources
	const testerApi = deps.tester || tester
	const service = deps.sourceService || sourceService
	const schedule = deps.setTimeout || setTimeout
	const cancel = deps.clearTimeout || clearTimeout
	const clock = deps.now || (() => Date.now())

	const inspectLimit = () => Math.max(1, Math.min(4, Math.trunc(Number(cfg.admin.autoInspectConcurrency) || 2)))
	const healthLimit = () => Math.max(1, Math.min(2, Math.trunc(Number(cfg.admin.autoHealthConcurrency) || 1)))

	// 解析队列与体检队列完全分开：解析最多并发 2 个，体检默认串行 1 个。
	const queue = []
	const queued = new Set()
	const inspectActive = new Set()
	const healthQueue = []
	const healthQueued = new Set()
	const healthActive = new Set()
	const flushWaiters = new Set()
	const jobs = new Map()
	// 同一音源连续体检全失败的次数。只在内存里累计：进程重启后重新从 0 开始，
	// 宁可多测一轮，也不把一次网络抖动带到下一次启动。
	const strikes = new Map()
	const retries = new Map()
	const timers = new Set()
	let started = false
	let dedupePending = false
	let lastDedupe = null
	let lastRunAt = 0
	let lastFinishedAt = 0

	const enabled = () => Boolean(cfg.admin.autoPipeline)
	const inspectEnabled = () => Boolean(cfg.admin.autoInspect)
	const healthEnabled = () => Boolean(cfg.admin.autoHealthCheck)
	const recheckEnabled = () => Boolean(cfg.admin.autoRecheckFailed)
	const quarantineEnabled = () => Boolean(cfg.admin.autoQuarantine)
	const dedupeEnabled = () => Boolean(cfg.admin.autoDedupe)

	const exists = name => {
		try { return Boolean(sourceStore.resolveEntry(name)) }
		catch (error) { return false }
	}

	const busy = () => queue.length > 0 || healthQueue.length > 0 || inspectActive.size > 0 || healthActive.size > 0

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
			running: busy(),
			current: Array.from(inspectActive)[0] || Array.from(healthActive)[0] || null,
			inspecting: Array.from(inspectActive),
			healthChecking: Array.from(healthActive),
			pending: queue.concat(healthQueue),
			jobs: Array.from(jobs.values()).map(job => Object.assign({}, job)),
			strikes: Object.fromEntries(strikes),
			lastRunAt,
			lastFinishedAt,
			nextRetryAt,
			lastDedupe: lastDedupe ? Object.assign({}, lastDedupe) : null,
		}
	}

	const isActive = name => queued.has(name) || inspectActive.has(name) || healthQueued.has(name) || healthActive.has(name)

	// health 文件是跨进程的，strikes/retry 只在内存。重启后旧的 0/n 记录
	// 既不会自动复测，也等不到第二轮隔离，会永远显示“未通过”。启动时
	// 把未通过记录重新排队；默认不设年龄门槛，避免“重启后仍永久失败”。
	const staleFailures = () => {
		if (!recheckEnabled() || !healthEnabled() || typeof sourceStore.readHealth !== 'function') return []
		let health
		try { health = sourceStore.readHealth() } catch (error) { return [] }
		if (!health || typeof health !== 'object') return []
		const now = clock()
		const staleMs = Math.max(0, Number(cfg.admin.autoRecheckStaleMs) || 0)
		return Object.keys(health)
			.filter(name => {
				const record = health[name]
				if (!record || record.ok !== false || !(Number(record.total) > 0)) return false
				const at = Number(record.at) || 0
				return !at || now - at >= staleMs
			})
			.sort((a, b) => (Number(health[a].at) || 0) - (Number(health[b].at) || 0))
			.slice(0, MAX_STARTUP_RECHECK)
	}

	const trimJobs = () => {
		if (jobs.size <= MAX_JOBS) return
		for (const [name, job] of jobs) {
			if (jobs.size <= MAX_JOBS) break
			if (isActive(name)) continue
			if (['queued', 'inspecting', 'health-queued', 'testing', 'warning'].includes(job.phase)) continue
			jobs.delete(name)
		}
	}

	const setJob = (name, patch) => {
		const job = Object.assign({ name, at: clock() }, jobs.get(name) || {}, patch)
		jobs.set(name, job)
		trimJobs()
		return job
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

	const enqueueHealth = name => {
		if (healthQueued.has(name) || healthActive.has(name)) return
		healthQueued.add(name)
		healthQueue.push(name)
		setJob(name, { phase: 'health-queued', error: null, note: '等待快速体检', startedAt: clock(), finishedAt: 0 })
	}

	const runInspect = async name => {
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
		if (!started || !enabled() || !exists(name)) {
			if (!exists(name)) jobs.delete(name)
			return
		}
		// 解析完先落一个“已解析”快照，体检失败也不会把能力信息丢掉。
		setJob(name, { phase: 'done', note: '能力已解析', finishedAt: clock() })
		if (!healthEnabled()) return
		enqueueHealth(name)
	}

	const runHealth = async name => {
		if (!exists(name)) {
			jobs.delete(name)
			return
		}
		setJob(name, { phase: 'testing', note: '正在快速体检', startedAt: clock(), finishedAt: 0 })
		let health
		try {
			health = await testerApi.quickTest(name, {
				totalTimeout: Math.max(3000, Number(cfg.admin.autoHealthTimeoutMs) || 50000),
				loadTimeout: Math.max(2000, Number(cfg.admin.autoHealthSourceTimeoutMs) || 9000),
			})
		}
		catch (error) {
			const message = messageOf(error)
			// 快速体检的总预算是测试引擎自身的上限（例如脚本慢到 20s 还没
			// 跑完平台抽测），不是“音源所有平台都失败”。把它落到 error 会
			// 让这个源永远停在“未通过”，也不再有任何重试；这里按一次未完成
			// 处理，安排下一轮复测，避免把超时误判成源已失效。
			if (/预算已用尽|超时|timeout|ETIMEDOUT/i.test(message)) {
				setJob(name, { phase: 'warning', error: null, note: '体检超时，稍后自动复测', finishedAt: clock() })
				scheduleRetry(name)
				return
			}
			setJob(name, { phase: 'error', error: message, finishedAt: clock() })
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

	// 所有解析/体检任务停下来的收尾：执行一次自动去重，唤醒 flush 等待者。
	const finishIfIdle = () => {
		if (busy()) return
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
		lastRunAt = clock()
		lastFinishedAt = lastRunAt
		if (flushWaiters.size) {
			const waiters = Array.from(flushWaiters)
			flushWaiters.clear()
			for (const resolve of waiters) resolve()
		}
	}

	// 从两个队列取任务，分别在各自并发上限内启动。事件循环里只做调度，
	// 实际等待在 runInspect/runHealth 的 Promise 中完成。
	const kick = () => {
		if (!enabled()) return
		while (inspectActive.size < inspectLimit() && queue.length) {
			const name = queue.shift()
			queued.delete(name)
			if (!exists(name)) {
				jobs.delete(name)
				continue
			}
			if (inspectActive.has(name)) continue
			inspectActive.add(name)
			runInspect(name)
				.catch(error => setJob(name, { phase: 'error', error: messageOf(error), finishedAt: clock() }))
				.finally(() => {
					inspectActive.delete(name)
					kick()
					finishIfIdle()
				})
		}
		while (healthActive.size < healthLimit() && healthQueue.length) {
			const name = healthQueue.shift()
			healthQueued.delete(name)
			if (!exists(name)) {
				jobs.delete(name)
				continue
			}
			if (healthActive.has(name)) continue
			healthActive.add(name)
			runHealth(name)
				.catch(error => setJob(name, { phase: 'error', error: messageOf(error), finishedAt: clock() }))
				.finally(() => {
					healthActive.delete(name)
					kick()
					finishIfIdle()
				})
		}
	}

	function enqueue(names) {
		if (!enabled() || !Array.isArray(names)) return snapshot()
		for (const raw of names) {
			const name = String(raw == null ? '' : raw).trim()
			if (!name || isActive(name)) continue
			if (!exists(name)) continue
			queued.add(name)
			queue.push(name)
			dedupePending = true
			setJob(name, { phase: 'queued', error: null, note: '等待自动解析', at: clock(), finishedAt: 0, retryAt: 0 })
		}
		if (started && busy()) schedule(kick, 0)
		return snapshot()
	}

	const start = () => {
		if (started || !enabled()) return snapshot()
		// enqueue 在 started=false 时只入队，不启动 kick；这样启动扫描和
		// 启动前已有的队列会合并成一次调度，不会互相抢占。
		const stale = staleFailures()
		if (stale.length) enqueue(stale)
		started = true
		if (busy()) schedule(kick, 0)
		return snapshot()
	}

	// 测试与维护入口：清空队列、撤掉复测定时器，不改变已完成状态。
	const stop = () => {
		started = false
		queue.length = 0
		queued.clear()
		healthQueue.length = 0
		healthQueued.clear()
		for (const timer of timers) cancel(timer)
		timers.clear()
		retries.clear()
		if (flushWaiters.size) {
			const waiters = Array.from(flushWaiters)
			flushWaiters.clear()
			for (const resolve of waiters) resolve()
		}
		return snapshot()
	}

	// 测试用：同步把当前队列跑完（不依赖 start 的异步调度）。
	const flush = async () => {
		started = true
		kick()
		if (busy()) {
			await new Promise(resolve => flushWaiters.add(resolve))
		}
		else {
			finishIfIdle()
		}
		return snapshot()
	}

	return { enqueue, start, stop, flush, snapshot, __testing: { enqueue, start, stop, flush, snapshot } }
}

const pipeline = createPipeline()

module.exports = Object.assign({}, pipeline, {
	createPipeline,
	__testing: Object.assign({}, pipeline.__testing, { createPipeline }),
})