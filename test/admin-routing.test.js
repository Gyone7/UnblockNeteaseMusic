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
		// order 必须是客户端真实菜单顺序（升序），前端反转后从 Master 到标准。
		assert.deepEqual(payload.qualityMeta.order, ['128k', '320k', 'flac', 'hires', 'jymaster'])
		assert.deepEqual([...payload.qualityMeta.order].reverse(), ['jymaster', 'hires', 'flac', '320k', '128k'])
		assert.equal(payload.qualityMeta.stage.hires, 'hires')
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

test('不存在音源：inspect 返回 400，delete/rename 返回 404 SOURCE_NOT_FOUND，不再归为 500', async () => {
	const { dir, admin } = setup()
	try {
		const inspect = await invoke(admin, 'POST', '/api/sources/inspect', {
			body: JSON.stringify({ name: '__missing__.js' }),
		})
		assert.equal(inspect.status, 400)
		assert.equal(inspect.json.ok, false)
		assert.match(inspect.json.error, /音源不存在/)

		const del = await invoke(admin, 'POST', '/api/sources/delete', {
			body: JSON.stringify({ name: '__missing__.js' }),
		})
		assert.equal(del.status, 404)
		assert.equal(del.json.code, 'SOURCE_NOT_FOUND')

		const rename = await invoke(admin, 'POST', '/api/sources/rename', {
			body: JSON.stringify({ name: '__missing__.js', nextName: 'renamed.js' }),
		})
		assert.equal(rename.status, 404)
		assert.equal(rename.json.code, 'SOURCE_NOT_FOUND')

		const disable = await invoke(admin, 'POST', '/api/sources/disable', {
			body: JSON.stringify({ name: '__missing__.js' }),
		})
		// 批量停用按逐条失败回填，不抛 500；缺失项进入 failed[]。
		assert.equal(disable.status, 200)
		assert.equal(disable.json.ok, false)
		assert.equal(disable.json.failed.length, 1)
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

test('URL 导入与上传按脚本 @name 使用音源变更锁，避免和自动拉取并发替换', async t => {
	const { dir, admin } = setup()
	const updates = require('../src/admin/updates')
	const sourceService = require('../src/admin/source-service')
	t.mock.method(updates, 'fetchPublicText', async () => ({
		text: '/** @name 并发锁音源 */\nglobalThis.lx = { request() {} }\n',
	}))
	const locks = []
	t.mock.method(sourceService, 'withMutationLock', async (key, action) => {
		locks.push(key)
		return action()
	})
	try {
		const viaUrl = await invoke(admin, 'POST', '/api/sources/import-url', {
			body: JSON.stringify({ url: 'https://example.com/lock.js' }),
		})
		assert.equal(viaUrl.json.ok, true)
		assert.equal(viaUrl.json.results[0].name, '并发锁音源.js')
		const viaUpload = await invoke(admin, 'PUT', '/api/sources?name=upload-lock.js', {
			body: '/** @name 并发锁音源 */\nglobalThis.lx = { request() { return 2 } }\n',
		})
		assert.equal(viaUpload.json.ok, true)
		assert.equal(viaUpload.json.name, 'upload-lock.js')
		assert.deepEqual(locks, ['source:并发锁音源.js', 'source:并发锁音源.js'])
	}
	finally { teardown(dir) }
})

test('URL 导入兼容 window.lx 且缺少 @name 时按链接文件名兜底', async t => {
	const { dir, admin } = setup()
	const updates = require('../src/admin/updates')
	const content = 'window.lx = { request() {} }\n// ' + 'legacy-padding '.repeat(30) + '\n'
	t.mock.method(updates, 'fetchPublicText', async target => {
		assert.equal(target, 'https://example.com/legacy-source.js')
		return { text: content }
	})
	try {
		const result = await invoke(admin, 'POST', '/api/sources/import-url', {
			body: JSON.stringify({ url: 'https://example.com/legacy-source.js' }),
		})
		assert.equal(result.json.ok, true)
		assert.equal(result.json.results[0].name, 'legacy-source.js')
		assert.equal(result.json.results[0].kind, 'script')
		assert.equal(fs.readFileSync(path.join(dir, 'legacy-source.js'), 'utf8'), content)
		assert.equal(result.json.results[0].meta.name, null)
	}
	finally { teardown(dir) }
})

test('URL 导入显式同名但内容不同时不覆盖已有文件', async t => {
	const { dir, admin } = setup()
	const updates = require('../src/admin/updates')
	const bodies = {
		'https://example.com/one.js': '/** @name first */\nglobalThis.lx = { request() {} }\n// ' + 'first '.repeat(40),
		'https://example.com/two.js': '/** @name second */\nglobalThis.lx = { request() { return 2 } }\n// ' + 'second '.repeat(40),
	}
	t.mock.method(updates, 'fetchPublicText', async target => ({ text: bodies[target] }))
	try {
		const first = await invoke(admin, 'POST', '/api/sources/import-url', {
			body: JSON.stringify({ url: 'https://example.com/one.js', name: 'safe.js' }),
		})
		assert.equal(first.json.results[0].name, 'safe.js')
		const second = await invoke(admin, 'POST', '/api/sources/import-url', {
			body: JSON.stringify({ url: 'https://example.com/two.js', name: 'safe.js' }),
		})
		assert.equal(second.json.ok, true)
		assert.equal(second.json.results[0].name, 'safe-2.js')
		assert.match(fs.readFileSync(path.join(dir, 'safe.js'), 'utf8'), /@name first/)
		assert.match(fs.readFileSync(path.join(dir, 'safe-2.js'), 'utf8'), /@name second/)
	}
	finally { teardown(dir) }
})

test('本地上传同名但内容不同时不覆盖已有文件', async t => {
	const { dir, admin } = setup()
	try {
		const first = await invoke(admin, 'PUT', '/api/sources?name=upload.js', {
			body: '/** @name upload first */\nglobalThis.lx = { request() {} }\n// ' + 'first '.repeat(40),
		})
		assert.equal(first.json.ok, true)
		assert.equal(first.json.name, 'upload.js')
		const second = await invoke(admin, 'PUT', '/api/sources?name=upload.js', {
			body: '/** @name upload second */\nglobalThis.lx = { request() { return 2 } }\n// ' + 'second '.repeat(40),
		})
		assert.equal(second.json.ok, true)
		assert.equal(second.json.name, 'upload-2.js')
		assert.match(fs.readFileSync(path.join(dir, 'upload.js'), 'utf8'), /upload first/)
		assert.match(fs.readFileSync(path.join(dir, 'upload-2.js'), 'utf8'), /upload second/)
	}
	finally { teardown(dir) }
})

test('重复内容导入透传 409 CONFLICT，不再降级成 400', async t => {
	const { dir, admin } = setup()
	try {
		const content = '/** @name dup source */\nglobalThis.lx = { request() {} }\n// ' + 'padding '.repeat(40)
		const first = await invoke(admin, 'PUT', '/api/sources?name=dup.js', { body: content })
		assert.equal(first.status, 200)
		assert.equal(first.json.ok, true)

		const duplicate = await invoke(admin, 'PUT', '/api/sources?name=dup-again.js', { body: content })
		assert.equal(duplicate.status, 409)
		assert.equal(duplicate.json.code, 'CONFLICT')
		assert.equal(duplicate.json.status, 409)
		assert.match(duplicate.json.error, /已存在相同内容的音源/)
		// 去重跳过：目录里仍只有第一份音源，没有写入重复文件。
		assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.js')), ['dup.js'])
	}
	finally { teardown(dir) }
})

test('非法路由策略导入返回 400 BAD_REQUEST，且当前配置不被改写', async t => {
	const { dir, admin } = setup()
	try {
		const before = await invoke(admin, 'GET', '/api/routing/config/export')
		assert.equal(before.status, 200)

		const invalid = await invoke(admin, 'POST', '/api/routing/config/import', {
			body: JSON.stringify({
				config: {
					platforms: 'not-an-array',
					quality: { floor: 'nonexistent-quality' },
					budgets: { candidateBudgetMs: 'abc' },
					blocked: 'notarray',
				},
			}),
		})
		assert.equal(invalid.status, 400)
		assert.equal(invalid.json.code, 'BAD_REQUEST')
		assert.match(invalid.json.error, /参数必须是数字：abc/)

		const after = await invoke(admin, 'GET', '/api/routing/config/export')
		assert.equal(after.status, 200)
		assert.deepEqual(after.json.config, before.json.config, '非法导入不得改写当前生效配置')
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
