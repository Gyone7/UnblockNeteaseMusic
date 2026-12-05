'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const modulePath = '../src/admin/github-auto'

const setup = t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-github-auto-'))
	const previous = process.env.LX_SOURCES_DIR
	process.env.LX_SOURCES_DIR = dir
	delete require.cache[require.resolve(modulePath)]
	const auto = require(modulePath)
	t.after(() => {
		auto.stopScheduler()
		delete require.cache[require.resolve(modulePath)]
		fs.rmSync(dir, { recursive: true, force: true })
		if (previous === undefined) delete process.env.LX_SOURCES_DIR
		else process.env.LX_SOURCES_DIR = previous
	})
	return { dir, auto }
}

test('时间点只接受 HH:MM，去重并排序', t => {
	const { auto } = setup(t)
	assert.deepEqual(auto.__testing.normalizeTimes(['9:05', '03:00', '03:00', '25:00', 'noon', ' 0:00 ', '12:60']), ['00:00', '03:00', '09:05'])
	assert.deepEqual(auto.__testing.normalizeTimes('03:00, 15:30'), ['03:00', '15:30'])
	assert.deepEqual(auto.__testing.normalizeTimes(''), [])
})

test('数值设置夹在安全范围内', t => {
	const { auto } = setup(t)
	assert.equal(auto.__testing.numberIn(0, 1, 8, 4), 1)
	assert.equal(auto.__testing.numberIn(99, 1, 8, 4), 8)
	assert.equal(auto.__testing.numberIn('abc', 1, 8, 4), 4)
	assert.equal(auto.__testing.numberIn(3.7, 1, 8, 4), 4)
})

test('并发池按上限并发且保序返回', async t => {
	const { auto } = setup(t)
	let active = 0
	let peak = 0
	const items = [1, 2, 3, 4, 5, 6, 7, 8]
	const results = await auto.__testing.mapLimit(items, 3, async value => {
		active += 1
		peak = Math.max(peak, active)
		await new Promise(resolve => setTimeout(resolve, 5))
		active -= 1
		return value * 2
	})
	assert.deepEqual(results, items.map(value => value * 2))
	assert.ok(peak <= 3, `并发峰值 ${peak} 超过限制`)
	assert.ok(peak >= 2, '并发没有真正并行')
})

test('设置保存后能读回，非法时间回落到默认值', t => {
	const { auto } = setup(t)
	auto.saveSettings({ enabled: false, times: ['bad'], concurrency: 9, repoLimit: 2, scriptLimit: 3, refreshTracked: false })
	const state = auto.status()
	assert.equal(state.settings.enabled, false)
	assert.deepEqual(state.settings.times, ['03:00'])
	assert.equal(state.settings.concurrency, 8)
	assert.equal(state.settings.repoLimit, 2)
	assert.equal(state.settings.scriptLimit, 3)
	assert.equal(state.settings.refreshTracked, false)
	auto.saveSettings({ enabled: true, times: '03:00,15:00' })
	assert.deepEqual(auto.status().settings.times, ['03:00', '15:00'])
	assert.equal(auto.status().settings.enabled, true)
})

test('状态默认包含进度、仓库列表与下次运行时间', t => {
	const { auto } = setup(t)
	const state = auto.status()
	assert.equal(state.progress.running, false)
	assert.ok(Array.isArray(state.repos))
	assert.ok(state.nextRunAt > 0, '开启定时后应算出下次运行时间')
	auto.saveSettings({ enabled: false })
	assert.equal(auto.status().nextRunAt, 0)
})

test('没有运行任务时停止指令是空操作', t => {
	const { auto } = setup(t)
	const result = auto.stop()
	assert.equal(result.stopped, false)
})
