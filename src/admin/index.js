const http = require('http')
const fs = require('fs')
const path = require('path')
const url = require('url')

const errors = require('../errors')
const config = require('../config')
const metrics = require('../metrics')
const sources = require('./sources')
const sourceService = require('./source-service')
const tester = require('./tester')
const testResults = require('./test-results')
const github = require('./github')
const logs = require('./logs')
const runtimeHealth = require('../provider/lx/runtime-health')
const platformHealth = require('../provider/lx/platform-health')
const cellHealth = require('../provider/lx/cell-health')
const urlCache = require('../provider/lx/url-cache')
const updates = require('./updates')
const scheduler = require('./scheduler')
const routingConfig = require('../routing-config')
const quality = require('../provider/lx/quality')

let activeTest = null

const adminConfig = config.admin
const MAX_IMPORT_BYTES = config.admin.maxImportBytes
const HTML_FILE = path.join(__dirname, 'public', 'index.html')
const ASSET_FILES = new Map([
	['/assets/admin.css', { file: path.join(__dirname, 'public', 'assets', 'admin.css'), type: 'text/css; charset=utf-8' }],
	['/assets/admin.js', { file: path.join(__dirname, 'public', 'assets', 'admin.js'), type: 'text/javascript; charset=utf-8' }],
])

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

// JSON 请求体解析：读 body 后 JSON.parse，空 body 回退为 {}。
const readJson = async req => {
	const body = JSON.parse((await readBody(req)) || '{}')
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new errors.AppError('BAD_REQUEST', 'JSON 请求体必须是对象')
	}
	return body
}

const json = (res, code, data) => {
	res.writeHead(code, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store, no-cache, must-revalidate',
		'Pragma': 'no-cache',
		'Expires': '0',
	})
	res.end(JSON.stringify(data))
}

// 音质元数据单一来源：rank 取自 provider/lx/quality.js 的 QUALITY_RANK（前后端
// 不再各自硬编码一份），label 是 UI 呈现文本，收敛在后端下发给前端。
const QUALITY_LABEL = {
	'32k': '32k', '64k': '64k', '128k': '128k', '192k': '192k', '256k': '256k', '320k': '320k',
	flac: '无损', flac24bit: '24bit', '24bit': '24bit', jyeffect: '高清臻音',
	atmos: '空间音频', atmos_plus: '全景声', sky: '沉浸环绕', vivid: '全景声',
	hires: 'Hi-Res', master: '母带', jymaster: '母带',
}

