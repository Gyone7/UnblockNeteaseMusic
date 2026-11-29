const http = require('http')
const fs = require('fs')
const path = require('path')
const url = require('url')

const errors = require('../errors')
const config = require('../config')
const metrics = require('../metrics')
const sources = require('./sources')
const tester = require('./tester')
const testResults = require('./test-results')
const github = require('./github')
const logs = require('./logs')
const runtimeHealth = require('../provider/lx/runtime-health')
const platformHealth = require('../provider/lx/platform-health')
const urlCache = require('../provider/lx/url-cache')
const updates = require('./updates')
const scheduler = require('./scheduler')
const request = require('../request')

const adminConfig = config.admin
const MAX_IMPORT_BYTES = config.admin.maxImportBytes
const HTML_FILE = path.join(__dirname, 'public', 'index.html')

const readBody = (req, limit = config.admin.bodyMaxBytes) =>
	new Promise((resolve, reject) => {
		const chunks = []
		let size = 0
		req.on('data', chunk => {
			size += chunk.length
			if (size > limit) {
				req.destroy()
				reject(new errors.AppError('PAYLOAD_TOO_LARGE', '请求体超过大小限制'))
				return
			}
			chunks.push(chunk)
		})
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
		req.on('error', reject)
	})

const json = (res, code, data) => {
	res.writeHead(code, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store, no-cache, must-revalidate',
		'Pragma': 'no-cache',
		'Expires': '0',
	})
	res.end(JSON.stringify(data))
}

// Docker health probes must stay cheap. Do not call tester/update/probe here:
// /health is liveness, not a source test.
const healthPayload = () => {
	const activeName = sources.getActiveName()
	let sourceCount = 0
	try { sourceCount = sources.entries().length } catch (error) {}
	return {
		ok: true,
		status: 'ok',
		uptimeSec: Math.round(process.uptime()),
		activeSource: activeName,
		sourceCount,
		updateCheck: scheduler.snapshot(),
		now: new Date().toISOString(),
	}
}

const statePayload = () => {
	const activeName = (sources.activeEntry() || {}).name || null
	const entries = sources.sortedEntries()
	const health = sources.readHealth()
	const runtime = runtimeHealth.snapshot(entries.map(entry => entry.name), { active: activeName, health })
	return {
		active: activeName,
		allActive: true,
		sources: entries.map(entry => {
			const meta = updates.metaOf(entry.name) || {}
			const capabilities = sources.capabilitiesOf(entry.name)
			return Object.assign({
				name: entry.name, size: entry.size, mtime: entry.mtime, active: entry.active,
				displayName: meta.name || entry.name,
				description: meta.description || null,
				author: meta.author || null,
				homepage: meta.homepage || null,
				version: meta.version || null,
				updateUrl: meta.updateUrl || null,
				metaWarnings: meta.warnings || [],
				capabilities,
			}, { health: sources.healthOf(entry.name), runtime: runtime[entry.name] || null })
		}),
		platforms: tester.PLATFORMS.map(code => ({ code, name: tester.PLATFORM_NAMES[code] || code })),
		qualities: tester.QUALITIES,
		runtime,
		// Platform-level routing order learned from real playback results.
		platformOrder: platformHealth.getOrder(tester.PLATFORMS),
		platformRouting: platformHealth.snapshot(tester.PLATFORMS),
		platformConfig: platformHealth.CONFIG,
		disabled: sources.listDisabled(),
		runtimeConfig: Object.assign({}, runtimeHealth.CONFIG, {
			urlCacheTtlMs: urlCache.TTL,
			maxAttempts: config.switch.maxAttempts,
			maxPerSource: config.switch.sourceTries,
		}),
	}
}

const filenameFromUrl = raw => {
	try {
		const parsed = new URL(raw)
		let base = path.basename(parsed.pathname) || 'source.js'
		base = base.split('?')[0]
		if (!base.toLowerCase().endsWith('.js')) base += '.js'
		return base
	}
	catch (error) {
		return 'source-' + Date.now() + '.js'
	}
}

