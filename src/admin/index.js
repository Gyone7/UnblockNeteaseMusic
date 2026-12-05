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
const autoPipeline = require('./auto-pipeline')
const testResults = require('./test-results')
const github = require('./github')
const githubAuto = require('./github-auto')
const logs = require('./logs')
const runtimeHealth = require('../provider/lx/runtime-health')
const qualityHealth = require('../provider/lx/quality-health')
const urlCache = require('../provider/lx/url-cache')
const updates = require('./updates')
const scheduler = require('./scheduler')
const qualityProbe = require('./quality-probe')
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
// 音质展示名统一由 quality.js 维护（与参考项目 QUALITY_LABELS 对齐），
// 管理台不再维护第二份，避免新增档位时前端缺中文名。
const QUALITY_LABEL = quality.QUALITY_LABELS

// Docker health probes must stay cheap. Do not call tester/update/probe here:
// /health is liveness, not a source test.
const healthPayload = () => {
	let sourceCount = 0
	try { sourceCount = sources.entries().length } catch (error) {}
	return {
		ok: true,
		status: 'ok',
		uptimeSec: Math.round(process.uptime()),
		sourceCount,
		updateCheck: scheduler.snapshot(),
		now: new Date().toISOString(),
	}
}

const statePayload = () => {
	const entries = sources.sortedEntries()
	const health = sources.readHealth()
	const runtime = runtimeHealth.snapshot(entries.map(entry => entry.name), { health })
	return {
		adminPort: config.admin.port,
		proxyPort: String(config.proxy.port || '').split(':')[0],
		sources: entries.map(entry => {
			const meta = updates.metaOf(entry.name) || {}
			const capabilities = sources.capabilitiesOf(entry.name)
			return Object.assign({
				name: entry.name, size: entry.size, mtime: entry.mtime,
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
		// Source×quality bans: the only routing exclusion in the admin UI.
		qualityBans: qualityHealth.snapshot(),
		qualityProbe: qualityProbe.status(),
		routing: {
			cells: sources.capabilityCells().length,
			capability: sources.capabilityStatus(),
			scheduler: require('../provider/lx/scheduler').stats(),
			memory: require('../provider/lx/quality-memory').stats(),
			prefetch: require('../provider/lx/prefetch').stats(),
			warmup: require('./capability-warmer').status(),
			activity: require('../provider/lx/activity').snapshot(),
		},
		disabled: sources.listDisabled(),
		// 导入后的自动流水线状态：前端据此显示“解析中 / 体检中 / 待复测 / 已隔离”。
		auto: autoPipeline.snapshot(),
		runtimeConfig: Object.assign({}, runtimeHealth.CONFIG, {
			urlCacheTtlMs: urlCache.TTL,
			maxAttempts: config.switch.maxAttempts,
			maxPerSource: config.switch.sourceTries,
		}),
		routingConfig: routingConfig.publicSnapshot(),
		// 音质元数据：rank/label/order 单一来源，前端不再硬编码排序与中文名。
		// order 只下发客户端菜单真能点、我们也真能交付的 5 档；内部阶梯
		// （hires/atmos/flac24bit 等）仍按全量 rank 参与取链，但不作为音质列
		// 展示，避免“取链顺序”里出现客户端根本没入口的空列。
		qualityMeta: {
			rank: quality.QUALITY_RANK,
			label: QUALITY_LABEL,
			order: quality.CLIENT_QUALITIES
				.slice()
				.sort((a, b) => (quality.QUALITY_RANK[a] - quality.QUALITY_RANK[b]) || a.localeCompare(b)),
			// 客户端档位 -> 实际取链档位：前端据此把 master 格子挂到 jymaster
			// 列、flac24bit 格子挂到 jyeffect 列，列内不再空白。
			stage: quality.CLIENT_STAGE,
			retired: Array.from(quality.RETIRED_QUALITIES),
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

// ---- Source×platform×quality bans ----
on('GET', '/api/quality-bans', ({ res }) =>
	json(res, 200, Object.assign({ ok: true }, qualityHealth.snapshot()))
)

on('POST', '/api/quality-bans/reset', async ({ req, res }) => {
	const body = await readJson(req)
	qualityHealth.reset(body.source || null, body.platform || null, body.quality || null)
	return json(res, 200, { ok: true, state: statePayload() })
})

on('POST', '/api/quality-bans/probe', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.source || !body.quality) return json(res, 400, { ok: false, error: 'source and quality are required' })
	const result = await tester.probeQuality(body.source, body.platform || null, body.quality, { sourceTimeout: body.sourceTimeout })
	return json(res, 200, { ok: true, result, state: statePayload() })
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
	const names = Array.isArray(body.repos) ? body.repos : (body.repo ? [body.repo] : [])
	if (!names.length) return json(res, 400, { ok: false, error: '缺少 repo' })
	let removed = 0
	for (const name of names) removed += github.removeRepo(name).removed
	return json(res, 200, { ok: true, removed, total: github.repoList().length })
})

on('POST', '/api/github/repos/remove-unanalyzed', ({ res }) => {
	const result = github.removeUnanalyzed()
	return json(res, 200, Object.assign({ ok: true, total: github.repoList().length }, result))
})

on('POST', '/api/github/repos/analyze-all', async ({ req, res }) => {
	const body = await readJson(req)
	const result = github.startBatchAnalysis(body || {})
	return json(res, 200, Object.assign({ ok: true, status: github.status() }, result))
})

on('POST', '/api/github/repos/analyze-all/stop', ({ res }) => {
	const result = github.stopBatchAnalysis()
	return json(res, 200, Object.assign({ ok: true, status: github.status() }, result))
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
		if (stored) return json(res, 200, Object.assign({ ok: true, stale: true, warn: (error && error.message) || '分析失败' }, github.decorateAnalysis(stored)))
		throw error
	}
})

on('POST', '/api/github/import', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.repo || !Array.isArray(body.items) || !body.items.length) {
		return json(res, 400, { ok: false, error: '缺少 repo 或待导入脚本' })
	}
	const result = await github.importItems(body)
	const imported = (result.imported || []).map(item => item.name).filter(Boolean)
	if (imported.length) autoPipeline.enqueue(imported)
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

// ---- 自动音源检索（新版页面）----
// 定时点由页面自定义；扫描/批量重新拉取都是后台任务，页面轮询 state 看进度。
on('GET', '/api/github/auto/state', ({ res }) =>
	json(res, 200, Object.assign({ ok: true }, githubAuto.status()))
)

on('POST', '/api/github/auto/settings', async ({ req, res }) => {
	const body = await readJson(req)
	const settings = githubAuto.saveSettings(body || {})
	return json(res, 200, { ok: true, settings, nextRunAt: githubAuto.status().nextRunAt })
})

on('POST', '/api/github/auto/scan', async ({ res }) => {
	// 后台跑，立刻返回；页面用 /state 轮询进度。
	githubAuto.scan().catch(() => {})
	return json(res, 200, { ok: true, started: true, progress: githubAuto.status().progress })
})

on('POST', '/api/github/auto/refresh', async ({ req, res }) => {
	const body = await readJson(req)
	const repos = Array.isArray(body.repos) ? body.repos : (body.repo ? [body.repo] : [])
	githubAuto.refresh(repos).catch(() => {})
	return json(res, 200, { ok: true, started: true, progress: githubAuto.status().progress })
})

on('POST', '/api/github/auto/stop', ({ res }) => {
	const result = githubAuto.stop()
	return json(res, 200, Object.assign({ ok: true }, result, { progress: githubAuto.status().progress }))
})

on('POST', '/api/github/auto/remove', async ({ req, res }) => {
	const body = await readJson(req)
	const repos = Array.isArray(body.repos) ? body.repos : (body.repo ? [body.repo] : [])
	if (!repos.length) return json(res, 400, { ok: false, error: '请选择要删除的仓库' })
	const result = githubAuto.removeRepos(repos)
	return json(res, 200, Object.assign({ ok: true }, result))
})

// ---- 音源管理 ----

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
	if (enabled.length) autoPipeline.enqueue(enabled)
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
		if (result.ok) {
			urlCache.clear()
			autoPipeline.enqueue([body.name])
		}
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
		autoPipeline.enqueue([result.name])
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
			const target = importableUrl(raw)
			if (!target) throw new Error('仅支持 http/https 导入地址')
			const response = await updates.fetchPublicText(target, {
				timeoutMs: 15000,
				maxBytes: MAX_IMPORT_BYTES,
				headers: { 'User-Agent': 'unblockneteasemusic-admin', Accept: '*/*' },
			})
			const text = response.text
			if (!text || text.length < 10) throw new Error('响应内容为空')
			// Derive the filename from the script's @name (falling back to the URL
			// path) and never overwrite an unrelated script that shares it.
			const requested = body.name || sources.suggestedName(text) || filenameFromUrl(raw)
			const name = body.name ? requested : (sources.uniqueName(requested, text) || requested)
			const result = sourceService.importSource(name, text)
			results.push({ url: raw, ok: true, ...result, meta: updates.metaOf(result.name) })
		}
		catch (error) {
			results.push({ url: raw, ok: false, error: error && error.message })
		}
	}
	const imported = results.filter(item => item.ok && item.name).map(item => item.name)
	if (imported.length) autoPipeline.enqueue(imported)
	return json(res, 200, { ok: results.some(item => item.ok), results, state: statePayload() })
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
// exact = 字节完全相同；named = 同一 @name 下的多个版本（-2、-3 堆积）。
on('GET', '/api/sources/duplicates', ({ res }) => {
	const report = sources.duplicateReport()
	return json(res, 200, Object.assign({ ok: true }, report))
})

// 一键去重：多余文件移到 .disabled/dedupe-*/，可恢复。
on('POST', '/api/sources/dedupe', async ({ req, res }) => {
	const body = await readJson(req)
	const mode = body.mode === 'name' || body.mode === 'exact' ? body.mode : 'all'
	const names = Array.isArray(body.names) ? body.names.filter(n => typeof n === 'string' && n) : null
	const result = sourceService.dedupeSources(names && names.length ? { mode, names } : { mode })
	return json(res, 200, Object.assign({ ok: true }, result, { state: statePayload() }))
})

// ---- Source×platform×quality ban reset ----
// No source: clear every ban. With source: clear every banned cell of that
// source. `platform` narrows it to that platform; `quality` to one cell.
on('POST', '/api/cells/reset', async ({ req, res }) => {
	const body = await readJson(req)
	const source = body.source || body.name || null
	qualityHealth.reset(source, body.platform || null, body.quality || null)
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
	// An all-source sweep now runs each source's platforms serially at a
	// rate-limit-safe pace. Ten sources can legitimately take ~3 minutes when
	// several upstreams hit their 12s timeout, so leave a little more room than
	// the old single-source default without weakening the per-source cap.
	const fallbackTimeout = (q.source || 'all') === 'all' ? 240000 : 180000
	const totalTimeout = Number.isFinite(requestedTimeout) ? Math.max(1000, Math.min(300000, requestedTimeout)) : fallbackTimeout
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
		scope: q.source || 'all',
		platform: q.platform || 'all',
		quality: q.quality || 'all',
		keyword: q.keyword || '晴天',
		keywordWy: q.keywordWy || '十年',
		totalTimeout,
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
			try { sourceService.reconcileTestResults() } catch (error) {}
			scheduler.start()
			qualityProbe.start()
			try { autoPipeline.start() } catch (error) {}
			try { require('./capability-warmer').start() } catch (error) {}
			try { github.startAutoPull() } catch (error) {}
			try { githubAuto.startScheduler() } catch (error) {}
			console.log(`LX admin UI running @ http://${adminConfig.bind}:${adminConfig.port}`)
			resolve(server)
		})
	})

module.exports = { start, handle, statePayload, healthPayload }