// 路由策略下拉框的呈现文案（与音质 badge 的短标签不同，独立一份）。
const FLOOR_LABEL = {
	'128k': '128k 及以上',
	'192k': '192k 及以上',
	'320k': '320k 及以上',
	flac: 'FLAC 及以上',
	flac24bit: 'FLAC 24bit 及以上',
	hires: 'Hi-Res 及以上',
	jymaster: '母带（master）',
}
const PREFERENCE_LABEL = {
	follow: '跟随客户端请求',
	flac: '无损请求优先 FLAC',
	hires: '无损请求优先 Hi-Res',
	master: '无损请求优先母带',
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
		// 路由策略与格子冷却快照：前端取链路由页与音源卡片此前读 null，功能降级。
		routingConfig: routingConfig.publicSnapshot(),
		cells: cellHealth.snapshot(),
		// 音质元数据：rank/label/order 单一来源，前端不再硬编码排序与中文名。
		qualityMeta: {
			rank: quality.QUALITY_RANK,
			label: QUALITY_LABEL,
			order: Object.keys(quality.QUALITY_RANK)
				.sort((a, b) => (quality.QUALITY_RANK[a] - quality.QUALITY_RANK[b]) || a.localeCompare(b)),
		},
		// 路由策略下拉框选项：值来自 routing-config 的权威列表，文案由后端提供。
		routingOptions: {
			floors: [{ value: '', label: '不限制' }].concat(
				routingConfig.QUALITY_FLOORS.map(value => ({ value, label: FLOOR_LABEL[value] || value }))
			),
			preferences: routingConfig.QUALITY_PREFERENCES.map(value => ({
				value, label: PREFERENCE_LABEL[value] || value,
			})),
		},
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

// 声明式路由表：把原先 40+ 个 if(method && pathname) 链收敛成一张可检索的表，
// 便于注册新路由、单测和静态审计，行为与原实现逐条对齐。
const routes = new Map()
const on = (method, pathname, handler) => routes.set(`${method} ${pathname}`, handler)

on('GET', '/metrics', ({ res }) => {
	// Prometheus scrape endpoint. Text format, cheap: no probing, no source test.
	res.writeHead(200, {
		'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
		'Cache-Control': 'no-store, no-cache, must-revalidate',
	})
	res.end(metrics.render())
})

on('GET', '/health', ({ res }) => json(res, 200, healthPayload()))

const serveHtml = ({ res }) => {
	const html = fs.readFileSync(HTML_FILE, 'utf8')
	res.writeHead(200, {
		'Content-Type': 'text/html; charset=utf-8',
		'Cache-Control': 'no-store, no-cache, must-revalidate',
		'Pragma': 'no-cache',
		'Expires': '0',
	})
	res.end(html)
}
on('GET', '/', serveHtml)
on('GET', '/index.html', serveHtml)
for (const [pathname, asset] of ASSET_FILES) {
	on('GET', pathname, ({ res }) => {
		res.writeHead(200, {
			'Content-Type': asset.type,
			'Cache-Control': 'no-cache',
		})
		res.end(fs.readFileSync(asset.file))
	})
}

on('GET', '/api/state', ({ res }) => json(res, 200, statePayload()))

on('GET', '/api/platform/order', ({ res }) =>
	json(res, 200, { ok: true, order: platformHealth.getOrder(tester.PLATFORMS) })
)

on('POST', '/api/platform/order', async ({ req, res }) => {
	const body = await readJson(req)
	const order = platformHealth.setOrder(body.order || [])
	return json(res, 200, { ok: true, order, state: statePayload() })
})

// ---- GitHub 音源发现 / 分析 / 导入 / 定时拉取 ----
on('GET', '/api/github/status', ({ res }) =>
	json(res, 200, Object.assign({ ok: true }, github.status()))
)

on('POST', '/api/github/discover', async ({ req, res }) => {
	const body = await readJson(req)
	const result = await github.discover(body)
	return json(res, 200, Object.assign({ ok: true }, result))
})

on('GET', '/api/github/repos', ({ res }) => {
	const items = github.repoList()
	return json(res, 200, { ok: true, total: items.length, items })
})

on('POST', '/api/github/repos/remove', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.repo) return json(res, 400, { ok: false, error: '缺少 repo' })
	github.removeRepo(body.repo)
	return json(res, 200, { ok: true, total: github.repoList().length })
})

on('POST', '/api/github/analyze', async ({ req, res }) => {
	const body = await readJson(req)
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
})

on('POST', '/api/github/import', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.repo || !Array.isArray(body.items) || !body.items.length) {
		return json(res, 400, { ok: false, error: '缺少 repo 或待导入脚本' })
	}
	const result = await github.importItems(body)
	return json(res, 200, Object.assign({ state: statePayload() }, result))
})

on('POST', '/api/github/repos/pull', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.repo) return json(res, 400, { ok: false, error: '缺少 repo' })
	const result = await github.runRepoPull({ repo: body.repo })
	return json(res, 200, Object.assign({ ok: true, status: github.status() }, result || {}))
})

on('POST', '/api/github/pull', async ({ req, res }) => {
	const body = await readJson(req)
	const result = body.full ? await github.pull(body) : await github.runPull(body)
	return json(res, 200, Object.assign({ ok: true, status: github.status() }, result || {}))
})

on('POST', '/api/github/auto', async ({ req, res }) => {
	const body = await readJson(req)
	return json(res, 200, Object.assign({ ok: true, status: github.setAuto(body) }))
})

// ---- 音源管理 ----
on('GET', '/api/sources/disabled', ({ res }) =>
	json(res, 200, { ok: true, items: sources.listDisabled() })
)

const batchNames = body => {
	const names = (Array.isArray(body.names) ? body.names : [body.name]).filter(name => typeof name === 'string' && name)
	if (names.length > 100) throw new errors.AppError('BAD_REQUEST', '单次最多操作 100 个音源')
	return names
}

