'use strict'

// 页面/后端解耦回归测试：验证声明式路由表 + 补齐的 8 条缺失路由 +
// /api/state 下发的音质元数据与路由策略选项（前端解耦的单一数据来源）。
//
// 隔离策略：所有持久化模块（sources / routing-config / runtime-health）都通过
// LX_SOURCES_DIR 与 LX_ROUTING_CONFIG_FILE 落到临时目录，不污染真实 sources/。

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const adminPath = require.resolve('../src/admin/index')

// 一个极小的 req/res 模拟：req 是 EventEmitter（readBody 依赖 on('data'/'end'/'error')），
// res 捕获 writeHead/end。body 在下一个宏任务再 emit，保证 readBody 已注册监听器。
const invoke = (admin, method, pathname, { body = '', query = {} } = {}) =>
	new Promise(resolve => {
		let status = 0
		let headers = {}
		let payload = ''
		const res = {
			writeHead(code, h) { status = code; headers = h || headers },
			end(data) {
				payload = typeof data === 'string' ? data : ''
				resolve({ status, headers, payload, json: safeJson(payload) })
			},
			write(data) { payload += data },
			writableEnded: false,
			on() { return this },
			removeListener() {},
		}
		const req = new EventEmitter()
		req.method = method
		req.url = pathname + (Object.keys(query).length ? '?' + new URLSearchParams(query).toString() : '')
		req.headers = {}
		req.destroy = () => req.emit('error', new Error('aborted'))
		setImmediate(() => {
			if (body != null && body !== '') req.emit('data', Buffer.from(body))
			req.emit('end')
		})
		admin.handle(req, res)
	})

const safeJson = text => {
	try { return JSON.parse(text) } catch (error) { return null }
}

const setup = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-routing-'))
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	delete require.cache[adminPath]
	const admin = require(adminPath)
	return { dir, admin }
}

const teardown = dir => {
	fs.rmSync(dir, { recursive: true, force: true })
	delete process.env.LX_SOURCES_DIR
	delete process.env.LX_ROUTING_CONFIG_FILE
	delete require.cache[adminPath]
}

test('statePayload 下发 qualityMeta / qualityBans，不再下发平台顺序与格子冷却', () => {
	const { dir, admin } = setup()
	try {
		const payload = admin.statePayload()
		// 音质元数据：rank 单一来源（前后端不再各自硬编码）
		assert.equal(typeof payload.qualityMeta, 'object')
		assert.equal(typeof payload.qualityMeta.rank, 'object')
		assert.equal(typeof payload.qualityMeta.label, 'object')
		assert.ok(Array.isArray(payload.qualityMeta.order))
		assert.equal(payload.qualityMeta.rank.flac, 6)
		assert.equal(payload.qualityMeta.rank.master, 10)
		assert.equal(payload.qualityMeta.label.flac, 'FLAC', '前端删除硬编码后中文标签应由后端下发')
		assert.equal(payload.qualityMeta.label.hires, 'Hi-Res')
		assert.equal(payload.qualityMeta.label.atmos_plus, 'Atmos+')
		// order 按 rank 升序
		const rank = payload.qualityMeta.rank
		const sorted = [...payload.qualityMeta.order].sort((a, b) => (rank[a] - rank[b]) || a.localeCompare(b))
		assert.deepEqual(payload.qualityMeta.order, sorted)
		// 前端已不再渲染路由策略下拉框，state 里也不再下发这份死数据
		assert.equal('routingOptions' in payload, false)
		// 管理台端口以实际配置为准，前端不再硬编码 8088
		assert.equal(payload.adminPort, 8088)
		assert.equal(payload.proxyPort, '8080')
		// 音源×音质封禁是唯一路由排除来源
		assert.equal(typeof payload.qualityBans, 'object')
		assert.ok(Array.isArray(payload.qualityBans.pairs))
		assert.equal(payload.qualityBans.failureLimit, 3)
		assert.equal(typeof payload.qualityProbe, 'object')
		assert.ok('intervalMs' in payload.qualityProbe)
		// 导入后的自动流水线状态随 state 下发，前端据此显示解析中/体检中/已隔离
		assert.equal(typeof payload.auto, 'object')
		assert.ok(Array.isArray(payload.auto.jobs))
		assert.equal(payload.auto.enabled, true)
		assert.equal('platformOrder' in payload, false)
		assert.equal('platformRouting' in payload, false)
		assert.equal('cells' in payload, false)
	} finally {
		teardown(dir)
	}
})

