'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const clientPath = require.resolve('../src/admin/github-client')
const configPath = require.resolve('../src/config')
const githubPath = require.resolve('../src/admin/github')
const sourcesPath = require.resolve('../src/admin/sources')
const sourceServicePath = require.resolve('../src/admin/source-service')
const runtimePath = require.resolve('../src/provider/lx/runtime')
const declarationsPath = require.resolve('../src/provider/lx/declarations')

const ENV_KEYS = [
	'LX_SOURCES_DIR', 'LX_GITHUB_API_BASE', 'LX_GITHUB_API_MIRRORS',
	'LX_GITHUB_MIRRORS', 'LX_GITHUB_RATE_LIMIT', 'LX_GITHUB_RATE_WINDOW_MS',
	'LX_GITHUB_TOKEN', 'LX_GITHUB_TIMEOUT_MS', 'LX_GITHUB_MAX_DOWNLOAD_BYTES',
]

const withEnv = (t, values) => {
	const previous = new Map()
	for (const key of ENV_KEYS) previous.set(key, process.env[key])
	for (const key of Object.keys(values)) {
		if (values[key] === undefined) delete process.env[key]
		else process.env[key] = values[key]
	}
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	})
}

const freshClient = () => {
	delete require.cache[clientPath]
	return require(clientPath)
}

const jsonResponse = (body, status = 200, headers = {}) => ({
	ok: status < 400,
	status,
	headers: new Headers(headers),
	text: async () => JSON.stringify(body),
})

const bodyResponse = (text) => {
	let sent = false
	return {
		ok: true,
		status: 200,
		headers: new Headers(),
		body: {
			getReader: () => ({
				read: async () => sent ? { done: true } : (sent = true, { done: false, value: Buffer.from(text) }),
				cancel: async () => {},
			}),
		},
		arrayBuffer: async () => { throw new Error('arrayBuffer should not be called') },
	}
}

test('GitHub API 直连限流时自动回退到镜像基址', async t => {
	withEnv(t, {
		LX_GITHUB_API_BASE: 'https://direct.example',
		LX_GITHUB_API_MIRRORS: 'https://mirror.example/gh',
		LX_GITHUB_TOKEN: '',
	})
	const client = freshClient()
	client.resetRate()
	const calls = []
	t.mock.method(globalThis, 'fetch', async url => {
		calls.push(String(url))
		if (calls.length === 1) {
			return jsonResponse({message: 'API rate limit exceeded'}, 403, {
				'x-ratelimit-remaining': '0',
				'x-ratelimit-reset': String(Math.ceil((Date.now() + 2000) / 1000)),
			})
		}
		return jsonResponse({items: [], total_count: 0})
	})
	try {
		const data = await client.requestJson('/search/repositories?q=lx')
		assert.deepEqual(data, {items: [], total_count: 0})
		assert.equal(calls.length, 2)
		assert.equal(calls[0], 'https://direct.example/search/repositories?q=lx')
		assert.equal(calls[1], 'https://mirror.example/gh/search/repositories?q=lx')
		const status = client.rateStatus()
		assert.equal(status.bases.length, 2)
		assert.ok(status.bases[0].cooldownMs > 0)
		assert.equal(status.available, 1)
		assert.equal(status.retryAfterMs, 0)
	}
	finally { client.resetRate() }
})

test('GitHub 下载直连失败后按镜像前缀回退，模板也支持完整 URL', async t => {
	withEnv(t, {
		LX_GITHUB_MIRRORS: 'https://mirror.example/{url},https://proxy.example/',
		LX_GITHUB_MAX_DOWNLOAD_BYTES: String(2 * 1024 * 1024),
	})
	const client = freshClient()
	const calls = []
	t.mock.method(globalThis, 'fetch', async url => {
		calls.push(String(url))
		if (String(url).startsWith('https://raw.githubusercontent.com')) throw new Error('direct blocked')
		return bodyResponse('probe text')
	})
	try {
		const buffer = await client.fetchDownload('https://raw.githubusercontent.com/owner/repo/main/a.js', 2000, '脚本')
		assert.equal(buffer.toString('utf8'), 'probe text')
		assert.equal(calls.length, 2)
		assert.equal(calls[1], 'https://mirror.example/https://raw.githubusercontent.com/owner/repo/main/a.js')
		const candidates = client.downloadCandidates('https://raw.githubusercontent.com/owner/repo/main/a.js')
		assert.equal(candidates.length, 3)
		assert.ok(candidates.includes('https://proxy.example/https://raw.githubusercontent.com/owner/repo/main/a.js'))
	}
	finally {}
})

test('GitHub 返回 200 但额度归零时，下一次优先走镜像', async t => {
	withEnv(t, {
		LX_GITHUB_API_BASE: 'https://direct.example',
		LX_GITHUB_API_MIRRORS: 'https://mirror.example/gh',
		LX_GITHUB_TOKEN: '',
	})
	const client = freshClient()
	client.resetRate()
	const calls = []
	t.mock.method(globalThis, 'fetch', async url => {
		calls.push(String(url))
		if (calls.length === 1) {
			return jsonResponse({ok: true}, 200, {
				'x-ratelimit-remaining': '0',
				'x-ratelimit-reset': String(Math.ceil((Date.now() + 2000) / 1000)),
			})
		}
		return jsonResponse({ok: 'mirror'})
	})
	try {
		await client.requestJson('/repos/a/b')
		const second = await client.requestJson('/repos/a/b')
		assert.deepEqual(second, {ok: 'mirror'})
		assert.equal(calls.length, 2)
		assert.equal(calls[1], 'https://mirror.example/gh/repos/a/b')
	}
	finally { client.resetRate() }
})

