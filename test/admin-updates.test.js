'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dns = require('node:dns')
const http = require('node:http')
const updatesPath = require.resolve('../src/admin/updates')
const servicePath = require.resolve('../src/admin/source-service')
const sources = require('../src/admin/sources')

const setup = handler => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-updates-'))
	const previous = { LX_SOURCES_DIR: process.env.LX_SOURCES_DIR, LX_ROUTING_CONFIG_FILE: process.env.LX_ROUTING_CONFIG_FILE }
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	delete require.cache[updatesPath]
	delete require.cache[servicePath]
	const service = require(servicePath)
	const updates = require(updatesPath)
	updates.__testing.setFetcher(async target => {
		const response = await handler(target)
		const buffer = Buffer.from(await response.body(true))
		return Object.assign({}, response, { text: buffer.toString('utf8') })
	})
	return {
		dir,
		service,
		updates,
		cleanup() {
			delete require.cache[updatesPath]
			delete require.cache[servicePath]
			fs.rmSync(dir, { recursive: true, force: true })
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key]
				else process.env[key] = value
			}
		},
	}
}

const source = updateUrl => `/**\n * @name update test\n * @version 1.0.0\n * @update_url ${updateUrl}\n */\nglobalThis.lx = { request() {} }\n// ${'padding'.repeat(30)}\n`
const officialSource = version => `/**\n * @name official update test\n * @version ${version}\n */\nglobalThis.lx = { request() {} }\n// ${'padding'.repeat(30)}\n`
const namedSource = ({ name, author = '作者甲', version = '1.0.0', updateUrl = 'https://example.com/api/lx?id=1' }) => `/**\n * @name ${name}\n * @author ${author}\n * @version ${version}\n * @update_url ${updateUrl}\n */\nglobalThis.lx = { request() {} }\n// ${'padding'.repeat(30)}\n`

test('更新下载串行化，较慢的旧响应不能覆盖新版本', async () => {
	let release
	let manifestCalls = 0
	const ctx = setup(async target => {
		if (target.endsWith('/manifest.json')) {
			manifestCalls++
			return { statusCode: 200, body: async () => JSON.stringify({ version: manifestCalls === 1 ? '2.0.0' : '3.0.0', updateUrl: 'https://example.com/source.js' }) }
		}
		if (manifestCalls === 1) await new Promise(resolve => { release = resolve })
		return { statusCode: 200, body: async () => source('https://example.com/manifest.json').replace('1.0.0', manifestCalls === 1 ? '2.0.0' : '3.0.0') }
	})
	try {
		ctx.service.importSource('update.js', source('https://example.com/manifest.json'))
		const first = ctx.updates.applyUpdate('update.js')
		while (!release) await new Promise(resolve => setImmediate(resolve))
		const second = ctx.updates.applyUpdate('update.js')
		await new Promise(resolve => setImmediate(resolve))
		assert.equal(manifestCalls, 1, 'second update must wait for the first complete transaction')
		release()
		await Promise.all([first, second])
		assert.match(fs.readFileSync(path.join(ctx.dir, 'update.js'), 'utf8'), /3\.0\.0/)
	}
	finally { if (release) release(); ctx.cleanup() }
})

test('更新期间本地脚本变化时拒绝覆盖', async () => {
	const ctx = setup(async target => {
		if (target.endsWith('/manifest.json')) return { statusCode: 200, body: async () => JSON.stringify({ version: '2.0.0', updateUrl: 'https://example.com/source.js' }) }
		ctx.service.importSource('update.js', source('https://example.com/manifest.json') + '// local edit\n')
		return { statusCode: 200, body: async () => source('https://example.com/manifest.json').replace('1.0.0', '2.0.0') }
	})
	try {
		ctx.service.importSource('update.js', source('https://example.com/manifest.json'))
		await assert.rejects(ctx.updates.applyUpdate('update.js'), /更新期间已变化/)
		assert.match(fs.readFileSync(path.join(ctx.dir, 'update.js'), 'utf8'), /local edit/)
	}
	finally { ctx.cleanup() }
})

