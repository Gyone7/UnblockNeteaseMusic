const { swallow } = require('../util/swallow')
// Small worker pool for isolated LX script probes.
const path = require('path')
const { Worker } = require('worker_threads')

const MAX_WORKERS = 2
const queue = []
let active = 0
let completed = 0

const spawn = task => {
	const startedAt = Date.now()
	const worker = new Worker(path.join(__dirname, 'probe-worker.js'), {
		workerData: { file: task.file, timeout: task.timeout },
		resourceLimits: { maxOldGenerationSizeMb: 256 },
	})
	active += 1
	let settled = false
	const finish = (payload, failed) => {
		if (settled) return
		settled = true
		clearTimeout(timer)
		try { worker.terminate() } catch (error) { swallow('admin/probe-pool.js#1', error) }
		active = Math.max(0, active - 1)
		completed += 1
		if (failed) task.reject(payload)
		else task.resolve(Object.assign({ ms: Date.now() - startedAt }, payload))
		pump()
	}
	const timer = setTimeout(() => {
		finish(Object.assign(new Error(`probe worker timeout after ${task.timeout + 1500}ms`), { code: 'PROBE_TIMEOUT' }), true)
	}, task.timeout + 1500)
	if (timer && typeof timer.unref === 'function') timer.unref()
	worker.once('message', payload => finish(payload, false))
	worker.once('error', error => finish(error, true))
	worker.once('exit', code => {
		if (!settled && code !== 0) finish(new Error(`probe worker exited with ${code}`), true)
	})
}

const pump = () => {
	while (active < MAX_WORKERS && queue.length) {
		const task = queue.shift()
		spawn(task)
	}
}

const probe = (file, timeout = 8000) => new Promise((resolve, reject) => {
	queue.push({ file, timeout, resolve, reject })
	pump()
})

const stats = () => ({ active, queued: queue.length, completed, maxWorkers: MAX_WORKERS })

module.exports = { probe, stats }
