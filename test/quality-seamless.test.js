const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const freshModule = relative => {
	const target = require.resolve(relative)
	delete require.cache[target]
	return require(target)
}

const clearConfigChain = () => {
	for (const relative of ['../src/config', '../src/routing-config', '../src/provider/lx/source-runtime', '../src/admin/sources']) {
		try {
			delete require.cache[require.resolve(relative)]
		}
		catch (error) {}
	}
}

const tempSources = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-seamless-'))
	fs.writeFileSync(path.join(dir, 'demo.js'), 'module.exports = {}\n')
	return dir
}

test('capability cells survive an empty primary snapshot', () => {
	const dir = tempSources()
	fs.writeFileSync(path.join(dir, '.capabilities.backup.json'), JSON.stringify({
		'demo.js': {
			at: Date.now() - 60 * 1000,
			platforms: { wy: { qualitys: ['320k', 'flac'] } },
		},
	}))
	fs.writeFileSync(path.join(dir, '.capabilities.json'), '{}')
	process.env.LX_SOURCES_DIR = dir
	clearConfigChain()
	const sources = freshModule('../src/admin/sources')
	const capabilities = sources.readCapabilities()
	assert.deepStrictEqual(Object.keys(capabilities), ['demo.js'])
	assert.equal(sources.capabilityCells().length, 2)
	// The damaged primary generation was repaired from the backup.
	const primary = JSON.parse(fs.readFileSync(path.join(dir, '.capabilities.json'), 'utf8'))
	assert.ok(primary['demo.js'])
	fs.rmSync(dir, { recursive: true, force: true })
})

test('url cache survives a process restart', async () => {
	const dir = tempSources()
	process.env.LX_SOURCES_DIR = dir
	process.env.NODE_ENV = 'production'
	process.env.LX_URL_CACHE_PERSIST = 'true'
	clearConfigChain()
	const modulePath = require.resolve('../src/provider/lx/url-cache')
	delete require.cache[modulePath]
	let urlCache = require(modulePath)
	const info = { id: '123', name: 'song', artists: [{ name: 'artist' }] }
	urlCache.set(info, '320k', {
		url: 'https://example.com/a.mp3',
		source: 'demo.js',
		platform: 'wy',
		quality: '320k',
	})
	urlCache.flush()
	assert.ok(fs.existsSync(path.join(dir, '.url-cache.json')))
	delete require.cache[modulePath]
	clearConfigChain()
	urlCache = require(modulePath)
	const hit = urlCache.get(info, '320k', { quality: '320k' })
	assert.ok(hit)
	assert.equal(hit.url, 'https://example.com/a.mp3')
	fs.rmSync(dir, { recursive: true, force: true })
})