test('SSRF 防护拒绝私网地址并校验重定向目标', async t => {
	const updates = require(updatesPath)
	for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
		assert.equal(updates.__testing.isPublicAddress(address), false, address)
	}
	for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(updates.__testing.isPublicAddress(address), true)
	let privateHits = 0
	const server = http.createServer((req, res) => {
		if (req.url === '/private') privateHits++
		res.writeHead(302, { location: `http://localhost:${server.address().port}/private` })
		res.end()
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	const lookup = dns.lookup
	t.mock.method(dns, 'lookup', (hostname, options, callback) => {
		if (hostname !== 'public.example') return lookup(hostname, options, callback)
		callback(null, [{ address: '127.0.0.1', family: 4 }])
	})
	try {
		await assert.rejects(updates.fetchPublicText(`http://public.example:${server.address().port}/start`), /非公网/)
		assert.equal(privateHits, 0)
		await assert.rejects(updates.fetchPublicText(`http://127.0.0.1:${server.address().port}/start`), /非公网/)
	}
	finally { server.close() }
})

test('安全解析器按 Node 请求的形状返回地址，兼容 autoSelectFamily', async t => {
	const updates = require(updatesPath)
	const lookup = dns.lookup
	t.mock.method(dns, 'lookup', (hostname, options, callback) => {
		if (hostname !== 'public.example') return lookup(hostname, options, callback)
		callback(null, [
			{ address: '93.184.216.34', family: 4 },
			{ address: '2606:4700:4700::1111', family: 6 },
		])
	})
	const ask = options => new Promise((resolve, reject) => {
		updates.__testing.publicLookup('public.example', options, (error, value, family) => {
			if (error) reject(error)
			else resolve({ value, family })
		})
	})
	// autoSelectFamily 会传 all:true 并期待数组；返回字符串会让 net 抛 ERR_INVALID_IP_ADDRESS
	const all = await ask({ all: true, hints: 0 })
	assert.equal(Array.isArray(all.value), true)
	assert.equal(all.value.length, 2)
	assert.equal(all.value[0].address, '93.184.216.34')
	const single = await ask({ hints: 0 })
	assert.equal(typeof single.value, 'string')
	assert.equal(single.family, 4)
})

test('官方更新提示链接可直接下载替换，无需重新导入', async () => {
	const updateUrl = 'https://example.com/api/script/lx?key=test-key'
	const ctx = setup(async target => {
		assert.equal(target, updateUrl)
		return { statusCode: 200, body: async () => officialSource('2.0.0') }
	})
	try {
		ctx.service.importSource('official.js', officialSource('1.0.0'))
		sources.recordCapabilities('official.js', {
			updateAlerts: [{ updateUrl, log: '发现新版本' }],
		})
		const info = await ctx.updates.checkOne('official.js', { force: true })
		assert.equal(info.status, 'official-alert')
		assert.equal(info.canAuto, true)
		assert.equal(info.updateKind, 'script')
		assert.equal(info.identityMatches, true)
		assert.equal(info.updateUrl, updateUrl)

		const result = await ctx.updates.applyUpdate('official.js')
		assert.equal(result.ok, true)
		assert.equal(result.oldVersion, '1.0.0')
		assert.equal(result.version, '2.0.0')
		assert.match(fs.readFileSync(path.join(ctx.dir, 'official.js'), 'utf8'), /@version 2\.0\.0/)
		assert.ok(fs.readdirSync(path.join(ctx.dir, '.backups')).some(name => name.endsWith('official.js.bak')))
	}
	finally { ctx.cleanup() }
})

test('更新清单拒绝非 HTTP 直链，不提供自动更新', async () => {
	const ctx = setup(async () => ({
		statusCode: 200,
		headers: {},
		body: async () => JSON.stringify({ version: '2.0.0', updateUrl: 'javascript:alert(1)' }),
	}))
	try {
		ctx.service.importSource('update.js', source('https://example.com/manifest.json'))
		const result = await ctx.updates.checkOne('update.js', { force: true })
		assert.equal(result.hasUpdate, true)
		assert.equal(result.canAuto, false)
		assert.equal(result.updateUrl, 'https://example.com/manifest.json')
	}
	finally { ctx.cleanup() }
})

test('官方 updateAlert 指向更新网站页面时只能手动更新', async () => {
	const pageUrl = 'https://example.com/releases/latest'
	const page = '<!doctype html><html><body><h1>Release notes</h1></body></html>'
	const ctx = setup(async target => {
		assert.equal(target, pageUrl)
		return { statusCode: 200, body: async () => page }
	})
	try {
		ctx.service.importSource('official-page.js', officialSource('1.0.0'))
		sources.recordCapabilities('official-page.js', {
			updateAlerts: [{ updateUrl: pageUrl, log: '发现新版本，请前往发布页' }],
		})
		const info = await ctx.updates.checkOne('official-page.js', { force: true })
		assert.equal(info.status, 'official-alert')
		assert.equal(info.hasUpdate, true)
		assert.equal(info.canAuto, false)
		assert.equal(info.updateKind, 'page')
		assert.equal(info.updateUrl, pageUrl)

		const result = await ctx.updates.applyUpdate('official-page.js')
		assert.equal(result.ok, false)
		assert.equal(result.manual, true)
		assert.equal(result.updateKind, 'page')
		assert.equal(fs.readFileSync(path.join(ctx.dir, 'official-page.js'), 'utf8'), officialSource('1.0.0'))
	}
	finally { ctx.cleanup() }
})

test('官方脚本更新提示也会暴露远端身份不一致', async () => {
	const alertUrl = 'https://example.com/api/script/lx?key=official-identity'
	const local = `/**\n * @name 小熊猫\n * @version v1.1.1\n */\nglobalThis.lx = { request() {} }\n// ${'padding'.repeat(30)}\n`
	const remote = namedSource({ name: 'Free listen', author: '远端作者', version: 'v1.1.2', updateUrl: alertUrl })
	const ctx = setup(async target => {
		assert.equal(target, alertUrl)
		return { statusCode: 200, body: async () => remote }
	})
	try {
		ctx.service.importSource('official-identity.js', local)
		sources.recordCapabilities('official-identity.js', {
			updateAlerts: [{ updateUrl: alertUrl, log: '发现新版本 v1.1.2' }],
		})
		const info = await ctx.updates.checkOne('official-identity.js', { force: true })
		assert.equal(info.status, 'official-alert')
		assert.equal(info.canAuto, true)
		assert.equal(info.updateKind, 'script')
		assert.equal(info.identityMatches, false)
		assert.equal(info.remoteName, 'Free listen')
		assert.equal(info.remoteAuthor, '远端作者')
	}
	finally { ctx.cleanup() }
})

test('query 形式且不以 .js 结尾的直链也能识别为音源脚本', async () => {
	const updateUrl = 'https://example.com/api/source?id=7'
	const ctx = setup(async target => {
		assert.equal(target, updateUrl)
		return { statusCode: 200, body: async () => namedSource({ name: 'query source', author: '作者甲', version: '2.0.0', updateUrl }) }
	})
	try {
		ctx.service.importSource('query.js', namedSource({ name: 'query source', author: '作者甲', version: '1.0.0', updateUrl }))
		const info = await ctx.updates.checkOne('query.js', { force: true })
		assert.equal(info.canAuto, true)
		assert.equal(info.updateKind, 'script')
		assert.equal(info.remoteVersion, '2.0.0')

		const result = await ctx.updates.applyUpdate('query.js')
		assert.equal(result.ok, true)
		assert.equal(result.mode, 'normal')
		assert.equal(result.identitiesMatch, true)
		assert.match(fs.readFileSync(path.join(ctx.dir, 'query.js'), 'utf8'), /@version 2\.0\.0/)
	}
	finally { ctx.cleanup() }
})

test('正常更新拒绝身份不一致，覆盖更新强制替换并备份', async () => {
	const updateUrl = 'https://example.com/api/source?id=identity'
	const remote = namedSource({ name: 'Beta 音源', author: '作者乙', version: '2.0.0', updateUrl })
	const ctx = setup(async target => {
		assert.equal(target, updateUrl)
		return { statusCode: 200, body: async () => remote }
	})
	try {
		ctx.service.importSource('alpha.js', namedSource({ name: 'Alpha 音源', author: '作者甲', version: '1.0.0', updateUrl }))
		const info = await ctx.updates.checkOne('alpha.js', { force: true })
		assert.equal(info.canAuto, true)
		assert.equal(info.identityMatches, false)
		assert.equal(info.remoteName, 'Beta 音源')
		assert.equal(info.remoteAuthor, '作者乙')

		await assert.rejects(ctx.updates.applyUpdate('alpha.js'), error => {
			assert.equal(error.code, 'identity-mismatch')
			assert.equal(error.canOverwrite, true)
			return true
		})
		assert.match(fs.readFileSync(path.join(ctx.dir, 'alpha.js'), 'utf8'), /Alpha 音源/)

		const overwritten = await ctx.updates.applyUpdate('alpha.js', { mode: 'overwrite' })
		assert.equal(overwritten.ok, true)
		assert.equal(overwritten.mode, 'overwrite')
		assert.equal(overwritten.identitiesMatch, false)
		assert.equal(overwritten.newName, 'Beta 音源')
		assert.match(fs.readFileSync(path.join(ctx.dir, 'alpha.js'), 'utf8'), /Beta 音源/)
		assert.ok(fs.readdirSync(path.join(ctx.dir, '.backups')).some(name => name.endsWith('alpha.js.bak')))
	}
	finally { ctx.cleanup() }
})

test('更新清单保留合法 HTTPS 直链', async () => {
	const ctx = setup(async target => ({
		statusCode: 200,
		headers: {},
		body: async () => target.endsWith('/source.js')
			? source('https://example.com/manifest.json').replace('1.0.0', '2.0.0')
			: JSON.stringify({ version: '2.0.0', updateUrl: 'https://example.com/source.js' }),
	}))
	try {
		ctx.service.importSource('update.js', source('https://example.com/manifest.json'))
		const result = await ctx.updates.checkOne('update.js', { force: true })
		assert.equal(result.canAuto, true)
		assert.equal(result.updateKind, 'script')
		assert.equal(result.updateUrl, 'https://example.com/source.js')
	}
	finally { ctx.cleanup() }
})
