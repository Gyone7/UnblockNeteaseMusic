'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const errors = require('../src/errors')

// 这些模块都缓存持久化路径或内存状态；每个用例必须整套重新加载。
const modules = [
	'../src/admin/source-service',
	'../src/admin/sources',
	'../src/admin/test-results',
	'../src/provider/lx/runtime-health',
	'../src/provider/lx/quality-health',
	'../src/provider/lx/url-cache',
	'../src/routing-config',
].map(require.resolve)

const script = name => `/**\n * @name ${name}\n */\nglobalThis.lx = { request() {} }\n`
const uniqueScript = name => script(name) + `// ${name}\n`
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))

const setup = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-source-service-'))
	const previous = {
		LX_SOURCES_DIR: process.env.LX_SOURCES_DIR,
		LX_ROUTING_CONFIG_FILE: process.env.LX_ROUTING_CONFIG_FILE,
	}
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	modules.forEach(file => delete require.cache[file])
	const service = require('../src/admin/source-service')
	const sources = require('../src/admin/sources')
	const testResults = require('../src/admin/test-results')
	const runtime = require('../src/provider/lx/runtime-health')
	const quality = require('../src/provider/lx/quality-health')
	const routing = require('../src/routing-config')
	const importSource = (name, content = uniqueScript(name)) => service.importSource(name, content)
	return { dir, previous, service, sources, testResults, runtime, quality, routing, importSource }
}

