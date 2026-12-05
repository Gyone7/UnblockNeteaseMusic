'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sourcesPath = require.resolve('../src/admin/sources')

const setup = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-fuzzy-dedupe-'))
	const previous = process.env.LX_SOURCES_DIR
	process.env.LX_SOURCES_DIR = dir
	delete require.cache[sourcesPath]
	const sources = require(sourcesPath)
	return { dir, previous, sources }
}

const teardown = ctx => {
	delete require.cache[sourcesPath]
	fs.rmSync(ctx.dir, { recursive: true, force: true })
	if (ctx.previous === undefined) delete process.env.LX_SOURCES_DIR
	else process.env.LX_SOURCES_DIR = ctx.previous
}

const script = (name, version, marker) => `/**
 * @name ${name}
 * @version ${version}
 */
globalThis.lx = { request() {} }
// ${marker}
`

test('bodyHash 识别只改头部元数据的重复脚本', () => {
	const ctx = setup()
	try {
		fs.writeFileSync(path.join(ctx.dir, 'keep.js'), script('Keep', '1.0', 'same body'), 'utf8')
		fs.writeFileSync(path.join(ctx.dir, 'copy.js'), script('Copy', '2.0', 'same body'), 'utf8')
		const old = new Date('2020-01-01T00:00:00Z')
		const recent = new Date('2021-01-01T00:00:00Z')
		fs.utimesSync(path.join(ctx.dir, 'keep.js'), old, old)
		fs.utimesSync(path.join(ctx.dir, 'copy.js'), recent, recent)

		// 内容哈希不同：默认去重不应命中
		assert.equal(ctx.sources.duplicateGroups().length, 0)

		const groups = ctx.sources.duplicateGroups({ fuzzy: true })
		assert.equal(groups.length, 1)
		assert.equal(groups[0].keep, 'keep.js')
		assert.deepEqual(groups[0].extras.map(item => item.name), ['copy.js'])

		const result = ctx.sources.dedupe({ fuzzy: true })
		assert.equal(result.groups, 1)
		assert.deepEqual(result.moved, [{ name: 'copy.js', kept: 'keep.js' }])
		assert.equal(ctx.sources.resolveEntry('copy.js'), null)
		assert.ok(fs.existsSync(path.join(result.dir, 'copy.js')))
	}
	finally { teardown(ctx) }
})

test('fuzzy 去重不会合并正文不同的脚本', () => {
	const ctx = setup()
	try {
		fs.writeFileSync(path.join(ctx.dir, 'one.js'), script('One', '1.0', 'body one'), 'utf8')
		fs.writeFileSync(path.join(ctx.dir, 'two.js'), script('Two', '2.0', 'body two'), 'utf8')
		assert.equal(ctx.sources.duplicateGroups({ fuzzy: true }).length, 0)
	}
	finally { teardown(ctx) }
})
