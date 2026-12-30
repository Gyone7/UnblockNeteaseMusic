const { swallow } = require('../util/swallow')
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
const curatedSources = require('./curated-sources')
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
	['/assets/design-system.css', { file: path.join(__dirname, 'public', 'assets', 'design-system.css'), type: 'text/css; charset=utf-8' }],
	['/assets/favicon.svg', { file: path.join(__dirname, 'public', 'assets', 'favicon.svg'), type: 'image/svg+xml; charset=utf-8' }],
])
for (const name of ['IBMPlexSans-400.woff2', 'IBMPlexSans-500.woff2', 'IBMPlexSans-600.woff2', 'IBMPlexMono-400.woff2', 'IBMPlexMono-500.woff2']) {
	ASSET_FILES.set(`/assets/fonts/${name}`, {
		file: path.join(__dirname, 'public', 'assets', 'fonts', name),
		type: 'font/woff2',
	})
}
// 前端按功能拆成 5 个脚本（00 基础 → 40 测试），按顺序加载。
// 只暴露固定白名单，避免把 assets 目录变成任意文件读取。
for (const name of ['00-core.js', '10-github.js', '20-updates.js', '30-logs.js', '40-test.js']) {
	ASSET_FILES.set(`/assets/js/${name}`, {
		file: path.join(__dirname, 'public', 'assets', 'js', name),
		type: 'text/javascript; charset=utf-8',
	})
}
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
	try { sourceCount = sources.entries().length } catch (error) { swallow('admin/index.js#1', error) }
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
		// order 是客户端菜单的真实顺序（升序，前端反转后从 Master 到标准）；
		// 桌面客户端 3.1.43 实测 5 档，不能按 rank 排。
		qualityMeta: {
			rank: quality.QUALITY_RANK,
			label: QUALITY_LABEL,
			order: quality.CLIENT_QUALITIES.slice(),
			// 客户端档位 -> 实际取链档位：前端据此把 master 格子挂到 jymaster
			// 列、hires 格子挂到 hires 列，列内不再空白。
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
	if (body && body.times !== undefined) {
		const rawList = Array.isArray(body.times) ? body.times : String(body.times || '').split(/[,，\s]+/)
		const entries = rawList.map(value => String(value == null ? '' : value).trim()).filter(Boolean)
		if (!entries.length) {
			return json(res, 400, { ok: false, error: '请至少填写一个检索时间（HH:MM，例如 03:00）' })
		}
		const invalid = entries.find(value => {
			const match = /^(\d{1,2}):(\d{2})$/.exec(value)
			return !match || Number(match[1]) > 23 || Number(match[2]) > 59
		})
		if (invalid) {
			return json(res, 400, { ok: false, error: `时间格式不对：${invalid}（用 HH:MM，00:00–23:59，例如 03:00）` })
		}
	}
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

// ---- 精选音源站同步 ----
// 清单读取、下载、本地沙箱复测与导入都是后台任务；页面轮询 state 看进度。
on('GET', '/api/curated/state', ({ res }) => json(res, 200, curatedSources.status()))

on('POST', '/api/curated/settings', async ({ req, res }) => {
	const body = await readJson(req)
	const settings = curatedSources.saveSettings(body || {})
	return json(res, 200, { ok: true, settings, nextRunAt: curatedSources.status().nextRunAt })
})

on('POST', '/api/curated/sync', async ({ req, res }) => {
	const body = await readJson(req)
	if (curatedSources.isRunning()) return json(res, 409, { ok: false, error: '已有精选源同步任务正在运行', progress: curatedSources.status().progress })
	curatedSources.sync({
		siteId: body.siteId ? String(body.siteId) : '',
		limit: body.limit,
		trigger: 'manual',
	}).catch(() => {})
	return json(res, 200, { ok: true, started: true, progress: curatedSources.status().progress })
})

on('POST', '/api/curated/stop', ({ res }) => {
	const result = curatedSources.stop()
	return json(res, 200, Object.assign({ ok: true }, result, { progress: curatedSources.status().progress }))
})

on('POST', '/api/curated/sites/save', async ({ req, res }) => {
	const body = await readJson(req)
	const site = curatedSources.saveSite(body || {})
	return json(res, 200, { ok: true, site, sites: curatedSources.status().sites })
})

on('POST', '/api/curated/sites/remove', async ({ req, res }) => {
	const body = await readJson(req)
	if (!body.id) return json(res, 400, { ok: false, error: '缺少站点 ID' })
	const result = curatedSources.removeSite(body.id)
	return json(res, 200, Object.assign({ ok: true }, result, { sites: curatedSources.status().sites }))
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

on('POST', '/api/sources/recheck', async ({ req, res }) => {
	const body = await readJson(req)
	const names = batchNames(body)
	if (!names.length) return json(res, 400, { ok: false, error: '缺少要复测的音源' })
	const snapshot = autoPipeline.enqueue(names)
	if (!snapshot.enabled) return json(res, 200, { ok: false, error: '自动体检流水线未启用' })
	return json(res, 200, { ok: true, queued: names, auto: snapshot, state: statePayload() })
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
	const mode = body.mode === 'overwrite' ? 'overwrite' : 'normal'
	try {
		const result = await updates.applyUpdate(body.name, { mode })
		if (result.ok) {
			urlCache.clear()
			autoPipeline.enqueue([body.name])
		}
		return json(res, 200, Object.assign({ state: statePayload() }, result))
	}
	catch (error) {
		return json(res, 400, {
			ok: false,
			error: (error && error.message) || '更新失败',
			code: error && error.code || null,
			canOverwrite: Boolean(error && error.canOverwrite),
			remoteName: error && error.remoteName || null,
			remoteAuthor: error && error.remoteAuthor || null,
			canAuto: error && error.canOverwrite === true ? true : undefined,
		})
	}
})

on('PUT', '/api/sources', async ({ query, req, res }) => {
	const requested = query.name || 'source.js'
	const body = await readBody(req)
	try {
		// Drop-in uploads must never silently replace an unrelated source that
		// happens to share the filename. Keep the old file and create `-2` instead.
		// Serialize with GitHub auto-pulls that may supersede the same @name family.
		const scriptName = sources.suggestedName(body) || requested
		const lockKey = `source:${sources.sanitizeName(scriptName) || scriptName}`
		const result = await sourceService.withMutationLock(lockKey, () => {
			const name = sources.uniqueName(requested, body) || requested
			return sourceService.importSource(name, body)
		})
		autoPipeline.enqueue([result.name])
		return json(res, 200, { ok: true, ...result, meta: updates.metaOf(result.name), state: statePayload() })
	}
	catch (error) {
		// 透传服务层归类的状态码/错误码：重复内容冲突 409 CONFLICT、
		// 内容超限 413、参数/内容非法 400；不再统一降级成 400。
		const publicError = errors.toPublic(error)
		return json(res, publicError.status, {
			ok: false,
			code: publicError.code,
			status: publicError.status,
			error: publicError.error,
		})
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
			const validation = sources.validateSourceContent(text)
			// Derive the filename from the script's @name (falling back to the URL
			// path) and never overwrite an unrelated script that shares it.
			// Serialize with GitHub auto-pulls that may supersede the same @name family.
			const scriptName = sources.suggestedName(text)
			const requested = body.name || scriptName || filenameFromUrl(raw)
			const lockLabel = scriptName || requested
			const lockKey = `source:${sources.sanitizeName(lockLabel) || lockLabel}`
			const result = await sourceService.withMutationLock(lockKey, () => {
				const name = sources.uniqueName(requested, text) || requested
				return sourceService.importSource(name, text)
			})
			results.push({
				url: raw,
				ok: true,
				...result,
				kind: 'script',
				warnings: validation.warnings,
				meta: updates.metaOf(result.name),
			})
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

// 清空已停用音源：前端 disabledCard 的「全部删除」按钮调用。按服务端
// .disabled/ 目录的实际内容删除，不依赖前端列表，避免列表过期时漏删或报“找不到”。
on('POST', '/api/sources/delete-disabled', async ({ req, res }) => {
	await readJson(req)
	const names = sources.listDisabled().map(item => item.name)
	if (!names.length) return json(res, 200, { ok: false, error: '没有已停用的音源', removed: [], failed: [], state: statePayload() })
	const result = sourceService.removeSources(names, { disabled: true })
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
		catch (error) { swallow('admin/index.js#2', error) }
	})
	const keepAlive = setInterval(() => {
		try { res.write(': keep-alive\n\n') }
		catch (error) { swallow('admin/index.js#3', error) }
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
	const result = logs.query(options)
	return json(res, 200, Object.assign(result, {
		storage: logs.storageInfo(),
		max: logs.limits().max,
		limits: logs.limits(),
	}))
})

on('GET', '/api/logs/export', ({ query, res }) => {
	const format = String(query.format || 'json').toLowerCase()
	const result = logs.exportData(query, format === 'csv' ? 'csv' : 'json')
	// Chrome 15x turns any `text/csv` response carrying `Content-Disposition`
	// (attachment *or* inline) into a download and hands fetch/XHR an empty 204,
	// which broke the console export button. The fetch path passes `inline=1` and
	// gets the filename from a plain header; direct links keep the attachment
	// disposition so the browser still saves the file by name.
	const inline = String(query.inline || '') === '1'
	const headers = {
		'Content-Type': result.contentType,
		'Content-Length': Buffer.byteLength(result.body),
		'X-Export-Filename': result.filename,
		'Cache-Control': 'no-store, no-cache, must-revalidate',
		'Pragma': 'no-cache',
		'Expires': '0',
	}
	if (!inline) headers['Content-Disposition'] = 'attachment; filename="' + result.filename + '"'
	res.writeHead(200, headers)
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

// 取消正在运行的音源测试：只置中止位，让 tester 自己收尾（阻止后续结果，
// 但保留已完成的部分）。页面下次打开仍能看到已完成的格子。
on('POST', '/api/test/cancel', ({ res }) => {
	if (!activeTest || !activeTest.control) {
		return json(res, 200, { ok: true, cancelled: false, message: '没有正在运行的测试' })
	}
	activeTest.control.aborted = true
	return json(res, 200, { ok: true, cancelled: true, message: '已请求取消，正在收尾' })
})

// 弱源跳过：全量扫描连续 0 通过的源会被短暂移出测试池。这里把名单和
// “跳过多久/多久算长期弱源”一起下发，让管理台能直接看到原因并恢复，
// 而不是只在结果里少几行。
on('GET', '/api/test/weak', ({ res }) =>
	json(res, 200, Object.assign({ ok: true }, tester.weakSkipReport()))
)

on('POST', '/api/test/weak/settings', async ({ req, res }) => {
	const body = await readJson(req)
	const settings = tester.setWeakSkipSettings({ retestHours: body.retestHours, longWeakDays: body.longWeakDays })
	return json(res, 200, { ok: true, settings })
})

on('POST', '/api/test/weak/reset', async ({ req, res }) => {
	const body = await readJson(req)
	const result = tester.resetWeakSkip(body.sourceFile)
	return json(res, 200, Object.assign({ ok: true }, result))
})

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
	const rawSource = q.source
	const sourceScope = Array.isArray(rawSource)
		? Array.from(new Set(rawSource.map(name => String(name || '').trim()).filter(Boolean)))
		: (String(rawSource || 'all').trim() || 'all')
	const multiSource = Array.isArray(sourceScope) && sourceScope.length > 1
	// 整表扫描不再按固定 4 分钟截止：33 个音源 × 5 平台 × 全部音质实测约需
	// 10～15 分钟，固定 240s 会在第 12 个音源左右强行中止。按源数给足预算
	//（每源 90 秒，最少 4 分钟、最多 1 小时），既不提前停，也保留兜底超时。
	let sourceCount = 1
	if (sourceScope === 'all') {
		try { sourceCount = Math.max(1, sources.sortedEntries().length) }
		catch (error) { sourceCount = 1 }
	}
	else if (Array.isArray(sourceScope)) sourceCount = Math.max(1, sourceScope.length)
	const fallbackTimeout = sourceScope === 'all' || multiSource
		? Math.min(3600000, Math.max(240000, sourceCount * 90000))
		: 180000
	const totalTimeout = Number.isFinite(requestedTimeout)
		? Math.max(1000, Math.min(3600000, requestedTimeout))
		: fallbackTimeout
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
	const timeoutMessage = `音源测试总超时（${Math.round(totalTimeout / 1000)}s）`
	const timer = setTimeout(() => {
		if (finished || activeTest !== token) return
		control.aborted = true
		control.abortReason = timeoutMessage
		// 不要直接写自定义 error 事件：浏览器收到 error 会立刻关闭 SSE，
		// 服务端 onClose 随即调用 testResults.finish()，结果里会留下
		// running=false 且 done=null 的半截报告。这里只置中止位，让 tester
		// 在当前请求返回后正常发出带 aborted 的 done 帧，保存完整部分结果。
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
		scope: sourceScope,
		platform: q.platform || 'all',
		quality: q.quality || 'all',
		keyword: q.keyword || '晴天',
		keywordWy: q.keywordWy || '十年',
		totalTimeout,
		concurrency: Math.max(1, Math.min(16, Number(q.concurrency) || 6)),
		// skipWeak=0：用户点“全部重测本批（含弱源）”时绕过自动跳过。
		skipWeakSources: q.skipWeak === '0' ? false : true,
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
			try { res.end() } catch (error) { swallow('admin/index.js#5', error) }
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
			try { sourceService.reconcileTestResults() } catch (error) { swallow('admin/index.js#6', error) }
			scheduler.start()
			qualityProbe.start()
			try { autoPipeline.start() } catch (error) { swallow('admin/index.js#7', error) }
			try { require('./capability-warmer').start() } catch (error) { swallow('admin/index.js#8', error) }
			try { github.startAutoPull() } catch (error) { swallow('admin/index.js#9', error) }
			try { githubAuto.startScheduler() } catch (error) { swallow('admin/index.js#10', error) }
			try { curatedSources.startScheduler() } catch (error) { swallow('admin/index.js#11', error) }
			console.log(`LX admin UI running @ http://${adminConfig.bind}:${adminConfig.port}`)
			resolve(server)
		})
	})

module.exports = { start, handle, statePayload, healthPayload }