test('qualityMeta.rank 与 provider/lx/quality.QUALITY_RANK 完全一致', () => {
	const { dir, admin } = setup()
	try {
		const quality = require('../src/provider/lx/quality')
		const payload = admin.statePayload()
		assert.deepEqual(payload.qualityMeta.rank, quality.QUALITY_RANK)
	} finally {
		teardown(dir)
	}
})

test('声明式路由：未注册路径返回 404 而非抛错', async () => {
	const { dir, admin } = setup()
	try {
		const result = await invoke(admin, 'GET', '/api/does-not-exist')
		assert.equal(result.status, 404)
		assert.equal(result.json.ok, false)
	} finally {
		teardown(dir)
	}
})

test('URL 导入按脚本 @name 命名，且不同脚本同名时不覆盖已有文件', async t => {
	const { dir, admin } = setup()
	const updates = require('../src/admin/updates')
	const bodies = {
		'https://example.com/api/script/lx?key=a': '/** @name 甲音源 */\nglobalThis.lx = { request() {} }\n',
		'https://example.com/api/script/lx?key=b': '/** @name 甲音源 */\nglobalThis.lx = { request() { return 2 } }\n',
	}
	t.mock.method(updates, 'fetchPublicText', async target => ({ text: bodies[target] }))
	try {
		const first = await invoke(admin, 'POST', '/api/sources/import-url', {
			body: JSON.stringify({ urls: ['https://example.com/api/script/lx?key=a'] }),
		})
		assert.equal(first.json.ok, true)
		assert.equal(first.json.results[0].name, '甲音源.js')

		const second = await invoke(admin, 'POST', '/api/sources/import-url', {
			body: JSON.stringify({ urls: ['https://example.com/api/script/lx?key=b'] }),
		})
		assert.equal(second.json.ok, true)
		assert.equal(second.json.results[0].name, '甲音源-2.js')
		assert.deepEqual(
			fs.readdirSync(dir).filter(name => name.endsWith('.js')).sort(),
			['甲音源-2.js', '甲音源.js'],
		)
		assert.match(fs.readFileSync(path.join(dir, '甲音源.js'), 'utf8'), /request\(\) \{\}/)
	}
	finally { teardown(dir) }
})

test('URL 导入使用安全下载器并限制批量数量', async t => {
	const { dir, admin } = setup()
	const updates = require('../src/admin/updates')
	const content = '/** @name imported */\nglobalThis.lx = { request() {} }\n'
	const targets = []
	t.mock.method(updates, 'fetchPublicText', async target => {
		targets.push(target)
		return { text: content }
	})
	try {
		const result = await invoke(admin, 'POST', '/api/sources/import-url', {
			body: JSON.stringify({ url: 'https://example.com/source.js', name: '../../safe.js' }),
		})
		assert.equal(result.status, 200)
		assert.equal(result.json.ok, true)
		assert.equal(result.json.results[0].name, 'safe.js')
		assert.equal(fs.existsSync(path.join(dir, 'safe.js')), true)
		assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.js')), ['safe.js'])
		assert.deepEqual(targets, ['https://example.com/source.js'])
		const many = await invoke(admin, 'POST', '/api/sources/import-url', {
			body: JSON.stringify({ urls: Array.from({ length: 21 }, (_, i) => `https://example.com/${i}.js`) }),
		})
		assert.equal(many.status, 400)
		assert.equal(targets.length, 1)
	}
	finally { teardown(dir) }
})

test('JSON 输入拒绝非对象，批量操作拒绝超量名称', async () => {
	const { dir, admin } = setup()
	try {
		const primitive = await invoke(admin, 'POST', '/api/sources/disable', { body: 'null' })
		assert.equal(primitive.status, 400)
		const many = await invoke(admin, 'POST', '/api/sources/disable', {
			body: JSON.stringify({ names: Array.from({ length: 101 }, (_, i) => `${i}.js`) }),
		})
		assert.equal(many.status, 400)
	}
	finally { teardown(dir) }
})

