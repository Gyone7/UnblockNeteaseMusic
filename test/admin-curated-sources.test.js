'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const modules = [
	'../src/admin/curated-sources',
	'../src/admin/github-client',
	'../src/admin/source-service',
	'../src/admin/sources',
	'../src/admin/tester',
	'../src/admin/auto-pipeline',
	'../src/admin/test-results',
	'../src/config',
	'../src/provider/lx/runtime-health',
	'../src/provider/lx/quality-health',
	'../src/provider/lx/url-cache',
	'../src/routing-config',
].map(require.resolve)

const script = (name, marker = 'v1') => `/**\n * @name ${name}\n * @version 1.0.0\n * @author tester\n */\nglobalThis.lx = {}\n// ${marker}\n`

const setup = t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-curated-'))
	const previous = {
		LX_SOURCES_DIR: process.env.LX_SOURCES_DIR,
		LX_ROUTING_CONFIG_FILE: process.env.LX_ROUTING_CONFIG_FILE,
	}
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	modules.forEach(file => delete require.cache[file])
	const curated = require('../src/admin/curated-sources')
	const githubClient = require('../src/admin/github-client')
	const tester = require('../src/admin/tester')
	const sources = require('../src/admin/sources')
	return {
		dir,
		curated,
		githubClient,
		tester,
		sources,
		cleanup() {
			modules.forEach(file => delete require.cache[file])
			fs.rmSync(dir, { recursive: true, force: true })
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key]
				else process.env[key] = value
			}
		},
	}
}

const withContext = (t, fn) => async () => {
	const ctx = setup(t)
	try { await fn(ctx) } finally { ctx.cleanup() }
}

// 构造一个 stored zip，文件名不带 UTF-8 标志并使用 GBK 字节（模拟旧版 Windows 打包）。
const makeGbkZip = (nameBytes, content) => {
	const crc = 0
	const local = Buffer.alloc(30)
	local.writeUInt32LE(0x04034b50, 0)
	local.writeUInt16LE(20, 4)
	local.writeUInt16LE(0, 6)
	local.writeUInt16LE(0, 8)
	local.writeUInt32LE(crc, 14)
	local.writeUInt32LE(content.length, 18)
	local.writeUInt32LE(content.length, 22)
	local.writeUInt16LE(nameBytes.length, 26)
	local.writeUInt16LE(0, 28)
	const central = Buffer.alloc(46)
	central.writeUInt32LE(0x02014b50, 0)
	central.writeUInt16LE(20, 4)
	central.writeUInt16LE(20, 6)
	central.writeUInt16LE(0, 8)
	central.writeUInt16LE(0, 10)
	central.writeUInt32LE(crc, 16)
	central.writeUInt32LE(content.length, 20)
	central.writeUInt32LE(content.length, 24)
	central.writeUInt16LE(nameBytes.length, 28)
	central.writeUInt16LE(0, 30)
	central.writeUInt16LE(0, 32)
	central.writeUInt32LE(0, 42)
	const centralOffset = local.length + nameBytes.length + content.length
	const centralSize = central.length + nameBytes.length
	const eocd = Buffer.alloc(22)
	eocd.writeUInt32LE(0x06054b50, 0)
	eocd.writeUInt16LE(1, 8)
	eocd.writeUInt16LE(1, 10)
	eocd.writeUInt32LE(centralSize, 12)
	eocd.writeUInt32LE(centralOffset, 16)
	return Buffer.concat([local, nameBytes, content, central, nameBytes, eocd])
}