on('POST', '/api/sources/disable', async ({ req, res }) => {
	const body = await readJson(req)
	const names = batchNames(body)
	const result = sourceService.disableSources(names)
	return json(res, 200, { ok: result.disabled.length > 0, disabled: result.disabled, failed: result.failed, state: statePayload() })
})

on('POST', '/api/sources/enable', async ({ req, res }) => {
	const body = await readJson(req)
	const names = batchNames(body)
	const enabled = []
	const failed = []
	for (const name of names) {
		try { enabled.push(sourceService.enableSource(name)) }
		catch (error) { failed.push({ name, error: (error && error.message) || '恢复失败' }) }
	}
	return json(res, 200, { ok: enabled.length > 0, enabled, failed, state: statePayload() })
})

on('POST', '/api/sources/prune', async ({ req, res }) => {
	const body = await readJson(req)
	const health = sources.readHealth()
	let names = Array.isArray(body.names) ? body.names.filter(Boolean) : []
	if (!names.length) {
		names = Object.keys(health).filter(name => {
			const record = health[name]
			return record && record.ok === false && Number(record.total) > 0
		})
	}
	const result = sourceService.disableSources(names)
	return json(res, 200, { ok: true, disabled: result.disabled, failed: result.failed, state: statePayload() })
})

on('GET', '/api/sources/updates', async ({ query, res }) => {
	const result = await updates.checkAll({ force: query.force === '1' })
	return json(res, 200, Object.assign({ ok: true }, result))
})

on('POST', '/api/sources/inspect', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.name) return json(res, 400, { ok: false, error: '缺少音源名称' })
	const result = await tester.inspectSource(body.name, { loadTimeout: 12000 })
	return json(res, result.ok ? 200 : 400, Object.assign({}, result, { state: statePayload() }))
})

on('POST', '/api/sources/update', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.name) return json(res, 400, { ok: false, error: '缺少音源名称' })
	try {
		const result = await updates.applyUpdate(body.name)
		if (result.ok) urlCache.clear()
		return json(res, 200, Object.assign({ state: statePayload() }, result))
	}
	catch (error) {
		return json(res, 400, { ok: false, error: (error && error.message) || '更新失败' })
	}
})

on('PUT', '/api/sources', async ({ query, req, res }) => {
	const name = query.name || 'source.js'
	const body = await readBody(req)
	try {
		const result = sourceService.importSource(name, body)
		return json(res, 200, { ok: true, ...result, meta: updates.metaOf(result.name), state: statePayload() })
	}
	catch (error) {
		return json(res, 400, { ok: false, error: (error && error.message) || '导入失败' })
	}
})

on('POST', '/api/sources/import-url', async ({ req, res }) => {
	const body = await readJson(req)
	const urls = (Array.isArray(body.urls) ? body.urls : [body.url]).filter(Boolean)
	if (urls.length > 20) return json(res, 400, { ok: false, error: '单次最多导入 20 个地址' })
	const results = []
	for (const raw of urls) {
		try {
			const name = body.name || filenameFromUrl(raw)
			const target = importableUrl(raw)
			if (!target) throw new Error('仅支持 http/https 导入地址')
			const response = await updates.fetchPublicText(target, {
				timeoutMs: 15000,
				maxBytes: MAX_IMPORT_BYTES,
				headers: { 'User-Agent': 'unblockneteasemusic-admin', Accept: '*/*' },
			})
			const text = response.text
			if (!text || text.length < 10) throw new Error('响应内容为空')
			const result = sourceService.importSource(name, text)
			results.push({ url: raw, ok: true, ...result, meta: updates.metaOf(result.name) })
		}
		catch (error) {
			results.push({ url: raw, ok: false, error: error && error.message })
		}
	}
	return json(res, 200, { ok: results.some(item => item.ok), results, state: statePayload() })
})

on('POST', '/api/sources/activate', async ({ req, res }) => {
	const body = await readJson(req)
	const target = sources.resolveEntry(body.name)
	if (!target) return json(res, 404, { ok: false, error: '音源不存在: ' + body.name })
	const active = sources.activate(body.name)
	return json(res, 200, { ok: true, active, state: statePayload() })
})

on('POST', '/api/sources/rename', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.name || !body.nextName) return json(res, 400, { ok: false, error: '缺少原名称或新名称' })
	const oldName = body.name
	const name = sourceService.renameSource(oldName, body.nextName)
	return json(res, 200, { ok: true, oldName, name, state: statePayload() })
})

