'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const githubPath = require.resolve('../src/admin/github')
const runtimePath = require.resolve('../src/provider/lx/runtime')
const declarationsPath = require.resolve('../src/provider/lx/declarations')
const probePoolPath = require.resolve('../src/admin/probe-pool')

const setup = t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-github-'))
	const previous = process.env.LX_SOURCES_DIR
	process.env.LX_SOURCES_DIR = dir
	for (const file of [githubPath, runtimePath, declarationsPath, probePoolPath, require.resolve('../src/admin/source-service'), require.resolve('../src/admin/sources')]) delete require.cache[file]
	const seen = []
	t.mock.method(require('../src/provider/lx/declarations'), 'snapshot', () => ({ platforms: { kg: { qualitys: ['flac'] } }, scriptName: 'probe', version: '1' }))
	// 现在探测在 worker 里执行；测试只关心“每个并发探测写独立临时文件且事后
	// 清理”，所以把 probe-pool 换成读文件并记录路径的假实现。
	const probePool = require(probePoolPath)
	t.mock.method(probePool, 'probe', async file => {
		seen.push({ file, text: fs.readFileSync(file, 'utf8') })
		return {
			ok: true,
			platforms: { kg: { qualitys: ['flac'] } },
			best: 'flac',
			meta: { name: 'probe', version: '1' },
			error: null,
		}
	})
	require.cache[runtimePath] = {
		id: runtimePath, filename: runtimePath, loaded: true,
		exports: { createRuntime(file) { seen.push({ file, text: fs.readFileSync(file, 'utf8') }); return { ready: Promise.resolve() } } },
	}
	const github = require(githubPath)
	const sourceService = require('../src/admin/source-service')
	return {
		dir, seen, github, sourceService,
		cleanup() {
			for (const file of [githubPath, runtimePath, declarationsPath, probePoolPath, require.resolve('../src/admin/source-service'), require.resolve('../src/admin/sources')]) delete require.cache[file]
			fs.rmSync(dir, { recursive: true, force: true })
			if (previous === undefined) delete process.env.LX_SOURCES_DIR
			else process.env.LX_SOURCES_DIR = previous
		},
	}
}

test('GitHub 并发探测使用独立临时文件并及时清理', async t => {
	const ctx = setup(t)
	try {
		const text = name => `/** @name ${name} */\nglobalThis.lx = {}`
		await Promise.all([
			ctx.github.__testing.probeContent(text('aaaa'), 'same-label'),
			ctx.github.__testing.probeContent(text('bbbb'), 'same-label'),
		])
		assert.equal(ctx.seen.length, 2)
		assert.notEqual(ctx.seen[0].file, ctx.seen[1].file)
		assert.deepEqual(ctx.seen.map(item => item.text).sort(), [text('aaaa'), text('bbbb')].sort())
		for (const item of ctx.seen) assert.equal(fs.existsSync(item.file), false)
	}
	finally { ctx.cleanup() }
})

test('分析候选优先每个目录的最新脚本，不重复列旧版本', async t => {
	const ctx = setup(t)
	try {
		const tree = [
			{type: 'blob', path: 'a/1.0.js', size: 9000},
			{type: 'blob', path: 'a/latest.js', size: 9000},
			{type: 'blob', path: 'b/latest.js', size: 9000},
			{type: 'blob', path: 'b/0.9.js', size: 9000},
			{type: 'blob', path: 'single.js', size: 9000},
		]
		const ranked = ctx.github.__testing.rankJsFiles(tree)
		const selected = ctx.github.__testing.selectJsFiles(ranked, 2)
		assert.deepEqual(selected.map(item => item.path), ['a/latest.js', 'b/latest.js'])
		const all = ctx.github.__testing.selectJsFiles(ranked, 10).map(item => item.path)
		assert.ok(!all.includes('a/1.0.js') && !all.includes('b/0.9.js'))
		assert.ok(all.includes('single.js'))
	}
	finally { ctx.cleanup() }
})

test('GitHub 分块下载超限时取消响应且不调用 arrayBuffer', async t => {
	const ctx = setup(t)
	let cancelled = false
	let arrayBufferCalled = false
	t.mock.method(globalThis, 'fetch', async () => ({
		ok: true, status: 200, headers: new Headers(),
		body: { getReader: () => ({
			read: async () => {
				if (cancelled) return { done: true }
				return { done: false, value: Buffer.alloc(600 * 1024, 1) }
			},
			cancel: async () => { cancelled = true },
		}) },
		arrayBuffer: async () => { arrayBufferCalled = true; return new ArrayBuffer(0) },
	}))
	try {
		await assert.rejects(ctx.github.__testing.fetchDownload('https://example.com/archive', 1000, '仓库包'), /超过上限/)
		assert.equal(cancelled, true)
		assert.equal(arrayBufferCalled, false)
	}
	finally { ctx.cleanup() }
})

