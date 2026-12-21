const { swallow } = require('../util/swallow')
// Isolated capability probe.
//
// GitHub analysis executes third-party LX scripts. A script with a long
// synchronous loop or a heavy signature routine used to block the proxy's event
// loop while the user was browsing/searching. Run it in a worker with a hard
// terminate timer instead; the main process only receives the declaration
// snapshot.
const { parentPort, workerData } = require('worker_threads')
const { createRuntime } = require('../provider/lx/runtime')
const declarations = require('../provider/lx/declarations')

const silent = new Proxy({}, {
	get: () => () => {},
})

const finish = payload => {
	try { parentPort.postMessage(payload) } catch (error) { swallow('admin/probe-worker.js#1', error) }
	// Give the message one turn to flush, then leave. The runtime may keep
	// timers/sockets from the probed script alive.
	setTimeout(() => process.exit(0), 30).unref()
}

const main = async () => {
	const file = workerData && workerData.file
	const timeout = Math.max(1000, Number(workerData && workerData.timeout) || 8000)
	if (!file) return finish({ ok: false, error: '缺少探测文件' })
	let runtime = null
	try {
		runtime = createRuntime(file, {
			logger: silent,
			env: 'desktop',
			version: '2.7.0',
			initTimeout: timeout,
		})
		await runtime.ready
		const snapshot = declarations.snapshot(runtime)
		const platforms = {}
		let best = null
		let bestRank = -1
		const rank = { '128k': 0, '320k': 1, 'flac': 2, 'flac24bit': 3, 'hires': 4, 'jymaster': 5, 'master': 6, 'atmos': 5, 'atmos_plus': 5 }
		for (const [code, info] of Object.entries(snapshot.platforms || {})) {
			if (code === 'local') continue
			const qualitys = (info && info.qualitys) || []
			platforms[code] = qualitys
			for (const quality of qualitys) {
				const value = rank[quality] === undefined ? 1 : rank[quality]
				if (value > bestRank) {
					bestRank = value
					best = quality
				}
			}
		}
		finish({
			ok: true,
			platforms,
			best,
			meta: { name: snapshot.scriptName, version: snapshot.version },
			error: null,
		})
	}
	catch (error) {
		finish({ ok: false, platforms: {}, best: null, meta: null, error: (error && error.message) || '音源加载失败' })
	}
}

main().catch(error => finish({ ok: false, platforms: {}, best: null, meta: null, error: (error && error.message) || '音源探测异常' }))
