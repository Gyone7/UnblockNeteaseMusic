'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const autoPath = require.resolve('../src/admin/auto-pipeline')

const config = () => ({
	admin: {
		autoPipeline: true,
		autoInspect: true,
		autoHealthCheck: true,
		autoRecheckFailed: true,
		autoRecheckStaleMs: 60000,
		autoQuarantine: true,
		autoDedupe: false,
		autoRetryMs: 1000,
		autoInspectTimeoutMs: 1000,
		autoHealthTimeoutMs: 3000,
		autoHealthSourceTimeoutMs: 2000,
	},
})

const setup = (options = {}) => {
	delete require.cache[autoPath]
	const { createPipeline } = require(autoPath)
	const known = new Set(options.known || ['a.js'])
	const healthStore = options.healthStore || {}
	const timers = []
	const disabled = []
	const inspectCalls = []
	const healthCalls = []
	const dedupeCalls = []
	const tester = {
		inspectSource: async name => {
			inspectCalls.push(name)
			if (options.inspectFails) throw new Error('init failed')
			return { ok: true, capabilities: { platforms: { kg: { qualitys: ['flac'] } } } }
		},
		quickTest: async name => {
			healthCalls.push(name)
			if (options.healthThrows) throw new Error('测试总预算已用尽')
			const index = healthCalls.length
			if (typeof options.health === 'function') return options.health(index, name)
			return { passed: 1, degraded: 0, total: 2 }
		},
	}
	const sourceService = {
		disableSources: names => {
			disabled.push(...names)
			for (const name of names) known.delete(name)
			return { disabled: names.slice(), failed: [] }
		},
		dedupeSources: (opts = {}) => {
			dedupeCalls.push(opts)
			return { groups: 0, moved: [], failed: [], dir: null }
		},
	}
	const sourceStore = {
		resolveEntry: name => (known.has(name) ? { name } : null),
		readHealth: () => Object.assign({}, healthStore),
	}
	const cfg = config()
	if (options.config) Object.assign(cfg.admin, options.config)
	const pipeline = createPipeline({
		config: cfg,
		sources: sourceStore,
		tester,
		sourceService,
		setTimeout: (fn, ms) => {
			const handle = { fn, ms, cancelled: false }
			timers.push(handle)
			return handle
		},
		clearTimeout: handle => { handle.cancelled = true },
		now: options.now || (() => 1000),
	})
	return { pipeline, known, timers, disabled, inspectCalls, healthCalls, dedupeCalls }
}

const jobOf = (snapshot, name) => (snapshot.jobs || []).find(job => job.name === name) || null

test('解析失败时停在 error，不再体检', async () => {
	const ctx = setup({ inspectFails: true })
	ctx.pipeline.enqueue(['a.js'])
	const snap = await ctx.pipeline.flush()
	const job = jobOf(snap, 'a.js')
	assert.equal(job.phase, 'error')
	assert.match(job.error, /init failed/)
	assert.deepEqual(ctx.healthCalls, [])
	assert.deepEqual(ctx.disabled, [])
})

test('解析成功且体检通过后标记完成', async () => {
	const ctx = setup()
	ctx.pipeline.enqueue(['a.js'])
	const snap = await ctx.pipeline.flush()
	const job = jobOf(snap, 'a.js')
	assert.equal(job.phase, 'done')
	assert.equal(job.health.passed, 1)
	assert.deepEqual(ctx.disabled, [])
})

test('体检总预算超时按待复测处理，不永久停在 error', async () => {
	const ctx = setup({ healthThrows: true })
	ctx.pipeline.enqueue(['a.js'])
	const snap = await ctx.pipeline.flush()
	const job = jobOf(snap, 'a.js')
	assert.equal(job.phase, 'warning')
	assert.equal(job.error, null)
	assert.match(job.note, /体检超时/)
	assert.equal(ctx.timers.length, 1)
})

test('连续两轮体检全部失败才自动隔离', async () => {
	const ctx = setup({ health: () => ({ passed: 0, degraded: 0, total: 2 }) })
	ctx.pipeline.enqueue(['a.js'])
	let snap = await ctx.pipeline.flush()
	let job = jobOf(snap, 'a.js')
	assert.equal(job.phase, 'warning')
	assert.equal(snap.strikes['a.js'], 1)
	assert.equal(ctx.timers.length, 1)
	assert.deepEqual(ctx.disabled, [])

	// 手动触发复测定时器，第二轮仍然全部失败
	ctx.timers[0].fn()
	snap = await ctx.pipeline.flush()
	job = jobOf(snap, 'a.js')
	assert.equal(job.phase, 'quarantined')
	assert.deepEqual(ctx.disabled, ['a.js'])
	assert.equal(ctx.known.has('a.js'), false)
})

test('启动时只把陈旧的全失败健康记录重新排队', async () => {
	const now = 1000000
	const ctx = setup({
		known: ['stale.js', 'recent.js', 'healthy.js'],
		now: () => now,
		healthStore: {
			'stale.js': { passed: 0, degraded: 0, total: 2, ok: false, at: now - 120000 },
			'recent.js': { passed: 0, degraded: 0, total: 2, ok: false, at: now - 10000 },
			'healthy.js': { passed: 1, degraded: 0, total: 2, ok: true, at: now - 120000 },
		},
	})
	ctx.pipeline.start()
	let snap = ctx.pipeline.snapshot()
	assert.deepEqual(snap.pending, ['stale.js'])
	await ctx.pipeline.flush()
	snap = ctx.pipeline.snapshot()
	assert.equal(ctx.healthCalls.includes('stale.js'), true)
	assert.equal(ctx.healthCalls.includes('recent.js'), false)
	assert.equal(jobOf(snap, 'stale.js').phase, 'done')
})

test('启动复测关闭时不会重新排队旧失败记录', async () => {
	const ctx = setup({
		config: { autoRecheckFailed: false },
		known: ['a.js'],
		healthStore: { 'a.js': { passed: 0, degraded: 0, total: 2, ok: false, at: 0 } },
	})
	ctx.pipeline.start()
	assert.deepEqual(ctx.pipeline.snapshot().pending, [])
})

test('未声明可测档位不判垃圾', async () => {
	const ctx = setup({ health: () => ({ passed: 0, degraded: 0, total: 0 }) })
	ctx.pipeline.enqueue(['a.js'])
	const snap = await ctx.pipeline.flush()
	const job = jobOf(snap, 'a.js')
	assert.equal(job.phase, 'done')
	assert.match(job.note, /未声明/)
	assert.equal(ctx.timers.length, 0)
})

test('导入后自动按 fuzzy bodyHash 去重一次', async () => {
	const ctx = setup({ config: { autoDedupe: true } })
	ctx.pipeline.enqueue(['a.js'])
	await ctx.pipeline.flush()
	assert.equal(ctx.dedupeCalls.length, 1)
	assert.deepEqual(ctx.dedupeCalls[0], { fuzzy: true })
})

test('关闭流水线后 enqueue 不排队', async () => {
	const ctx = setup({ config: { autoPipeline: false } })
	const snap = ctx.pipeline.enqueue(['a.js'])
	assert.deepEqual(snap.pending, [])
	assert.equal(jobOf(snap, 'a.js'), null)
})