const teardown = async ctx => {
	try {
		// 等待运行状态模块的 250ms 防抖写入，避免清理目录后定时器再次落盘。
		await delay(300)
	}
	finally {
		modules.forEach(file => delete require.cache[file])
		fs.rmSync(ctx.dir, { recursive: true, force: true })
		for (const [key, value] of Object.entries(ctx.previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	}
}

const withContext = fn => async () => {
	const ctx = setup()
	try { await fn(ctx) }
	finally { await teardown(ctx) }
}

const seedState = (ctx, name) => {
	ctx.sources.recordHealth(name, { passed: 4, degraded: 1, total: 5 })
	ctx.sources.recordCapabilities(name, { platforms: ['wy'], qualities: ['flac'] })
	ctx.runtime.recordFailure(name, { error: 'seed failure', ms: 20 })
	ctx.quality.recordFailure(name, 'kg', 'flac', { error: 'seed failure', status: 500, ms: 20 })
	ctx.quality.recordFailure(name, 'kg', 'flac', { error: 'seed failure', status: 500, ms: 20 })
	ctx.quality.recordFailure(name, 'kg', 'flac', { error: 'seed failure', status: 500, ms: 20 })
	ctx.routing.update({
		sources: { [name]: { mode: 'prefer', weight: 2.5 } },
		blocked: [...ctx.routing.exportPolicy().blocked, `${name}|kg`],
	})
}

const seedTestReport = (ctx, name, displayName) => {
	ctx.testResults.begin()
	ctx.testResults.record('plan', {
		sources: [displayName || name],
		sourceFiles: [name],
		platforms: ['kg'],
	})
	ctx.testResults.record('result', {
		source: displayName || name,
		sourceFile: name,
		platform: 'kg',
		quality: 'flac',
		ok: true,
	})
}

const assertCleared = async (ctx, name) => {
	await delay(300)
	assert.equal(ctx.sources.healthOf(name), null)
	assert.equal(ctx.sources.capabilitiesOf(name), null)
	assert.equal(ctx.runtime.snapshot()[name], undefined)
	assert.equal(ctx.quality.getEntry(name, 'kg', 'flac'), null)
	assert.deepEqual(ctx.quality.snapshot().pairs.filter(item => item.source === name), [])
	assert.equal(ctx.routing.sourcePolicy(name).mode, 'auto')
	assert.equal(ctx.routing.blockedCell(name, 'kg'), false)
	const persisted = {
		'.health.json': data => data[name],
		'.capabilities.json': data => data[name],
		'.runtime-health.json': data => data.sources[name],
		'.quality-health.json': data => Object.values(data.pairs || {}).filter(item => item.source === name).length,
	}
	for (const [file, select] of Object.entries(persisted)) {
		let value
		try { value = select(readJson(path.join(ctx.dir, file))) }
		catch (error) { if (error.code === 'ENOENT') continue; throw error }
		assert.ok(value == null || value === 0 || value === false, `${file} 仍残留 ${name} 的状态`)
	}
	const config = readJson(process.env.LX_ROUTING_CONFIG_FILE)
	assert.equal(config.sources[name], undefined)
	assert.equal(config.blocked.some(item => item.startsWith(name + '|')), false)
}

test('音源文件名拒绝 Windows 设备名和尾随点/空格', withContext(ctx => {
	for (const name of ['CON.js', 'nul', 'LPT1.js', 'aux.any.js', 'source.js.']) {
		assert.equal(ctx.sources.sanitizeName(name), null, name)
	}
	assert.equal(ctx.sources.sanitizeName('source.js '), 'source.js', '外围空白可安全去除')
	assert.equal(ctx.sources.sanitizeName('../safe.js'), 'safe.js')
	assert.equal(ctx.sources.sanitizeName('..\\safe.js'), 'safe.js')
}))

test('更新已有音源同时清除旧取链缓存和运行时实例', withContext(ctx => {
	ctx.importSource('cached.js')
	const urlCache = require('../src/provider/lx/url-cache')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const file = path.join(ctx.dir, 'cached.js')
	const runtimeKey = `${file}:${fs.statSync(file).mtimeMs}`
	sourceRuntime.runtimeCache.set(runtimeKey, {})
	urlCache.set({ id: 'song-1' }, '320k', { url: 'https://example.com/old', quality: '320k' })
	assert.equal(urlCache.stats().entries, 1)
	ctx.service.importSource('cached.js', uniqueScript('new version'))
	assert.equal(urlCache.stats().entries, 0)
	assert.equal(sourceRuntime.runtimeCache.has(runtimeKey), false)
}))

test('导入音源不再写 .active，也不返回 autoActivated', withContext(ctx => {
	const result = ctx.importSource('first.js')
	assert.deepEqual(result, { name: 'first.js', created: true, updated: false })
	assert.equal(fs.existsSync(path.join(ctx.dir, '.active')), false)
	assert.equal(ctx.sources.resolveEntry('first.js').name, 'first.js')
}))

test('后续导入不会覆盖任何音源', withContext(ctx => {
	ctx.importSource('first.js')
	const result = ctx.importSource('second.js')
	assert.equal(result.autoActivated, undefined)
	assert.equal(fs.existsSync(path.join(ctx.dir, '.active')), false)
	assert.deepEqual(ctx.sources.entries().map(entry => entry.name).sort(), ['first.js', 'second.js'])
}))

test('相同内容重复导入归类为 CONFLICT(409)，且不写入重复文件', withContext(ctx => {
	const content = uniqueScript('same-content')
	ctx.importSource('a.js', content)
	const conflict = expectServiceError(() => ctx.service.importSource('b.js', content), 'CONFLICT', 409)
	assert.match(conflict.message, /已存在相同内容的音源/)
	assert.deepEqual(ctx.sources.entries().map(entry => entry.name), ['a.js'])
}))

test('更新已有音源清空 capabilities/runtime/quality ban/旧体检', withContext(ctx => {
	ctx.importSource('active.js')
	seedState(ctx, 'active.js')
	assert.ok(ctx.runtime.snapshotOne('active.js').failures > 0)
	assert.equal(ctx.quality.isBanned('active.js', 'kg', 'flac'), true)

	const result = ctx.importSource('active.js', uniqueScript('updated'))
	assert.deepEqual(result, { name: 'active.js', created: false, updated: true })
	assert.equal(fs.existsSync(path.join(ctx.dir, '.active')), false)
	assert.equal(ctx.sources.capabilitiesOf('active.js'), null)
	assert.equal(ctx.runtime.snapshot()['active.js'], undefined)
	assert.equal(ctx.quality.isBanned('active.js', 'kg', 'flac'), false)
	assert.deepEqual(ctx.quality.snapshot().pairs.filter(item => item.source === 'active.js'), [])
	assert.equal(ctx.sources.healthOf('active.js'), null, '新文件不能继续显示旧文件的体检结果')
	assert.match(fs.readFileSync(path.join(ctx.dir, 'active.js'), 'utf8'), /updated/)
}))

test('重命名迁移 health/capabilities/runtime/quality ban/routingConfig 策略和 blocked', withContext(ctx => {
	ctx.importSource('old.js')
	seedState(ctx, 'old.js')
	const health = ctx.sources.healthOf('old.js')
	const capabilities = ctx.sources.capabilitiesOf('old.js')
	const runtime = ctx.runtime.snapshotOne('old.js')
	const quality = ctx.quality.getEntry('old.js', 'kg', 'flac')

	assert.equal(ctx.service.renameSource('old.js', 'new.js'), 'new.js')
	assert.equal(ctx.sources.resolveEntry('old.js'), null)
	assert.equal(fs.existsSync(path.join(ctx.dir, '.active')), false)
	assert.deepEqual(ctx.sources.healthOf('new.js'), health)
	assert.equal(ctx.sources.healthOf('old.js'), null)
	assert.deepEqual(ctx.sources.capabilitiesOf('new.js'), capabilities)
	assert.equal(ctx.sources.capabilitiesOf('old.js'), null)
	assert.deepEqual(ctx.runtime.snapshotOne('new.js'), Object.assign({}, runtime, { name: 'new.js' }))
	assert.equal(ctx.runtime.snapshot()['old.js'], undefined)
	assert.deepEqual(ctx.quality.getEntry('new.js', 'kg', 'flac'), Object.assign({}, quality, { source: 'new.js' }))
	assert.equal(ctx.quality.getEntry('old.js', 'kg', 'flac'), null)
	assert.deepEqual(ctx.routing.sourcePolicy('new.js'), { mode: 'prefer', weight: 2.5 })
	assert.equal(ctx.routing.sourcePolicy('old.js').mode, 'auto')
	assert.equal(ctx.routing.blockedCell('new.js', 'kg'), true)
	assert.equal(ctx.routing.blockedCell('old.js', 'kg'), false)
}))

test('重命名迁移 GitHub 来源，避免后续更新丢失音源', withContext(ctx => {
	ctx.importSource('old.js')
	seedTestReport(ctx, 'old.js', '旧名')
	const origin = { repo: 'owner/repo', branch: 'main', path: 'source.js', sha: 'abc' }
	fs.writeFileSync(path.join(ctx.dir, '.github-origin.json'), JSON.stringify({ 'old.js': origin }))

	assert.equal(ctx.service.renameSource('old.js', 'new.js'), 'new.js')
	assert.equal(ctx.testResults.snapshot().results[0].sourceFile, 'new.js')
	const persisted = readJson(path.join(ctx.dir, '.github-origin.json'))
	assert.deepEqual(persisted, { 'new.js': origin })
}))

test('删除音源清理全部相关状态，其余音源继续参与路由', withContext(async ctx => {
	ctx.importSource('active.js')
	ctx.importSource('fallback.js')
	seedState(ctx, 'active.js')
	seedTestReport(ctx, 'active.js', '当前音源')

	assert.equal(ctx.service.removeSource('active.js'), 'active.js')
	assert.equal(ctx.sources.resolveEntry('active.js'), null)
	assert.equal(ctx.sources.resolveEntry('fallback.js').name, 'fallback.js')
	assert.equal(ctx.testResults.snapshot().results.some(item => item.sourceFile === 'active.js'), false)
	await assertCleared(ctx, 'active.js')
	assert.equal(fs.existsSync(path.join(ctx.dir, '.active')), false)
}))

test('停用移出路由并清理运行状态，恢复后重新参与', withContext(ctx => {
	ctx.importSource('active.js')
	ctx.importSource('fallback.js')
	seedState(ctx, 'active.js')
	seedTestReport(ctx, 'active.js', '当前音源')

	assert.equal(ctx.service.disableSource('active.js'), 'active.js')
	assert.equal(ctx.sources.resolveEntry('active.js'), null)
	assert.deepEqual(ctx.sources.listDisabled().map(entry => entry.name), ['active.js'])
	assert.equal(ctx.testResults.snapshot().results.some(item => item.sourceFile === 'active.js'), false)
	assert.equal(fs.existsSync(path.join(ctx.sources.disabledDir(), 'active.js')), true)
	assert.equal(ctx.runtime.snapshot()['active.js'], undefined)
	assert.deepEqual(ctx.quality.snapshot().pairs.filter(item => item.source === 'active.js'), [])
	assert.equal(ctx.sources.healthOf('active.js'), null)
	assert.equal(ctx.sources.capabilitiesOf('active.js'), null)

	assert.equal(ctx.service.enableSource('active.js'), 'active.js')
	assert.equal(ctx.sources.resolveEntry('active.js').name, 'active.js')
	assert.deepEqual(ctx.sources.listDisabled(), [])
	assert.deepEqual(ctx.routing.sourcePolicy('active.js'), { mode: 'prefer', weight: 2.5 }, '停用/恢复保留用户策略')
	ctx.runtime.recordSuccess('active.js', { ms: 1 })
	ctx.quality.recordSuccess('active.js', 'kg', 'flac')
	assert.ok(ctx.runtime.snapshotOne('active.js').successes > 0)
	assert.equal(ctx.quality.getEntry('active.js', 'kg', 'flac').consecutiveFailures, 0)
}))

test('停用音源可通过 removeDisabled 删除', withContext(async ctx => {
	ctx.importSource('disabled.js')
	ctx.importSource('fallback.js')
	seedState(ctx, 'disabled.js')
	ctx.service.disableSource('disabled.js')
	ctx.sources.recordHealth('disabled.js', { passed: 1, degraded: 0, total: 1 })
	assert.ok(ctx.sources.healthOf('disabled.js'), '先构造停用后残留的手动状态')

	assert.equal(ctx.service.removeSource('disabled.js', { disabled: true }), 'disabled.js')
	assert.deepEqual(ctx.sources.listDisabled(), [])
	assert.equal(fs.existsSync(path.join(ctx.sources.disabledDir(), 'disabled.js')), false)
	assert.equal(ctx.sources.resolveEntry('fallback.js').name, 'fallback.js')
	await assertCleared(ctx, 'disabled.js')
}))

test('只有降级结果时健康记录仍算可用', withContext(ctx => {
	ctx.importSource('degraded-only.js')
	const health = ctx.sources.recordHealth('degraded-only.js', { passed: 0, degraded: 2, total: 5 })
	assert.equal(health.ok, true)
	assert.equal(health.passed, 0)
	assert.equal(health.degraded, 2)
}))

test('音源列表排序不随体检结果变化', withContext(ctx => {
	ctx.importSource('sort-a.js')
	ctx.importSource('sort-b.js')
	const before = ctx.sources.sortedEntries().map(entry => entry.name)
	ctx.sources.recordHealth('sort-b.js', { passed: 9, degraded: 0, total: 9 })
	ctx.sources.recordHealth('sort-a.js', { passed: 0, degraded: 0, total: 9 })
	const after = ctx.sources.sortedEntries().map(entry => entry.name)
	assert.deepEqual(after, before)
}))

test('同名重新导入会清掉旧文件的体检记录', withContext(ctx => {
	ctx.importSource('reimport.js')
	ctx.sources.recordHealth('reimport.js', { passed: 0, degraded: 0, total: 2, declared: 2 })
	assert.equal(ctx.sources.healthOf('reimport.js').passed, 0)
	ctx.service.importSource('reimport.js', uniqueScript('reimport-second'))
	assert.equal(ctx.sources.healthOf('reimport.js'), null)
}))

test('停用目录已有同名文件时归档旧文件，仍能停用当前音源', withContext(ctx => {
	ctx.importSource('same-disabled.js')
	assert.equal(ctx.service.disableSource('same-disabled.js'), 'same-disabled.js')
	assert.equal(fs.existsSync(path.join(ctx.sources.disabledDir(), 'same-disabled.js')), true)

	ctx.sources.save('same-disabled.js', uniqueScript('same-disabled-second'))
	assert.equal(ctx.service.disableSource('same-disabled.js'), 'same-disabled.js')
	assert.equal(fs.existsSync(path.join(ctx.sources.disabledDir(), 'same-disabled.js')), true)
	const archived = fs.readdirSync(ctx.sources.disabledDir())
		.filter(name => name.startsWith('.history-'))
		.map(name => path.join(ctx.sources.disabledDir(), name, 'same-disabled.js'))
	assert.equal(archived.some(file => fs.existsSync(file)), true)
}))

test('批量删除和批量停用部分失败不影响成功项', withContext(ctx => {
	ctx.importSource('one.js')
	ctx.importSource('two.js')
	ctx.importSource('three.js')
	seedState(ctx, 'one.js')
	seedState(ctx, 'two.js')

	const removed = ctx.service.removeSources(['one.js', 'missing.js', 'two.js'])
	assert.deepEqual(removed.removed, ['one.js', 'two.js'])
	assert.equal(removed.failed.length, 1)
	assert.equal(removed.failed[0].name, 'missing.js')
	assert.match(removed.failed[0].error, /not found/)
	assert.equal(ctx.sources.resolveEntry('one.js'), null)
	assert.equal(ctx.sources.resolveEntry('two.js'), null)
	assert.equal(ctx.sources.resolveEntry('three.js').name, 'three.js')
	assert.equal(ctx.sources.healthOf('one.js'), null)
	assert.equal(ctx.sources.healthOf('two.js'), null)
	assert.deepEqual(ctx.runtime.snapshot(), {})
	assert.deepEqual(ctx.quality.snapshot().pairs, [])

	ctx.importSource('four.js')
	seedState(ctx, 'three.js')
	seedState(ctx, 'four.js')
	const disabled = ctx.service.disableSources(['three.js', 'absent.js', 'four.js'])
	assert.deepEqual(disabled.disabled, ['three.js', 'four.js'])
	assert.equal(disabled.failed.length, 1)
	assert.equal(disabled.failed[0].name, 'absent.js')
	assert.match(disabled.failed[0].error, /not found/)
	assert.deepEqual(ctx.sources.listDisabled().map(entry => entry.name).sort(), ['four.js', 'three.js'])
	assert.deepEqual(ctx.sources.entries(), [])
	assert.equal(ctx.sources.healthOf('three.js'), null)
	assert.equal(ctx.sources.healthOf('four.js'), null)
	assert.deepEqual(ctx.quality.snapshot().pairs, [])
}))

const expectServiceError = (fn, code, status) => {
	let caught
	try { fn() } catch (error) { caught = error }
	assert.ok(caught, '预期抛出错误，但没有抛出')
	assert.equal(caught.code, code)
	assert.equal(caught.status, status)
	return caught
}

test('不存在音源的删除/重命名/停用/恢复归类为 SOURCE_NOT_FOUND(404) 而非 500', withContext(ctx => {
	ctx.importSource('active.js')

	const missingDelete = expectServiceError(() => ctx.service.removeSource('__missing__.js'), 'SOURCE_NOT_FOUND', 404)
	expectServiceError(() => ctx.service.renameSource('__missing__.js', 'renamed.js'), 'SOURCE_NOT_FOUND', 404)
	expectServiceError(() => ctx.service.disableSource('__missing__.js'), 'SOURCE_NOT_FOUND', 404)
	expectServiceError(() => ctx.service.enableSource('__missing__.js'), 'SOURCE_NOT_FOUND', 404)

	// 停用完再删停用目录里不存在的项，同样是 404。
	expectServiceError(() => ctx.service.removeSource('__missing__.js', { disabled: true }), 'SOURCE_NOT_FOUND', 404)

	// 经 toPublic 出口序列化时也必须保持 404 / SOURCE_NOT_FOUND，不能回落 500 INTERNAL。
	const publicError = errors.toPublic(missingDelete)
	assert.equal(publicError.status, 404)
	assert.equal(publicError.code, 'SOURCE_NOT_FOUND')
}))

test('重命名/恢复撞到已有同名音源归类为 CONFLICT(409) 而非 500', withContext(ctx => {
	ctx.importSource('first.js')
	ctx.importSource('second.js')

	expectServiceError(() => ctx.service.renameSource('first.js', 'second.js'), 'CONFLICT', 409)

	// first.js 停用后再导入同名新源，停用区与活动目录同时存在同名，恢复即冲突。
	ctx.service.disableSource('first.js')
	ctx.importSource('first.js')
	expectServiceError(() => ctx.service.enableSource('first.js'), 'CONFLICT', 409)
}))

test('去重清理被移动音源的运行状态并保留保留项', withContext(async ctx => {
	const content = uniqueScript('duplicate')
	ctx.importSource('keep.js', content)
	// save 会拒绝重复内容；直接复制文件模拟目录中已存在的重复音源。
	fs.copyFileSync(path.join(ctx.dir, 'keep.js'), path.join(ctx.dir, 'moved.js'))
	const old = new Date('2020-01-01T00:00:00Z')
	const recent = new Date('2021-01-01T00:00:00Z')
	fs.utimesSync(path.join(ctx.dir, 'keep.js'), old, old)
	fs.utimesSync(path.join(ctx.dir, 'moved.js'), recent, recent)
	seedState(ctx, 'keep.js')
	seedState(ctx, 'moved.js')
	const keptHealth = ctx.sources.healthOf('keep.js')

	const result = ctx.service.dedupeSources()
	assert.equal(result.groups, 1)
	assert.deepEqual(result.failed, [])
	assert.deepEqual(result.moved, [{ name: 'moved.js', kept: 'keep.js' }])
	assert.equal(ctx.sources.resolveEntry('moved.js'), null)
	assert.ok(fs.existsSync(path.join(result.dir, 'moved.js')))
	assert.equal(fs.readFileSync(path.join(result.dir, 'moved.js'), 'utf8'), content)
	assert.equal(ctx.sources.resolveEntry('keep.js').name, 'keep.js')
	assert.deepEqual(ctx.sources.healthOf('keep.js'), keptHealth)
	assert.ok(ctx.sources.capabilitiesOf('keep.js'))
	assert.ok(ctx.runtime.snapshotOne('keep.js').failures > 0)
	assert.equal(ctx.quality.isBanned('keep.js', 'kg', 'flac'), true)
	assert.equal(ctx.routing.blockedCell('keep.js', 'kg'), true)
	await assertCleared(ctx, 'moved.js')
}))
