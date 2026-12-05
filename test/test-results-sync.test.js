'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const resultsPath = require.resolve('../src/admin/test-results')

test('删除/重命名音源时过滤测试报告中的旧行和计划', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-test-results-sync-'))
	process.env.LX_SOURCES_DIR = dir
	delete require.cache[resultsPath]
	const results = require(resultsPath)
	try {
		results.begin()
		results.record('plan', {
			sources: ['甲', '乙'],
			sourceFiles: ['a.js', 'b.js'],
			platforms: ['kg'],
			quality: 'all',
		})
		results.record('result', { source: '甲', sourceFile: 'a.js', platform: 'kg', quality: 'flac', ok: true })
		results.record('result', { source: '乙', sourceFile: 'b.js', platform: 'kg', quality: 'flac', ok: true })
		results.record('done', { total: 2, passed: 2, degraded: 0, skipped: 0, ms: 1 })

		const afterRemove = results.removeSource('a.js', '甲')
		assert.deepEqual(afterRemove.plan.sources, ['乙'])
		assert.deepEqual(afterRemove.plan.sourceFiles, ['b.js'])
		assert.deepEqual(afterRemove.results.map(item => item.sourceFile), ['b.js'])
		assert.equal(afterRemove.done, null)

		const afterRename = results.renameSource('b.js', 'c.js', '丙')
		assert.deepEqual(afterRename.plan.sources, ['丙'])
		assert.deepEqual(afterRename.plan.sourceFiles, ['c.js'])
		assert.deepEqual(afterRename.results.map(item => item.sourceFile), ['c.js'])
		assert.equal(afterRename.results[0].source, '丙')

		results.begin()
		results.record('plan', { sources: ['同名', '同名'], sourceFiles: ['a.js', 'b.js'], platforms: ['kg'] })
		results.record('result', { source: '同名', sourceFile: 'a.js', platform: 'kg', quality: 'flac', ok: true })
		results.record('result', { source: '同名', sourceFile: 'b.js', platform: 'kg', quality: 'flac', ok: true })
		const afterDuplicateRemove = results.removeSource('a.js', '同名')
		assert.deepEqual(afterDuplicateRemove.plan.sourceFiles, ['b.js'])
		assert.deepEqual(afterDuplicateRemove.results.map(item => item.sourceFile), ['b.js'])

		results.begin()
		results.record('plan', { sources: ['甲', '已删除'], sourceFiles: ['a.js', 'gone.js'], platforms: ['kg'] })
		results.record('result', { source: '甲', sourceFile: 'a.js', platform: 'kg', quality: 'flac', ok: true })
		results.record('result', { source: '已删除', sourceFile: 'gone.js', platform: 'kg', quality: 'flac', ok: true })
		const afterReconcile = results.reconcile([{name: 'a.js', display: '甲'}])
		assert.deepEqual(afterReconcile.plan.sources, ['甲'])
		assert.deepEqual(afterReconcile.plan.sourceFiles, ['a.js'])
		assert.deepEqual(afterReconcile.results.map(item => item.sourceFile), ['a.js'])
		assert.equal(afterReconcile.done, null)

		results.begin()
		results.record('plan', { sources: ['甲', '乙'], sourceFiles: ['a.js', 'b.js'], platforms: ['kg'] })
		results.record('result', { source: '甲', sourceFile: 'a.js', platform: 'kg', quality: 'flac', ok: true })
		results.record('result', { source: '乙', sourceFile: 'b.js', platform: 'kg', quality: 'flac', ok: true })
		results.removeSource('a.js', '甲')
		results.record('result', { source: '甲', sourceFile: 'a.js', platform: 'kg', quality: 'hires', ok: true })
		results.record('done', {
			total: 2,
			passed: 2,
			degraded: 0,
			skipped: 0,
			sources: [
				{ name: '甲', sourceFile: 'a.js', total: 1, passed: 1, degraded: 0, skipped: 0 },
				{ name: '乙', sourceFile: 'b.js', total: 1, passed: 1, degraded: 0, skipped: 0 },
			],
		})
		const lateDone = results.snapshot()
		assert.deepEqual(lateDone.results.map(item => item.sourceFile), ['b.js'])
		assert.deepEqual(lateDone.done.sources.map(item => item.sourceFile), ['b.js'])
		assert.equal(lateDone.done.total, 1)
	}
	finally {
		delete require.cache[resultsPath]
		if (process.env.LX_SOURCES_DIR === dir) delete process.env.LX_SOURCES_DIR
		fs.rmSync(dir, {recursive: true, force: true})
	}
})