test('POST /api/sources/delete-batch 无名称时返回 400', async () => {
	const { dir, admin } = setup()
	try {
		const result = await invoke(admin, 'POST', '/api/sources/delete-batch', { body: '{}' })
		assert.equal(result.status, 400)
		assert.equal(result.json.ok, false)
	} finally {
		teardown(dir)
	}
})

test('GET /api/sources/duplicates 空目录返回空分组', async () => {
	const { dir, admin } = setup()
	try {
		const result = await invoke(admin, 'GET', '/api/sources/duplicates')
		assert.equal(result.status, 200)
		assert.equal(result.json.ok, true)
		assert.deepEqual(result.json.groups, [])
		assert.equal(result.json.extras, 0)
	} finally {
		teardown(dir)
	}
})

test('POST /api/sources/dedupe 空目录返回 moved: []', async () => {
	const { dir, admin } = setup()
	try {
		const result = await invoke(admin, 'POST', '/api/sources/dedupe', { body: '{}' })
		assert.equal(result.status, 200)
		assert.equal(result.json.ok, true)
		assert.deepEqual(result.json.moved, [])
		assert.equal(typeof result.json.state, 'object')
	} finally {
		teardown(dir)
	}
})

test('POST /api/cells/reset 无 source 清空冷却且返回新 state', async () => {
	const { dir, admin } = setup()
	try {
		const result = await invoke(admin, 'POST', '/api/cells/reset', { body: '{}' })
		assert.equal(result.status, 200)
		assert.equal(result.json.ok, true)
		assert.equal(typeof result.json.state, 'object')
	} finally {
		teardown(dir)
	}
})

test('POST /api/routing/config 应用预设并回写 state', async () => {
	const { dir, admin } = setup()
	try {
		const result = await invoke(admin, 'POST', '/api/routing/config', {
			body: JSON.stringify({ preset: 'quality' }),
		})
		assert.equal(result.status, 200)
		assert.equal(result.json.ok, true)
		assert.equal(result.json.state.routingConfig.preset, 'quality')
	} finally {
		teardown(dir)
	}
})

test('POST /api/routing/config/reset 恢复默认策略', async () => {
	const { dir, admin } = setup()
	try {
		await invoke(admin, 'POST', '/api/routing/config', { body: JSON.stringify({ preset: 'quality' }) })
		const result = await invoke(admin, 'POST', '/api/routing/config/reset', { body: '{}' })
		assert.equal(result.status, 200)
		assert.equal(result.json.ok, true)
		assert.equal(result.json.state.routingConfig.preset, 'balanced')
	} finally {
		teardown(dir)
	}
})

test('GET /api/routing/config/export 导出不含 updatedAt 的策略', async () => {
	const { dir, admin } = setup()
	try {
		const result = await invoke(admin, 'GET', '/api/routing/config/export')
		assert.equal(result.status, 200)
		assert.equal(result.json.ok, true)
		assert.equal(typeof result.json.config, 'object')
		assert.equal('updatedAt' in result.json.config, false)
	} finally {
		teardown(dir)
	}
})

test('POST /api/routing/config/import 用 config 覆盖并回写 state', async () => {
	const { dir, admin } = setup()
	try {
		const exported = await invoke(admin, 'GET', '/api/routing/config/export')
		exported.json.config.preset = 'speed'
		const result = await invoke(admin, 'POST', '/api/routing/config/import', {
			body: JSON.stringify({ config: exported.json.config }),
		})
		assert.equal(result.status, 200)
		assert.equal(result.json.ok, true)
		assert.equal(result.json.state.routingConfig.preset, 'speed')
	} finally {
		teardown(dir)
	}
})

test('handler 对不存在的 method+path 组合返回 404（POST 到仅 GET 的路由）', async () => {
	const { dir, admin } = setup()
	try {
		const result = await invoke(admin, 'POST', '/api/sources/duplicates', { body: '{}' })
		assert.equal(result.status, 404)
	} finally {
		teardown(dir)
	}
})