on('POST', '/api/sources/delete', async ({ req, res }) => {
	const body = await readJson(req)
	const removed = sourceService.removeSource(body.name, { disabled: Boolean(body.disabled) })
	return json(res, 200, { ok: true, removed, state: statePayload() })
})

// 批量删除：前端 srcBulkDeleteBtn 调用。此前缺失，落到 404。
on('POST', '/api/sources/delete-batch', async ({ req, res }) => {
	const body = await readJson(req)
	const names = batchNames(body)
	if (!names.length) return json(res, 400, { ok: false, error: '缺少音源名称' })
	const result = sourceService.removeSources(names)
	return json(res, 200, Object.assign({ ok: result.removed.length > 0 }, result, { state: statePayload() }))
})

// 扫描重复音源：前端 srcDedupeBtn 先查后确认。
on('GET', '/api/sources/duplicates', ({ res }) => {
	const groups = sources.duplicateGroups()
	const extras = groups.reduce((n, group) => n + group.extras.length, 0)
	return json(res, 200, { ok: true, groups, extras })
})

// 一键去重：多余文件移到 .disabled/dedupe-*/，可恢复。
on('POST', '/api/sources/dedupe', ({ res }) => {
	const result = sourceService.dedupeSources()
	return json(res, 200, Object.assign({ ok: true }, result, { state: statePayload() }))
})

// ---- 冷却 / 熔断重置 ----
// 无 source：清空格子冷却 + 音源熔断 + 平台冷却（不动手动平台顺序）。
// 有 source：只重置该音源的格子冷却与熔断。
on('POST', '/api/cells/reset', async ({ req, res }) => {
	const body = await readJson(req)
	const source = body.source || body.name || null
	if (!source) {
		cellHealth.reset()
		sources.sortedEntries().forEach(entry => runtimeHealth.reset(entry.name))
		platformHealth.reset()
	}
	else {
		cellHealth.reset(source, body.platform || null, body.quality || null)
		runtimeHealth.reset(source)
		platformHealth.removeSource(source)
	}
	return json(res, 200, { ok: true, state: statePayload() })
})

// ---- 取链路由策略 ----
on('POST', '/api/routing/config', async ({ req, res }) => {
	const body = await readJson(req)
	routingConfig.update(body)
	return json(res, 200, { ok: true, state: statePayload() })
})

on('GET', '/api/routing/config/export', ({ res }) =>
	json(res, 200, { ok: true, config: routingConfig.exportPolicy() })
)

on('POST', '/api/routing/config/import', async ({ req, res }) => {
	const body = await readJson(req)
	routingConfig.replaceConfig(body.config || body)
	return json(res, 200, { ok: true, state: statePayload() })
})

on('POST', '/api/routing/config/reset', ({ res }) => {
	routingConfig.reset()
	return json(res, 200, { ok: true, state: statePayload() })
})

// ---- 日志 ----
on('GET', '/api/logs/stream', ({ req, res }) => {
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
	let cleaned = false
	const cleanup = () => {
		if (cleaned) return
		cleaned = true
		clearInterval(keepAlive)
		unsubscribe()
	}
	res.on('close', cleanup)
})

