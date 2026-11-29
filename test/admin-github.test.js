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

const setup = t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-github-'))
	const previous = process.env.LX_SOURCES_DIR
	process.env.LX_SOURCES_DIR = dir
	for (const file of [githubPath, runtimePath, declarationsPath, require.resolve('../src/admin/source-service'), require.resolve('../src/admin/sources')]) delete require.cache[file]
	const seen = []
	t.mock.method(require('../src/provider/lx/declarations'), 'snapshot', () => ({ platforms: { kg: { qualitys: ['flac'] } }, scriptName: 'probe', version: '1' }))
	require.cache[runtimePath] = {
		id: runtimePath, filename: runtimePath, loaded: true,
		exports: { createRuntime(file) { seen.push({ file, text: fs.readFileSync(file, 'utf8') }); return { ready: Promise.resolve() } } },
	}
	const github = require(githubPath)
	const sourceService = require('../src/admin/source-service')
	return {
		dir, seen, github, sourceService,
		cleanup() {
			for (const file of [githubPath, runtimePath, declarationsPath, require.resolve('../src/admin/source-service'), require.resolve('../src/admin/sources')]) delete require.cache[file]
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