test('解析 cf-anheplayer 状态清单：保留可用/部分可用，跳过不可用和零通过项', () => {
	const curated = require('../src/admin/curated-sources')
	const site = curated.PRESETS.find(item => item.id === 'cf-anheplayer')
	const items = curated.__testing.parseCfStatus({
		sources: [
			{ id: 'a', name: '本地源', status: 'available', file: '优质/本地源.js', stats: { ok: 2, total: 2 } },
			{ id: 'b', title: '在线源', status: 'partial', originUrl: 'https://raw.example/b.js', sourceUrl: 'https://mirror.example/b.js', stats: { ok: 1, total: 2 } },
			{ id: 'c', name: '挂了', status: 'unavailable', file: '一般/挂了.js', stats: { ok: 0, total: 2 } },
			{ id: 'd', name: '零通过', status: 'available', file: '一般/零通过.js', stats: { ok: 0, total: 2 } },
		],
	}, site)
	assert.equal(items.length, 2)
	assert.equal(items[0].key, 'cf:a')
	assert.match(items[0].url, /raw\.githubusercontent\.com\/raclen\/cf-anheplayer\/main\/sources\/%E4%BC%98%E8%B4%A8\/%E6%9C%AC%E5%9C%B0%E6%BA%90\.js$/)
	assert.equal(items[1].url, 'https://raw.example/b.js')
	assert.equal(items[1].mirror, 'https://mirror.example/b.js')
})

test('解析 README 在线导入章节：忽略说明性代码块并保留两个链接', () => {
	const curated = require('../src/admin/curated-sources')
	const text = [
		'# repo',
		'## 在线导入',
		'### 音源甲',
		'```',
		'https://raw.githubusercontent.com/me/repo/main/a/latest.js',
		'```',
		'```',
		'https://gh-proxy.org/https://raw.githubusercontent.com/me/repo/main/a/latest.js',
		'```',
		'### 说明',
		'```',
		'not-a-url',
		'```',
		'## 其他',
	].join('\n')
	const entries = curated.__testing.parseReadme(text, { homepage: 'https://github.com/me/repo' })
	assert.equal(entries.length, 1)
	assert.equal(entries[0].name, '音源甲')
	assert.equal(entries[0].key, 'readme:https://raw.githubusercontent.com/me/repo/main/a/latest.js')
	assert.equal(entries[0].mirror, 'https://gh-proxy.org/https://raw.githubusercontent.com/me/repo/main/a/latest.js')
})

test('解析通用 JSON 清单并过滤明确不可用项', () => {
	const curated = require('../src/admin/curated-sources')
	const entries = curated.__testing.parseJsonList([
		{ id: 'ok', title: '可用源', url: 'https://example.com/a.js', mirror: 'https://mirror.example/a.js' },
		{ id: 'bad', title: '不可用源', url: 'https://example.com/b.js', status: 'unavailable' },
		{ id: 'zero', url: 'https://example.com/c.js', stats: { ok: 0, total: 2 } },
		{ id: 'nourl', title: '缺链接' },
	], { homepage: 'https://example.com' })
	assert.equal(entries.length, 1)
	assert.equal(entries[0].key, 'list:ok')
	assert.equal(entries[0].mirror, 'https://mirror.example/a.js')
})

test('解析 Release ZIP：支持 GBK 文件名的「优质/一般」目录', () => {
	const curated = require('../src/admin/curated-sources')
	const name = Buffer.concat([
		Buffer.from('V261217/'),
		Buffer.from([0xd3, 0xc5, 0xd6, 0xca]),
		Buffer.from('/gbk-source.js'),
	])
	const zip = makeGbkZip(name, Buffer.from(script('GBK 音源', 'zip')))
	const items = curated.__testing.parseReleaseZip(zip, { homepage: 'https://github.com/guoyue2010/lxmusic-' })
	assert.equal(items.length, 1)
	assert.equal(items[0].key, 'release:优质/gbk-source.js')
	assert.equal(items[0].name, 'gbk-source')
	assert.equal(items[0].content.toString('utf8'), script('GBK 音源', 'zip'))
})

