'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// 这些模块都缓存持久化路径或内存状态；每个用例必须整套重新加载。
const modules = [
	'../src/admin/source-service',
	'../src/admin/sources',
	'../src/provider/lx/runtime-health',
	'../src/provider/lx/platform-health',
	'../src/provider/lx/cell-health',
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
	const runtime = require('../src/provider/lx/runtime-health')
	const platform = require('../src/provider/lx/platform-health')
	const cells = require('../src/provider/lx/cell-health')
	const routing = require('../src/routing-config')
	const importSource = (name, content = uniqueScript(name)) => service.importSource(name, content)
	return { dir, previous, service, sources, runtime, platform, cells, routing, importSource }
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
	for (let i = 0; i < ctx.platform.CONFIG.failureThreshold; i += 1) {
		ctx.platform.recordAttempt('wy', { source: name, ok: false, error: 'seed failure', ms: 20 })
	}
	ctx.cells.record(name, 'wy', 'flac', { ok: false, error: 'seed failure', status: 500, ms: 20 })
	ctx.routing.update({
		sources: { [name]: { mode: 'prefer', weight: 2.5 } },
		blocked: [...ctx.routing.exportPolicy().blocked, `${name}|kg`],
	})
}

const assertCleared = async (ctx, name) => {
	await delay(300)
	assert.equal(ctx.sources.healthOf(name), null)
	assert.equal(ctx.sources.capabilitiesOf(name), null)
	assert.equal(ctx.runtime.snapshot()[name], undefined)
	assert.equal(ctx.platform.snapshotOne('wy', { source: name }).failures, 0)
	assert.equal(Object.keys(ctx.cells.snapshot()).some(key => key.startsWith(name + '|')), false)
	assert.equal(ctx.routing.sourcePolicy(name).mode, 'auto')
	assert.equal(ctx.routing.blockedCell(name, 'kg'), false)
	const persisted = {
		'.health.json': data => data[name],
		'.capabilities.json': data => data[name],
		'.runtime-health.json': data => data.sources[name],
		'.platform-health.json': data => Object.keys(data.cells).filter(key => key.startsWith(name + '\u0000')).length,
		'.cell-health.json': data => Object.keys(data.cells).filter(key => key.startsWith(name + '|')).length,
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

test('首个音源导入自动写入 .active 并返回 autoActivated=true', withContext(ctx => {
	const result = ctx.importSource('first.js')
	assert.deepEqual(result, { name: 'first.js', created: true, updated: false, autoActivated: true })
	assert.equal(fs.readFileSync(path.join(ctx.dir, '.active'), 'utf8').trim(), 'first.js')
	assert.equal(ctx.sources.getActiveName(), 'first.js')
	assert.equal(ctx.sources.resolveEntry('first.js').name, 'first.js')
}))

test('后续导入不会覆盖当前音源', withContext(ctx => {
	ctx.importSource('first.js')
	const result = ctx.importSource('second.js')
	assert.equal(result.autoActivated, false)
	assert.equal(fs.readFileSync(path.join(ctx.dir, '.active'), 'utf8').trim(), 'first.js')
	assert.equal(ctx.sources.getActiveName(), 'first.js')
	assert.deepEqual(ctx.sources.entries().map(entry => entry.name).sort(), ['first.js', 'second.js'])
}))

test('更新已有音源清空 capabilities/runtime/platform/cell 并保留 .active', withContext(ctx => {
	ctx.importSource('active.js')
	seedState(ctx, 'active.js')
	assert.ok(ctx.runtime.snapshotOne('active.js').failures > 0)
	assert.ok(ctx.platform.snapshotOne('wy', { source: 'active.js' }).failures > 0)
	assert.ok(Object.keys(ctx.cells.snapshot()).length > 0)

	const result = ctx.importSource('active.js', uniqueScript('updated'))
	assert.deepEqual(result, { name: 'active.js', created: false, updated: true, autoActivated: false })
	assert.equal(fs.readFileSync(path.join(ctx.dir, '.active'), 'utf8').trim(), 'active.js')
	assert.equal(ctx.sources.capabilitiesOf('active.js'), null)
	assert.equal(ctx.runtime.snapshot()['active.js'], undefined)
	assert.equal(ctx.platform.snapshotOne('wy', { source: 'active.js' }).failures, 0)
	assert.deepEqual(ctx.cells.snapshot(), {})
	assert.equal(ctx.sources.healthOf('active.js').passed, 4, '更新不应丢失手动测试结果')
	assert.match(fs.readFileSync(path.join(ctx.dir, 'active.js'), 'utf8'), /updated/)
}))

test('重命名迁移 health/capabilities/runtime/platform/cell/routingConfig 策略和 blocked', withContext(ctx => {
	ctx.importSource('old.js')
	seedState(ctx, 'old.js')
	const health = ctx.sources.healthOf('old.js')
	const capabilities = ctx.sources.capabilitiesOf('old.js')
	const runtime = ctx.runtime.snapshotOne('old.js')
	const platform = ctx.platform.snapshotOne('wy', { source: 'old.js' })
	const cell = ctx.cells.snapshotOne('old.js', 'wy', 'flac')

	assert.equal(ctx.service.renameSource('old.js', 'new.js'), 'new.js')
	assert.equal(ctx.sources.resolveEntry('old.js'), null)
	assert.equal(ctx.sources.getActiveName(), 'new.js')
	assert.equal(fs.readFileSync(path.join(ctx.dir, '.active'), 'utf8').trim(), 'new.js')
	assert.deepEqual(ctx.sources.healthOf('new.js'), health)
	assert.equal(ctx.sources.healthOf('old.js'), null)
	assert.deepEqual(ctx.sources.capabilitiesOf('new.js'), capabilities)
	assert.equal(ctx.sources.capabilitiesOf('old.js'), null)
	assert.deepEqual(ctx.runtime.snapshotOne('new.js'), Object.assign({}, runtime, { name: 'new.js' }))
	assert.equal(ctx.runtime.snapshot()['old.js'], undefined)
	assert.equal(ctx.platform.snapshotOne('wy', { source: 'new.js' }).failures, platform.failures)
	assert.equal(ctx.platform.snapshotOne('wy', { source: 'old.js' }).failures, 0)
	assert.deepEqual(ctx.cells.snapshotOne('new.js', 'wy', 'flac'), Object.assign({}, cell, { source: 'new.js' }))
	assert.deepEqual(ctx.cells.snapshot(), { 'new.js|wy|flac': Object.assign({}, cell, { source: 'new.js' }) })
	assert.deepEqual(ctx.routing.sourcePolicy('new.js'), { mode: 'prefer', weight: 2.5 })
	assert.equal(ctx.routing.sourcePolicy('old.js').mode, 'auto')
	assert.equal(ctx.routing.blockedCell('new.js', 'kg'), true)
	assert.equal(ctx.routing.blockedCell('old.js', 'kg'), false)
}))

test('重命名迁移 GitHub 来源，避免后续更新丢失音源', withContext(ctx => {
	ctx.importSource('old.js')
	const origin = { repo: 'owner/repo', branch: 'main', path: 'source.js', sha: 'abc' }
	fs.writeFileSync(path.join(ctx.dir, '.github-origin.json'), JSON.stringify({ 'old.js': origin }))

	assert.equal(ctx.service.renameSource('old.js', 'new.js'), 'new.js')
	const persisted = readJson(path.join(ctx.dir, '.github-origin.json'))
	assert.deepEqual(persisted, { 'new.js': origin })
}))

test('删除当前音源清理全部相关状态并切换 fallback', withContext(async ctx => {
	ctx.importSource('active.js')
	ctx.importSource('fallback.js')
	seedState(ctx, 'active.js')

	assert.equal(ctx.service.removeSource('active.js'), 'active.js')
	assert.equal(ctx.sources.resolveEntry('active.js'), null)
	assert.equal(ctx.sources.resolveEntry('fallback.js').name, 'fallback.js')
	assert.equal(ctx.sources.activeEntry().name, 'fallback.js')
	await assertCleared(ctx, 'active.js')
	assert.equal(ctx.sources.getActiveName(), 'fallback.js', '删除当前音源后应持久化 fallback 标记')
}))

test('停用移出路由并清理运行状态，恢复后重新参与', withContext(ctx => {
	ctx.importSource('active.js')
	ctx.importSource('fallback.js')
	seedState(ctx, 'active.js')

	assert.equal(ctx.service.disableSource('active.js'), 'active.js')
	assert.equal(ctx.sources.resolveEntry('active.js'), null)
	assert.equal(ctx.sources.getActiveName(), 'fallback.js')
	assert.deepEqual(ctx.sources.listDisabled().map(entry => entry.name), ['active.js'])
	assert.equal(fs.existsSync(path.join(ctx.sources.disabledDir(), 'active.js')), true)
	assert.equal(ctx.runtime.snapshot()['active.js'], undefined)
	assert.deepEqual(ctx.cells.snapshot(), {})
	assert.equal(ctx.sources.healthOf('active.js'), null)
	assert.equal(ctx.sources.capabilitiesOf('active.js'), null)

	assert.equal(ctx.service.enableSource('active.js'), 'active.js')
	assert.equal(ctx.sources.resolveEntry('active.js').name, 'active.js')
	assert.deepEqual(ctx.sources.listDisabled(), [])
	assert.equal(ctx.sources.getActiveName(), 'fallback.js', '恢复不应抢走当前音源')
	assert.deepEqual(ctx.routing.sourcePolicy('active.js'), { mode: 'prefer', weight: 2.5 }, '停用/恢复保留用户策略')
	ctx.runtime.recordSuccess('active.js', { ms: 1 })
	ctx.cells.record('active.js', 'wy', 'flac', { ok: true, ms: 1 })
	assert.ok(ctx.runtime.snapshotOne('active.js').successes > 0)
	assert.ok(ctx.cells.snapshotOne('active.js', 'wy', 'flac').successes > 0)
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
	assert.equal(ctx.sources.activeEntry().name, 'three.js')
	assert.equal(ctx.sources.healthOf('one.js'), null)
	assert.equal(ctx.sources.healthOf('two.js'), null)
	assert.deepEqual(ctx.runtime.snapshot(), {})
	assert.deepEqual(ctx.cells.snapshot(), {})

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
	assert.equal(ctx.sources.getActiveName(), null)
	assert.equal(ctx.sources.healthOf('three.js'), null)
	assert.equal(ctx.sources.healthOf('four.js'), null)
	assert.deepEqual(ctx.cells.snapshot(), {})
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
	assert.ok(ctx.cells.snapshotOne('keep.js', 'wy', 'flac').failures > 0)
	assert.equal(ctx.routing.blockedCell('keep.js', 'kg'), true)
	await assertCleared(ctx, 'moved.js')
}))
