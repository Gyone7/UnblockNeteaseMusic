'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-lx-window-'))
process.env.LX_SOURCES_DIR = dir
process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')

const { createRuntime } = require('../src/provider/lx/runtime')

const writeSource = (name, body) => {
	const file = path.join(dir, name)
	fs.writeFileSync(file, body, 'utf8')
	return file
}

test('使用 window.lx 注册的音源可以加载并初始化', async () => {
	const file = writeSource('window-source.js', `/**
 * @name Window Source
 * @description 用 window.lx 注册的官方写法
 */
const { EVENT_NAMES, on, send } = window.lx
on(EVENT_NAMES.request, ({ action }) => Promise.resolve({ source: 'kw', action, data: { url: 'http://example.com/a.mp3' } }))
send(EVENT_NAMES.inited, { status: true, sources: { kw: { name: '酷我', actions: ['musicUrl'], qualitys: ['128k'] } } })
`)
	const runtime = createRuntime(file, { initTimeout: 3000 })
	await runtime.ready
	assert.equal(runtime.loaded, true)
	assert.ok(runtime.sources.kw)
})

test('window 与 globalThis 指向同一个沙箱', async () => {
	const file = writeSource('window-alias.js', `/**
 * @name Window Alias
 */
globalThis.__aliasProbe = 'ok'
const { EVENT_NAMES, on, send } = window.lx
const same = window === globalThis
on(EVENT_NAMES.request, () => Promise.resolve({}))
send(EVENT_NAMES.inited, { status: true, sources: { alias: { same, probe: window.__aliasProbe } } })
`)
	const runtime = createRuntime(file, { initTimeout: 3000 })
	await runtime.ready
	assert.equal(runtime.loaded, true)
	assert.equal(runtime.sources.alias.same, true)
	assert.equal(runtime.sources.alias.probe, 'ok')
})