on('GET', '/api/logs', ({ query, res }) => {
	const options = Object.assign({}, query, {
		pageSize: query.pageSize || query.limit,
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
})

on('GET', '/api/logs/export', ({ query, res }) => {
	const format = String(query.format || 'json').toLowerCase()
	const result = logs.exportData(query, format === 'csv' ? 'csv' : 'json')
	res.writeHead(200, {
		'Content-Type': result.contentType,
		'Content-Disposition': 'attachment; filename="' + result.filename + '"',
		'Cache-Control': 'no-store, no-cache, must-revalidate',
		'Pragma': 'no-cache',
		'Expires': '0',
	})
	res.end(result.body)
})

on('GET', '/api/logs/config', ({ res }) =>
	json(res, 200, {
		ok: true,
		limits: logs.limits(),
		bounds: logs.LIMIT_BOUNDS,
		defaults: logs.DEFAULT_LIMITS,
		storage: logs.storageInfo(),
	})
)

on('POST', '/api/logs/config', async ({ req, res }) => {
	const body = await readJson(req)
	const saved = logs.setLimits(body)
	return json(res, 200, { ok: true, limits: saved, stats: logs.summary() })
})

on('GET', '/api/logs/detail', ({ query, res }) => {
	const item = logs.detail(query.rid)
	if (!item) return json(res, 404, { ok: false, error: '日志不存在或已被清理' })
	return json(res, 200, { item })
})

on('POST', '/api/logs/clear', ({ res }) => {
	logs.clear()
	return json(res, 200, { ok: true, stats: logs.summary() })
})

// ---- 音源测试 ----
on('GET', '/api/test/results', ({ res }) =>
	json(res, 200, Object.assign({ ok: true }, testResults.snapshot()))
)

on('POST', '/api/test/results/clear', ({ res }) =>
	json(res, 200, Object.assign({ ok: true }, testResults.clear()))
)

on('GET', '/api/test/stream', async ({ query, req, res }) => {
	const sendError = message => {
		res.writeHead(200, {
			'Content-Type': 'text/event-stream; charset=utf-8',
			'Cache-Control': 'no-cache',
		})
		res.end(`event: error\ndata: ${JSON.stringify({ message })}\n\n`)
	}
	if (activeTest && query.replace !== 'true') {
		return sendError('已有音源测试正在运行，请等待完成或重新选择音源后重试')
	}
	if (activeTest) {
		activeTest.control.aborted = true
		activeTest = null
	}
	const token = { control: null }
	activeTest = token
	const q = query
	testResults.begin()
	res.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache',
		'Connection': 'keep-alive',
	})
	const requestedTimeout = Number(q.totalTimeout)
	const totalTimeout = Number.isFinite(requestedTimeout) ? Math.max(1000, Math.min(300000, requestedTimeout)) : 180000
	const control = { aborted: false }
	token.control = control
	let finished = false
	const emit = (event, data) => {
		// A replaced or disconnected run must not write into its successor's
		// persisted results, even if a third-party promise settles late.
		if (activeTest !== token) return
		// Always let the terminal `done` through after an abort so the
		// browser closes its EventSource and test-results is marked done.
		if (finished || (control.aborted && event !== 'done')) return
		testResults.record(event, data)
		try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
		catch (error) { control.aborted = true }
	}
	const timer = setTimeout(() => {
		if (finished || activeTest !== token) return
		control.aborted = true
		// Keep `finished` false: tester.run emits its terminal `done`
		// (test-results.running = false) when it notices the abort, and
		// emit() must still be allowed to write that frame. The finally
		// block below closes the stream right afterwards.
		try { res.write(`event: error\ndata: ${JSON.stringify({ message: `音源测试总超时（${Math.round(totalTimeout / 1000)}s），已取消` })}\n\n`) } catch (error) {}
		// Do NOT res.end() here: tester.run emits its terminal `done`
		// when it observes control.aborted, and the finally block
		// closes the stream right after run() returns.
	}, totalTimeout)
	const onClose = () => {
		if (finished || activeTest !== token) return
		control.aborted = true
		clearTimeout(timer)
		activeTest = null
		// Do not wait indefinitely for a third-party source operation to notice
		// cancellation: the persisted UI state must be usable immediately.
		testResults.finish()
	}
	res.on('close', onClose)
	const options = {
		scope: q.source || 'active',
		platform: q.platform || 'all',
		quality: q.quality || 'all',
		keyword: q.keyword || '晴天',
		keywordWy: q.keywordWy || '十年',
		totalTimeout,
		skipCooling: q.skipCooling !== 'false' && q.force !== 'true',
		concurrency: Math.max(1, Math.min(16, Number(q.concurrency) || 6)),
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
		if (activeTest === token) {
			activeTest = null
			testResults.finish()
		}
		res.removeListener('close', onClose)
		if (!res.writableEnded) {
			try { res.end() } catch (error) {}
		}
	}
})

const handle = async (req, res) => {
	const parsed = url.parse(req.url, true)
	const method = (req.method || 'GET').toUpperCase()
	const pathname = parsed.pathname
	metrics.recordAdmin(pathname, method)

	const handler = routes.get(`${method} ${pathname}`)
	if (!handler) {
		return json(res, 404, { ok: false, error: 'not found' })
	}
	try {
		await handler({ req, res, query: parsed.query })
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