test('精选源同步：通过本地测试才导入，未通过和重复项不落盘；再次同步识别更新与未变化', withContext(null, async ctx => {
	const goodV1 = script('好音源', 'v1')
	const goodV2 = script('好音源', 'v2')
	const bad = script('坏音源', 'FAIL_TEST')
	const listUrl = 'https://curated.example/list.json'
	let goodText = goodV1
	const site = ctx.curated.saveSite({ title: '测试精选站', kind: 'json-list', url: listUrl })
	assert.match(site.id, /^custom-/)

	const originalQuick = ctx.tester.quickTestText
	ctx.tester.quickTestText = async (text, options) => {
		if (text.includes('FAIL_TEST')) {
			return { source: options.name, passed: 0, degraded: 0, total: 1, skipped: 0, declared: 1, results: [], ms: 1 }
		}
		return {
			source: options.name, passed: 1, degraded: 0, total: 1, skipped: 0, declared: 1, ms: 1,
			results: [{ platform: 'wy', quality: '320k', ok: true }],
		}
	}
	ctx.githubClient.fetchDownload = async url => {
		if (url === listUrl) {
			return Buffer.from(JSON.stringify({
				sources: [
					{ id: 'good', title: '好音源', url: 'https://curated.example/good.js' },
					{ id: 'bad', title: '坏音源', url: 'https://curated.example/bad.js' },
					{ id: 'dup', title: '重复好音源', url: 'https://curated.example/dup.js' },
				],
			}))
		}
		if (url.endsWith('/good.js') || url.endsWith('/dup.js')) return Buffer.from(goodText)
		if (url.endsWith('/bad.js')) return Buffer.from(bad)
		throw new Error('unexpected url ' + url)
	}
	try {
		const first = await ctx.curated.sync({ siteId: site.id, limit: 10 })
		assert.equal(first.counters.imported, 1)
		assert.equal(first.counters.rejected, 1)
		assert.equal(first.counters.duplicate, 1)
		assert.equal(ctx.sources.entries().length, 1)
		const imported = ctx.sources.entries()[0]
		assert.equal(imported.name, '好音源.js')
		assert.equal(fs.readFileSync(imported.path, 'utf8'), goodV1)
		assert.equal(ctx.sources.healthOf('好音源.js').mode, 'curated')
		assert.equal(ctx.curated.status().sites.find(item => item.id === site.id).originCount, 1)

		goodText = goodV2
		const second = await ctx.curated.sync({ siteId: site.id, limit: 10 })
		assert.equal(second.counters.updated, 1)
		assert.equal(second.counters.rejected, 1)
		assert.equal(second.counters.duplicate, 1)
		assert.equal(fs.readFileSync(ctx.sources.resolveEntry('好音源.js').path, 'utf8'), goodV2)

		const third = await ctx.curated.sync({ siteId: site.id, limit: 10 })
		assert.equal(third.counters.unchanged, 1)
		assert.equal(third.counters.imported, 0)
		assert.equal(third.counters.updated, 0)
		assert.equal(third.counters.rejected, 1)
		assert.equal(third.counters.duplicate, 1)
		assert.equal(ctx.curated.status().lastResult.updated, 0)
	}
	finally {
		ctx.tester.quickTestText = originalQuick
	}
}))

test('精选源设置与站点管理校验', withContext(null, async ctx => {
	const saved = ctx.curated.saveSettings({ enabled: false, intervalHours: 999, concurrency: 0, candidateLimit: 20 })
	assert.equal(saved.enabled, false)
	assert.equal(saved.intervalHours, 168)
	assert.equal(saved.concurrency, 1)
	const preset = ctx.curated.status().sites.find(item => item.preset)
	const toggled = ctx.curated.saveSite({ id: preset.id, enabled: false })
	assert.equal(toggled.enabled, false)
	assert.throws(() => ctx.curated.removeSite(preset.id), /不能删除/)
	const custom = ctx.curated.saveSite({ title: '自定义站', kind: 'json-list', url: 'https://example.com/list.json' })
	assert.equal(custom.preset, false)
	const removed = ctx.curated.removeSite(custom.id)
	assert.equal(removed.removed, true)
	assert.equal(ctx.curated.status().sites.some(item => item.id === custom.id), false)
	assert.throws(() => ctx.curated.saveSite({ title: '坏地址', kind: 'json-list', url: 'file:///etc/passwd' }), /http\(s\)/)
}))