test('GitHub 拉取期间重命名不会被旧快照覆盖或重建', async t => {
	const ctx = setup(t)
	const original = `/**\n * @name rename-race\n * @version 1.0.0\n */\nglobalThis.lx = { request() {} }\n`
	const downloaded = original.replace('1.0.0', '2.0.0')
	ctx.sourceService.importSource('old.js', original)
	fs.writeFileSync(path.join(ctx.dir, '.github-origin.json'), JSON.stringify({
		'old.js': {
			repo: 'owner/repo', branch: 'main', path: 'source.js',
			sha: crypto.createHash('sha256').update(original).digest('hex'), version: '1.0.0',
		},
	}))
	let releaseDownload
	let markStarted
	const started = new Promise(resolve => { markStarted = resolve })
	const gate = new Promise(resolve => { releaseDownload = resolve })
	t.mock.method(globalThis, 'fetch', async () => {
		markStarted()
		await gate
		let sent = false
		return { ok: true, status: 200, headers: new Headers(), body: { getReader: () => ({
			read: async () => sent ? { done: true } : (sent = true, { done: false, value: Buffer.from(downloaded) }),
			cancel: async () => {},
		}) } }
	})
	try {
		const pulling = ctx.github.pull({ repo: 'owner/repo' })
		await started
		ctx.sourceService.renameSource('old.js', 'new.js')
		releaseDownload()
		await pulling
		assert.equal(fs.existsSync(path.join(ctx.dir, 'old.js')), false)
		assert.equal(fs.readFileSync(path.join(ctx.dir, 'new.js'), 'utf8'), original)
		const origins = JSON.parse(fs.readFileSync(path.join(ctx.dir, '.github-origin.json'), 'utf8'))
		assert.deepEqual(Object.keys(origins), ['new.js'])
		assert.equal(origins['new.js'].repo, 'owner/repo')
	}
	finally { ctx.cleanup() }
})

test('GitHub 拉取遇到远端身份变化时拒绝覆盖', async t => {
	const ctx = setup(t)
	const original = `/**\n * @name local-source\n * @author 作者甲\n * @version 1.0.0\n */\nglobalThis.lx = { request() {} }\n`
	const downloaded = `/**\n * @name other-source\n * @author 作者乙\n * @version 2.0.0\n */\nglobalThis.lx = { request() { return 2 } }\n`
	ctx.sourceService.importSource('local.js', original)
	fs.writeFileSync(path.join(ctx.dir, '.github-origin.json'), JSON.stringify({
		'local.js': {
			repo: 'owner/repo', branch: 'main', path: 'source.js',
			sha: crypto.createHash('sha256').update(original).digest('hex'), version: '1.0.0',
		},
	}))
	t.mock.method(globalThis, 'fetch', async () => {
		let sent = false
		return { ok: true, status: 200, headers: new Headers(), body: { getReader: () => ({
			read: async () => sent ? { done: true } : (sent = true, { done: false, value: Buffer.from(downloaded) }),
			cancel: async () => {},
		}) } }
	})
	try {
		const result = await ctx.github.pull({ repo: 'owner/repo' })
		assert.equal(result.failed.length, 1)
		assert.equal(result.failed[0].name, 'local.js')
		assert.match(result.failed[0].error, /身份已变化/)
		assert.equal(fs.readFileSync(path.join(ctx.dir, 'local.js'), 'utf8'), original)
	}
	finally { ctx.cleanup() }
})

test('GitHub 并发导入不会互相覆盖来源登记', async t => {
	const ctx = setup(t)
	t.mock.method(globalThis, 'fetch', async url => {
		const owner = String(url).includes('/one/') ? 'one' : 'two'
		if (owner === 'one') await new Promise(resolve => setTimeout(resolve, 20))
		const text = `/**\n * @name ${owner}-source\n * @version 1.0.0\n */\nglobalThis.lx = { request() {} }\n`
		return { ok: true, status: 200, headers: new Headers(), body: { getReader: () => {
			let sent = false
			return { read: async () => sent ? { done: true } : (sent = true, { done: false, value: Buffer.from(text) }), cancel: async () => {} }
		} } }
	})
	try {
		await Promise.all([
			ctx.github.importItems({ repo: 'one/repo', branch: 'main', items: [{ path: 'source.js' }] }),
			ctx.github.importItems({ repo: 'two/repo', branch: 'main', items: [{ path: 'source.js' }] }),
		])
		const origins = JSON.parse(fs.readFileSync(path.join(ctx.dir, '.github-origin.json'), 'utf8'))
		assert.deepEqual(Object.values(origins).map(item => item.repo).sort(), ['one/repo', 'two/repo'])
		assert.equal(fs.readdirSync(ctx.dir).filter(name => name.endsWith('.js')).length, 2)
	}
	finally { ctx.cleanup() }
})

