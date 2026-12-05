'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sourcesPath = require.resolve('../src/admin/sources')
const servicePath = require.resolve('../src/admin/source-service')

const setup = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-name-dedupe-'))
	const previous = process.env.LX_SOURCES_DIR
	process.env.LX_SOURCES_DIR = dir
	delete require.cache[sourcesPath]
	delete require.cache[servicePath]
	const sources = require(sourcesPath)
	const service = require(servicePath)
	return { dir, previous, sources, service }
}

const teardown = ctx => {
	delete require.cache[sourcesPath]
	delete require.cache[servicePath]
	fs.rmSync(ctx.dir, { recursive: true, force: true })
	if (ctx.previous === undefined) delete process.env.LX_SOURCES_DIR
	else process.env.LX_SOURCES_DIR = ctx.previous
}

const script = (name, version, author, marker) => `/**
 * @name ${name}
 * @version ${version}
 * @author ${author}
 */
globalThis.lx = { request() {} }
// ${marker}
`

test('同名多版本按 @name 归组，保留版本最高的一份', () => {
	const ctx = setup()
	try {
		fs.writeFileSync(path.join(ctx.dir, 'sea.js'), script('星海音乐源', 'v3.2.20', '万去了了', 'old'), 'utf8')
		fs.writeFileSync(path.join(ctx.dir, 'sea-2.js'), script('星海音乐源', 'v3.2.22', '万去了了', 'new'), 'utf8')
		fs.writeFileSync(path.join(ctx.dir, 'sea-3.js'), script('星海音乐源', 'v3.2.10', '万去了了', 'older'), 'utf8')
		const groups = ctx.sources.familyGroups()
		assert.equal(groups.length, 1)
		assert.equal(groups[0].key, '星海音乐源')
		assert.equal(groups[0].keep.name, 'sea-2.js')
		assert.deepEqual(groups[0].extras.map(item => item.name).sort(), ['sea-3.js', 'sea.js'])
		const report = ctx.sources.duplicateReport()
		assert.equal(report.named.groups.length, 1)
		assert.equal(report.named.extras, 2)
		assert.equal(report.exact.extras, 0)
	}
	finally { teardown(ctx) }
})

test('不同作者的脚本即使同名也不合并', () => {
	const ctx = setup()
	try {
		fs.writeFileSync(path.join(ctx.dir, 'a.js'), script('酷我音乐', '1.0', '作者甲', 'a'), 'utf8')
		fs.writeFileSync(path.join(ctx.dir, 'b.js'), script('酷我音乐', '1.0', '作者乙', 'b'), 'utf8')
		const groups = ctx.sources.familyGroups()
		assert.equal(groups.length, 1)
		assert.equal(groups[0].mixedAuthors, true)
	}
	finally { teardown(ctx) }
})

test('mode=name 只移动同名旧版本，names 过滤生效', () => {
	const ctx = setup()
	try {
		fs.writeFileSync(path.join(ctx.dir, 'sea.js'), script('星海音乐源', 'v3.2.20', '万去了了', 'old'), 'utf8')
		fs.writeFileSync(path.join(ctx.dir, 'sea-2.js'), script('星海音乐源', 'v3.2.22', '万去了了', 'new'), 'utf8')
		fs.writeFileSync(path.join(ctx.dir, 'other.js'), script('别的音源', '1.0', '别人', 'x'), 'utf8')
		const partial = ctx.sources.dedupe({ mode: 'name', names: ['sea.js'] })
		assert.deepEqual(partial.moved, [{ name: 'sea.js', kept: 'sea-2.js' }])
		assert.ok(ctx.sources.resolveEntry('sea.js') === null)
		assert.ok(ctx.sources.resolveEntry('sea-2.js'))
		assert.ok(ctx.sources.resolveEntry('other.js'))
	}
	finally { teardown(ctx) }
})

test('supersedeFamily 移走同作者旧版本，遇到相同内容返回 duplicate', () => {
	const ctx = setup()
	try {
		const oldText = script('星海音乐源', 'v3.2.20', '万去了了', 'old body')
		fs.writeFileSync(path.join(ctx.dir, 'sea.js'), oldText, 'utf8')
		const freshText = script('星海音乐源', 'v3.2.22', '万去了了', 'new body')
		const result = ctx.service.supersedeFamily('星海音乐源', freshText)
		assert.deepEqual(result.moved, ['sea.js'])
		assert.ok(ctx.sources.resolveEntry('sea.js') === null)

		fs.writeFileSync(path.join(ctx.dir, 'sea-2.js'), freshText, 'utf8')
		const again = ctx.service.supersedeFamily('星海音乐源', freshText)
		assert.equal(again.duplicate, 'sea-2.js')
		assert.deepEqual(again.moved, [])
	}
	finally { teardown(ctx) }
})