test('GitHub token 只发给主 API 地址，不泄露给回退镜像', async t => {
	withEnv(t, {
		LX_GITHUB_API_BASE: 'https://direct.example',
		LX_GITHUB_API_MIRRORS: 'https://mirror.example/gh',
		LX_GITHUB_TOKEN: 'read-only-token',
	})
	const client = freshClient()
	const direct = client.apiHeaders(undefined, 'https://direct.example')
	const mirror = client.apiHeaders(undefined, 'https://mirror.example/gh')
	assert.equal(direct.Authorization, 'Bearer read-only-token')
	assert.equal(mirror.Authorization, undefined)
})

test('本地滑动窗口在达到每分钟上限后拒绝下一次请求', async t => {
	withEnv(t, {
		LX_GITHUB_API_BASE: 'https://direct.example',
		LX_GITHUB_API_MIRRORS: '',
		LX_GITHUB_RATE_LIMIT: '2',
		LX_GITHUB_RATE_WINDOW_MS: '60000',
	})
	const client = freshClient()
	client.resetRate()
	let calls = 0
	t.mock.method(globalThis, 'fetch', async () => {
		calls += 1
		return jsonResponse({ok: true})
	})
	try {
		assert.deepEqual(await client.requestJson('/repos/a/b'), {ok: true})
		assert.deepEqual(await client.requestJson('/repos/a/b'), {ok: true})
		await assert.rejects(client.requestJson('/repos/a/b'), /本地上限/)
		assert.equal(calls, 2)
	}
	finally { client.resetRate() }
})

test('同一检索窗口内重复 discover 不再消耗搜索请求', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-github-cache-'))
	withEnv(t, {
		LX_SOURCES_DIR: dir,
		LX_GITHUB_API_BASE: 'https://direct.example',
		LX_GITHUB_API_MIRRORS: '',
		LX_GITHUB_RATE_LIMIT: '60',
	})
	for (const file of [githubPath, sourcesPath, sourceServicePath, runtimePath, declarationsPath, clientPath]) delete require.cache[file]
	t.mock.method(require(declarationsPath), 'snapshot', () => ({platforms: {kg: {qualitys: ['flac']}}, scriptName: 'probe', version: '1'}))
	require.cache[runtimePath] = {
		id: runtimePath, filename: runtimePath, loaded: true,
		exports: {createRuntime() { return {ready: Promise.resolve()} }},
	}
	const github = require(githubPath)
	let searches = 0
	t.mock.method(globalThis, 'fetch', async url => {
		searches += 1
		assert.match(String(url), /search\/repositories/)
		return jsonResponse({
			items: [{
				full_name: 'owner/lx-music-source',
				description: 'lx music 音源',
				stargazers_count: 10,
				updated_at: new Date().toISOString(),
				html_url: 'https://github.com/owner/lx-music-source',
				default_branch: 'main',
			}],
		})
	})
	try {
		const first = await github.discover({limit: 8})
		const second = await github.discover({limit: 8})
		assert.equal(first.items.length, 1)
		assert.equal(second.cached, true)
		assert.equal(searches, 5)
	}
	finally {
		fs.rmSync(dir, {recursive: true, force: true})
		for (const file of [githubPath, sourcesPath, sourceServicePath, runtimePath, declarationsPath, clientPath]) delete require.cache[file]
	}
})

test('逐条导入只保存传入的 path，并接受自定义显示名', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-github-select-'))
	withEnv(t, {LX_SOURCES_DIR: dir, LX_GITHUB_API_BASE: 'https://direct.example', LX_GITHUB_API_MIRRORS: ''})
	for (const file of [githubPath, sourcesPath, sourceServicePath, runtimePath, declarationsPath, clientPath]) delete require.cache[file]
	t.mock.method(require(declarationsPath), 'snapshot', () => ({platforms: {kg: {qualitys: ['flac']}}, scriptName: 'probe-name', version: '1'}))
	require.cache[runtimePath] = {
		id: runtimePath, filename: runtimePath, loaded: true,
		exports: {createRuntime() { return {ready: Promise.resolve()} }},
	}
	const github = require(githubPath)
	const seen = []
	t.mock.method(globalThis, 'fetch', async url => {
		seen.push(String(url))
		return bodyResponse('/**\n * @name upstream-name\n * @version 1.0.0\n */\nglobalThis.lx = { request() {} }\n')
	})
	try {
		const result = await github.importItems({
			repo: 'owner/repo',
			branch: 'main',
			items: [{path: 'selected.js', label: '手动选择音源'}],
			dedupeHash: true,
		})
		assert.equal(seen.length, 1)
		assert.ok(seen[0].includes('/selected.js'))
		assert.equal(result.imported.length, 1)
		assert.equal(result.imported[0].path, 'selected.js')
		assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.js')).length, 1)
		const origins = JSON.parse(fs.readFileSync(path.join(dir, '.github-origin.json'), 'utf8'))
		assert.equal(Object.values(origins)[0].path, 'selected.js')
	}
	finally {
		fs.rmSync(dir, {recursive: true, force: true})
		for (const file of [githubPath, sourcesPath, sourceServicePath, runtimePath, declarationsPath, clientPath]) delete require.cache[file]
	}
})