// Import-by-URL is a server-side fetch, so keep it to plain HTTP(S) and reject
// file:// or other schemes that could read local resources.
const importableUrl = raw => {
	try {
		const parsed = new URL(String(raw || ''))
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
		return parsed.href
	}
	catch (error) {
		return null
	}
}

const handle = async (req, res) => {
	const parsed = url.parse(req.url, true)
	const pathname = parsed.pathname
	const method = (req.method || 'GET').toUpperCase()
	metrics.recordAdmin(pathname, method)

	try {
		// Prometheus scrape endpoint. Text format, cheap: no probing, no source test.
		if (method === 'GET' && pathname === '/metrics') {
			res.writeHead(200, {
				'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
				'Cache-Control': 'no-store, no-cache, must-revalidate',
			})
			res.end(metrics.render())
			return
		}

		if (method === 'GET' && pathname === '/health') {
			return json(res, 200, healthPayload())
		}

		if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
			const html = fs.readFileSync(HTML_FILE, 'utf8')
			res.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				'Cache-Control': 'no-store, no-cache, must-revalidate',
				'Pragma': 'no-cache',
				'Expires': '0',
			})
			res.end(html)
			return
		}

		if (method === 'GET' && pathname === '/api/state') {
			return json(res, 200, statePayload())
		}

		if (method === 'GET' && pathname === '/api/platform/order') {
			return json(res, 200, { ok: true, order: platformHealth.getOrder(tester.PLATFORMS) })
		}

		if (method === 'POST' && pathname === '/api/platform/order') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const order = platformHealth.setOrder(body.order || [])
			return json(res, 200, { ok: true, order, state: statePayload() })
		}

		// GitHub 音源发现 / 分析 / 导入 / 定时拉取
		if (method === 'GET' && pathname === '/api/github/status') {
			return json(res, 200, Object.assign({ ok: true }, github.status()))
		}

		if (method === 'POST' && pathname === '/api/github/discover') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const result = await github.discover(body)
			return json(res, 200, Object.assign({ ok: true }, result))
		}

		if (method === 'GET' && pathname === '/api/github/repos') {
			const items = github.repoList()
			return json(res, 200, { ok: true, total: items.length, items })
		}

		if (method === 'POST' && pathname === '/api/github/repos/remove') {
			const body = JSON.parse((await readBody(req)) || '{}')
			if (!body.repo) return json(res, 400, { ok: false, error: '缺少 repo' })
			github.removeRepo(body.repo)
			return json(res, 200, { ok: true, total: github.repoList().length })
		}

		if (method === 'POST' && pathname === '/api/github/analyze') {
			const body = JSON.parse((await readBody(req)) || '{}')
			if (!body.repo) return json(res, 400, { ok: false, error: '缺少 repo' })
			try {
				const result = await github.analyzeRepo(body)
				return json(res, 200, Object.assign({ ok: true }, result))
			}
			catch (error) {
				// 网络/限流失效时退回登记簿里上次的分析结果，保证按钮永远有反馈
				const stored = github.storedAnalysis(body.repo)
				if (stored) return json(res, 200, Object.assign({ ok: true, stale: true, warn: (error && error.message) || '分析失败' }, stored))
				throw error
			}
		}

		if (method === 'POST' && pathname === '/api/github/import') {
			const body = JSON.parse((await readBody(req)) || '{}')
			if (!body.repo || !Array.isArray(body.items) || !body.items.length) {
				return json(res, 400, { ok: false, error: '缺少 repo 或待导入脚本' })
			}
			const result = await github.importItems(body)
			return json(res, 200, Object.assign({ state: statePayload() }, result))
		}

		if (method === 'POST' && pathname === '/api/github/repos/pull') {
			const body = JSON.parse((await readBody(req)) || '{}')
			if (!body.repo) return json(res, 400, { ok: false, error: '缺少 repo' })
			const result = await github.runRepoPull({ repo: body.repo })
			return json(res, 200, Object.assign({ ok: true, status: github.status() }, result || {}))
		}

		if (method === 'POST' && pathname === '/api/github/pull') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const result = body.full ? await github.pull(body) : await github.runPull(body)
			return json(res, 200, Object.assign({ ok: true, status: github.status() }, result || {}))
		}

		if (method === 'POST' && pathname === '/api/github/auto') {
			const body = JSON.parse((await readBody(req)) || '{}')
			return json(res, 200, Object.assign({ ok: true, status: github.setAuto(body) }))
		}

		if (method === 'GET' && pathname === '/api/sources/disabled') {
			return json(res, 200, { ok: true, items: sources.listDisabled() })
		}

		if (method === 'POST' && pathname === '/api/sources/disable') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const names = (Array.isArray(body.names) ? body.names : [body.name]).filter(Boolean)
			const disabled = []
			const failed = []
			for (const name of names) {
				try { disabled.push(sources.disable(name)) }
				catch (error) { failed.push({ name, error: (error && error.message) || '停用失败' }) }
			}
			if (disabled.length) urlCache.clear()
			return json(res, 200, { ok: disabled.length > 0, disabled, failed, state: statePayload() })
		}

		if (method === 'POST' && pathname === '/api/sources/enable') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const names = (Array.isArray(body.names) ? body.names : [body.name]).filter(Boolean)
			const enabled = []
			const failed = []
			for (const name of names) {
				try { enabled.push(sources.enable(name)) }
				catch (error) { failed.push({ name, error: (error && error.message) || '恢复失败' }) }
			}
			return json(res, 200, { ok: enabled.length > 0, enabled, failed, state: statePayload() })
		}

		if (method === 'POST' && pathname === '/api/sources/prune') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const health = sources.readHealth()
			let names = Array.isArray(body.names) ? body.names.filter(Boolean) : []
			if (!names.length) {
				names = Object.keys(health).filter(name => {
					const record = health[name]
					return record && record.ok === false && Number(record.total) > 0
				})
			}
			const disabled = []
			const failed = []
			for (const name of names) {
				try { disabled.push(sources.disable(name)) }
				catch (error) { failed.push({ name, error: (error && error.message) || '停用失败' }) }
			}
			if (disabled.length) urlCache.clear()
			return json(res, 200, { ok: true, disabled, failed, state: statePayload() })
		}

		if (method === 'GET' && pathname === '/api/sources/updates') {
			const result = await updates.checkAll({ force: parsed.query.force === '1' })
			return json(res, 200, Object.assign({ ok: true }, result))
		}

		if (method === 'POST' && pathname === '/api/sources/inspect') {
			const body = JSON.parse((await readBody(req)) || '{}')
			if (!body.name) return json(res, 400, { ok: false, error: '缺少音源名称' })
			const result = await tester.inspectSource(body.name, { loadTimeout: 12000 })
			return json(res, result.ok ? 200 : 400, Object.assign({}, result, { state: statePayload() }))
		}

		if (method === 'POST' && pathname === '/api/sources/update') {
			const body = JSON.parse((await readBody(req)) || '{}')
			if (!body.name) return json(res, 400, { ok: false, error: '缺少音源名称' })
			try {
				const result = await updates.applyUpdate(body.name)
				if (result.ok) urlCache.clear()
				return json(res, 200, Object.assign({ state: statePayload() }, result))
			}
			catch (error) {
				return json(res, 400, { ok: false, error: (error && error.message) || '更新失败' })
			}
		}

		if (method === 'GET' && pathname === '/api/logs/stream') {
			res.writeHead(200, {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-store, no-cache, must-revalidate',
				'Connection': 'keep-alive',
				'X-Accel-Buffering': 'no',
			})
			res.write('retry: 1500\n\n')
			const unsubscribe = logs.subscribe(() => {
				try { res.write('event: logs-update\ndata: {}\n\n') }
				catch (error) {}
			})
			const keepAlive = setInterval(() => {
				try { res.write(': keep-alive\n\n') }
				catch (error) {}
			}, 15000)
		 if (keepAlive.unref) keepAlive.unref()
			const cleanup = () => {
				clearInterval(keepAlive)
				unsubscribe()
			}
			req.on('close', cleanup)
			res.on('close', cleanup)
			return
		}

		if (method === 'GET' && pathname === '/api/logs') {
			const options = Object.assign({}, parsed.query, {
				pageSize: parsed.query.pageSize || parsed.query.limit,
			})
			const result = logs.paged(options)
			return json(res, 200, Object.assign(result, {
				stats: logs.summary(options),
				counts: logs.counted(options),
				facets: logs.facets(options),
				storage: logs.storageInfo(),
				max: logs.limits().max,
				limits: logs.limits(),
			}))
		}

		if (method === 'GET' && pathname === '/api/logs/export') {
			const format = String(parsed.query.format || 'json').toLowerCase()
			const result = logs.exportData(parsed.query, format === 'csv' ? 'csv' : 'json')
			res.writeHead(200, {
				'Content-Type': result.contentType,
				'Content-Disposition': 'attachment; filename="' + result.filename + '"',
				'Cache-Control': 'no-store, no-cache, must-revalidate',
				'Pragma': 'no-cache',
				'Expires': '0',
			})
			res.end(result.body)
			return
		}

		if (method === 'GET' && pathname === '/api/logs/config') {
			return json(res, 200, {
				ok: true,
				limits: logs.limits(),
				bounds: logs.LIMIT_BOUNDS,
				defaults: logs.DEFAULT_LIMITS,
				storage: logs.storageInfo(),
			})
		}

		if (method === 'POST' && pathname === '/api/logs/config') {
			const body = JSON.parse(await readBody(req) || '{}')
			const saved = logs.setLimits(body)
			return json(res, 200, { ok: true, limits: saved, stats: logs.summary() })
		}

		if (method === 'GET' && pathname === '/api/logs/detail') {
			const item = logs.detail(parsed.query.rid)
			if (!item) return json(res, 404, { ok: false, error: '日志不存在或已被清理' })
			return json(res, 200, { item })
		}

		if (method === 'POST' && pathname === '/api/logs/clear') {
			logs.clear()
			return json(res, 200, { ok: true, stats: logs.summary() })
		}

		if (method === 'PUT' && pathname === '/api/sources') {
			const name = parsed.query.name || 'source.js'
			const body = await readBody(req)
			try {
				const hadActive = Boolean(sources.activeEntry())
				const existed = Boolean(sources.resolveEntry(sources.sanitizeName(name)))
				const saved = sources.save(name, body)
				if (existed) {
					runtimeHealth.reset(saved)
					sources.removeCapabilities(saved)
				}
				const autoActivated = !hadActive && sources.getActiveName() === saved
				return json(res, 200, { ok: true, name: saved, autoActivated, meta: updates.metaOf(saved), state: statePayload() })
			}
			catch (error) {
				return json(res, 400, { ok: false, error: (error && error.message) || '导入失败' })
			}
		}

		if (method === 'POST' && pathname === '/api/sources/import-url') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const urls = (Array.isArray(body.urls) ? body.urls : [body.url]).filter(Boolean)
			const results = []
			for (const raw of urls) {
				try {
					const name = body.name || filenameFromUrl(raw)
					const target = importableUrl(raw)
					if (!target) throw new Error('仅支持 http/https 导入地址')
					const response = await request('GET', target, {}, null)
					const text = await response.body()
					if (!text || text.length < 10) throw new Error('响应内容为空')
					if (Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) throw new Error('导入文件超过 8MB，已拒绝')
					const hadActive = Boolean(sources.activeEntry())
					const existed = Boolean(sources.resolveEntry(sources.sanitizeName(name)))
					const saved = sources.save(name, text)
					if (existed) {
						runtimeHealth.reset(saved)
						sources.removeCapabilities(saved)
					}
					const autoActivated = !hadActive && sources.getActiveName() === saved
					results.push({ url: raw, ok: true, name: saved, autoActivated, meta: updates.metaOf(saved) })
				}
				catch (error) {
					results.push({ url: raw, ok: false, error: error && error.message })
				}
			}
			return json(res, 200, { ok: results.some(item => item.ok), results, state: statePayload() })
		}

		if (method === 'POST' && pathname === '/api/sources/activate') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const target = sources.resolveEntry(body.name)
			if (!target) return json(res, 404, { ok: false, error: '音源不存在: ' + body.name })
			const active = sources.activate(body.name)
			return json(res, 200, { ok: true, active, state: statePayload() })
		}

		if (method === 'POST' && pathname === '/api/sources/rename') {
			const body = JSON.parse((await readBody(req)) || '{}')
			if (!body.name || !body.nextName) return json(res, 400, { ok: false, error: '缺少原名称或新名称' })
			const oldName = body.name
			const name = sources.rename(oldName, body.nextName)
			runtimeHealth.migrate(oldName, name)
			return json(res, 200, { ok: true, oldName, name, state: statePayload() })
		}

		if (method === 'POST' && pathname === '/api/sources/delete') {
			const body = JSON.parse((await readBody(req)) || '{}')
			const removed = sources.remove(body.name)
			runtimeHealth.remove(removed)
			urlCache.clear()
			return json(res, 200, { ok: true, removed, state: statePayload() })
		}

		if (method === 'GET' && pathname === '/api/test/results') {
			return json(res, 200, Object.assign({ ok: true }, testResults.snapshot()))
		}

		if (method === 'POST' && pathname === '/api/test/results/clear') {
			return json(res, 200, Object.assign({ ok: true }, testResults.clear()))
		}

		if (method === 'GET' && pathname === '/api/test/stream') {
			const q = parsed.query
			testResults.begin()
			res.writeHead(200, {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-cache',
				'Connection': 'keep-alive',
			})
			const control = { aborted: false }
			let finished = false
			const emit = (event, data) => {
				// Always let the terminal `done` through after an abort so the
				// browser closes its EventSource and test-results is marked done.
				if (finished || (control.aborted && event !== 'done')) return
				testResults.record(event, data)
				try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
				catch (error) { control.aborted = true }
			}
			const timer = setTimeout(() => {
				if (finished) return
				control.aborted = true
				// Keep `finished` false: tester.run emits its terminal `done`
				// (test-results.running = false) when it notices the abort, and
				// emit() must still be allowed to write that frame. The finally
				// block below closes the stream right afterwards.
				try { res.write(`event: error\ndata: ${JSON.stringify({ message: '音源测试总超时（180s），已取消' })}\n\n`) } catch (error) {}
				// Do NOT res.end() here: tester.run emits its terminal `done`
				// when it observes control.aborted, and the finally block
				// closes the stream right after run() returns.
			}, 180000)
			const onClose = () => {
				if (finished) return
				control.aborted = true
				clearTimeout(timer)
			}
			res.on('close', onClose)
			const options = {
				scope: q.source || 'active',
				platform: q.platform || 'all',
				quality: q.quality || 'all',
				keyword: q.keyword || '晴天',
				keywordWy: q.keywordWy || '十年',
				totalTimeout: 180000,
			}
			try {
				await tester.run(options, emit, control)
			}
			catch (error) {
				emit('error', { message: error && error.message })
			}
			finally {
				finished = true
				clearTimeout(timer)
				testResults.finish()
				res.removeListener('close', onClose)
				if (!res.writableEnded) {
					try { res.end() } catch (error) {}
				}
			}
			return
		}

		return json(res, 404, { ok: false, error: 'not found' })
	}
	catch (error) {
		const publicError = errors.toPublic(error)
		return json(res, publicError.status, publicError)
	}
}

const start = () =>
	new Promise((resolve, reject) => {
		const server = http.createServer(handle)
		server.on('error', reject)
		server.listen(adminConfig.port, adminConfig.bind, () => {
			scheduler.start()
			try { github.startAutoPull() } catch (error) {}
			console.log(`LX admin UI running @ http://${adminConfig.bind}:${adminConfig.port}`)
			resolve(server)
		})
	})

module.exports = { start, handle, statePayload, healthPayload }
