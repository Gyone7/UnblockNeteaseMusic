'use strict'

// 弱源跳过 v2 回归：默认设置、重测窗口、长期弱源、settings clamp、手动解除。
// 与 admin-routing.test.js 相同，全部落到 LX_SOURCES_DIR 临时目录，不污染真实 sources/。

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const testerPath = require.resolve('../src/admin/tester')
const adminPath = require.resolve('../src/admin/index')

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
		req.headers = body ? { 'content-type': 'application/json' } : {}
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

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

const setup = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-weak-skip-'))
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	process.env.LX_ADMIN_AUTO_PIPELINE = '0'
	delete require.cache[testerPath]
	delete require.cache[adminPath]
	const tester = require(testerPath)
	const admin = require(adminPath)
	return { dir, tester, admin }
}

const SOURCE_DIR = path.join(__dirname, '..', 'sources')

const seed = (dir, { retestHours = 12, longWeakDays = 30, zeroStreak = 2, lastFullRunAt = Date.now() - HOUR, firstZeroAt = Date.now() - 40 * DAY } = {}) => {
	const file = 'weak-fixture-a.js'
	// 复制一个真实音源脚本：availableSources 只认带 [script] 标记的 JS，
	// 空壳文件会让 resolveTargets('all') 认为“没有可用音源”。
	const realFile = fs.readdirSync(SOURCE_DIR).find(name => name.endsWith('.js') && !name.startsWith('.'))
	fs.copyFileSync(path.join(SOURCE_DIR, realFile), path.join(dir, file))
	const stat = fs.statSync(path.join(dir, file))
	fs.writeFileSync(path.join(dir, '.weak-skip.json'), JSON.stringify({
		version: 2,
		settings: { retestHours, longWeakDays },
		sources: {
			[file]: {
				zeroStreak,
				lastFullRunAt,
				firstZeroAt,
				mtime: stat.mtimeMs,
				size: stat.size,
			},
		},
	}, null, 2))
	return { file, stat }
}

test('GET /api/test/weak 默认返回 v2 结构与空名单', async () => {
	const { admin } = setup()
	const res = await invoke(admin, 'GET', '/api/test/weak')
	assert.equal(res.status, 200)
	assert.equal(res.json.version, 2)
	assert.equal(res.json.settings.retestHours, 12)
	assert.equal(res.json.settings.longWeakDays, 30)
	assert.deepEqual(res.json.skipped, [])
})

test('weakSkipReport 在窗口内标记跳过，并识别长期弱源', () => {
	const { dir, tester } = setup()
	const { file } = seed(dir)
	const report = tester.weakSkipReport()
	assert.equal(report.sources.length, 1)
	assert.equal(report.sources[0].sourceFile, file)
	assert.equal(report.skipped.length, 1)
	assert.equal(report.skipped[0].active, true)
	assert.equal(report.skipped[0].zeroStreak, 2)
	assert.equal(report.skipped[0].longWeak, false)
	assert.equal(report.longWeakCount, 0)
	assert.ok(report.skipped[0].skipUntil > Date.now(), 'skipUntil 必须在未来')
})

test('连续 0 通过 ≥5 轮且超过 longWeakDays 才标长期弱源', () => {
	const { dir, tester } = setup()
	seed(dir, { zeroStreak: 5, firstZeroAt: Date.now() - 40 * DAY })
	const report = tester.weakSkipReport()
	assert.equal(report.skipped.length, 1)
	assert.equal(report.skipped[0].longWeak, true)
	assert.equal(report.longWeakCount, 1)

	const { dir: dir2, tester: tester2 } = setup()
	seed(dir2, { zeroStreak: 5, firstZeroAt: Date.now() - 10 * DAY })
	const report2 = tester2.weakSkipReport()
	assert.equal(report2.skipped.length, 1)
	assert.equal(report2.skipped[0].longWeak, false)
	assert.equal(report2.longWeakCount, 0)
})

test('超过 retestHours 后不再跳过，但仍保留 0 通过计数', () => {
	const { dir, tester } = setup()
	const { file } = seed(dir, { lastFullRunAt: Date.now() - 13 * HOUR })
	const report = tester.weakSkipReport()
	const item = report.sources.find(entry => entry.sourceFile === file)
	assert.ok(item, '弱源记录仍在')
	assert.equal(item.active, false)
	assert.equal(report.skipped.length, 0)
})

test('POST /api/test/weak/settings 把非法值 clamp 到 1–168 小时 / 7–365 天', async () => {
	const { dir, admin, tester } = setup()
	const res = await invoke(admin, 'POST', '/api/test/weak/settings', {
		body: JSON.stringify({ retestHours: 999, longWeakDays: 9999 }),
	})
	assert.equal(res.status, 200)
	assert.equal(res.json.settings.retestHours, 168)
	assert.equal(res.json.settings.longWeakDays, 365)
	const report = tester.weakSkipReport()
	assert.equal(report.settings.retestHours, 168)
})

test('POST /api/test/weak/reset 清空该源的跳过记录', async () => {
	const { dir, admin, tester } = setup()
	const { file } = seed(dir)
	const before = tester.weakSkipReport()
	assert.equal(before.skipped.length, 1)
	const res = await invoke(admin, 'POST', '/api/test/weak/reset', {
		body: JSON.stringify({ sourceFile: file }),
	})
	assert.equal(res.status, 200)
	assert.equal(res.json.changed, true)
	const after = tester.weakSkipReport()
	assert.equal(after.skipped.length, 0)
	const item = after.sources.find(entry => entry.sourceFile === file)
	assert.equal(item, undefined, '解除后该音源不再出现在弱源名单里')
})

test('跳过窗口可自定义：1 小时设置下 1.5 小时后恢复', () => {
	const { dir, tester } = setup()
	const { file } = seed(dir, { retestHours: 1, lastFullRunAt: Date.now() - 1.5 * HOUR })
	const report = tester.weakSkipReport()
	const item = report.sources.find(entry => entry.sourceFile === file)
	assert.ok(item)
	assert.equal(item.active, false)
})