test('移除仓库记录兼容大小写，并保留已分析记录', async t => {
	const ctx = setup(t)
	const registry = {
		'Owner/Repo': { fullName: 'Owner/Repo', analysis: { items: [{ path: 'ok.js' }] } },
		'Other/Analyzed': { fullName: 'Other/Analyzed', analysis: { items: [{ path: 'keep.js' }] } },
		'unanalyzed/repo': { fullName: 'unanalyzed/repo', stars: 1 },
	}
	fs.writeFileSync(path.join(ctx.dir, '.github-repos.json'), JSON.stringify(registry))
	try {
		const one = ctx.github.removeRepo('owner/repo')
		assert.equal(one.removed, 1)
		assert.equal(one.code, 'removed')
		assert.equal(one.total, 2)
		let left = JSON.parse(fs.readFileSync(path.join(ctx.dir, '.github-repos.json'), 'utf8'))
		assert.deepEqual(Object.keys(left).sort(), ['Other/Analyzed', 'unanalyzed/repo'])

		const bulk = ctx.github.removeUnanalyzed()
		assert.deepEqual(bulk.removed, ['unanalyzed/repo'])
		left = JSON.parse(fs.readFileSync(path.join(ctx.dir, '.github-repos.json'), 'utf8'))
		assert.deepEqual(Object.keys(left), ['Other/Analyzed'])
	}
	finally { ctx.cleanup() }
})

test('批量分析空列表不会误分析全部仓库', async t => {
	const ctx = setup(t)
	try {
		const result = ctx.github.startBatchAnalysis({ repos: [] })
		assert.equal(result.started, false)
		assert.equal(ctx.github.batchAnalysisSnapshot().running, false)
		assert.equal(ctx.github.batchAnalysisSnapshot().totalRepos, 0)
	}
	finally { ctx.cleanup() }
})

test('分析运行期间删除记录后，迟到的分析结果不会重建记录', async t => {
	const ctx = setup(t)
	const registry = {
		'Owner/Repo': { fullName: 'Owner/Repo', analysis: { items: [{ path: 'old.js' }] } },
	}
	ctx.github.__testing.writeRepoRegistry(registry)
	try {
		assert.equal(ctx.github.removeRepo('owner/repo').removed, 1)
		const attached = ctx.github.__testing.attachAnalysis('Owner/Repo', {
			branch: 'main', source: 'zip', items: [{ path: 'new.js' }],
		}, { skipIfRemoved: true })
		assert.equal(attached, false)
		assert.deepEqual(ctx.github.__testing.readRepoRegistry(), {})
	}
	finally { ctx.cleanup() }
})

test('批量分析失败会留下失败标记，且不会被 onlyMissing 反复重试', async t => {
	const ctx = setup(t)
	const registry = {
		'Owner/Repo': { fullName: 'Owner/Repo', stars: 1 },
	}
	ctx.github.__testing.writeRepoRegistry(registry)
	try {
		assert.equal(ctx.github.recordAnalysisFailure('owner/repo', '该仓库没有可用的 .js 音源脚本'), true)
		const saved = ctx.github.__testing.readRepoRegistry()
		assert.ok(saved['Owner/Repo'].analysisError)
		assert.match(saved['Owner/Repo'].analysisError.message, /没有可用的/)
		const list = ctx.github.repoList()
		assert.equal(list.length, 1)
		assert.ok(list[0].analysisError)

		const skipped = ctx.github.startBatchAnalysis({ onlyMissing: true })
		assert.equal(skipped.started, false)
		assert.equal(skipped.totalRepos, 0)
	}
	finally { ctx.cleanup() }
})

test('成功分析会清除之前的失败标记', async t => {
	const ctx = setup(t)
	const registry = {
		'Owner/Repo': { fullName: 'Owner/Repo', analysisError: { at: 1, message: '旧失败' } },
	}
	ctx.github.__testing.writeRepoRegistry(registry)
	try {
		assert.equal(ctx.github.__testing.attachAnalysis('Owner/Repo', {
			branch: 'main', source: 'zip', items: [{ path: 'ok.js' }],
		}), true)
		const saved = ctx.github.__testing.readRepoRegistry()
		assert.equal(saved['Owner/Repo'].analysisError, undefined)
		assert.equal(saved['Owner/Repo'].analysis.items.length, 1)
	}
	finally { ctx.cleanup() }
})
