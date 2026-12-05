'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-attempt-ready-'))
process.env.LX_SOURCES_DIR = dir

const attempt = require('../src/provider/lx/attempt')
const sourceRuntime = require('../src/provider/lx/source-runtime')

test.after(() => {
	sourceRuntime.runtimeCache.clear()
	fs.rmSync(dir, { recursive: true, force: true })
})

test('ensureReady returns the runtime instance, not the ready signal value', async () => {
	const file = path.join(dir, 'ready-source.js')
	fs.writeFileSync(file, `
globalThis.lx.on('request', () => {})
globalThis.lx.send('inited', {
  status: true,
  sources: {wy: {name: '网易云音乐', actions: ['musicUrl'], qualitys: ['128k']}},
})
`, 'utf8')

	const context = attempt.sourceContext(file)
	const instance = await attempt.ensureReady(context, { deadline: Date.now() + 1000 })

	assert.equal(instance, context.instance)
	assert.deepEqual(Array.from(instance.sources.wy.qualitys), ['128k'])
})
