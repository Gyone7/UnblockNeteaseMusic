'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { runRoute } = require('../src/provider/lx/route-executor')

const config = overrides => Object.assign({
	slots: 2, hedge: 1, sourceInflight: 1, cellInflight: 1,
	sourceTries: 3, qualityTries: 1, maxAttempts: 12,
	candidateBudgetMs: 1000, rungBudgetMs: 0, rungFailures: 2, atmosTries: 2,
}, overrides)
const source = name => ({ name, file: name, attempts: 0, platformTries: new Map(), qualityFailures: new Map() })
const stage = (quality, names) => ({
	quality,
	candidates: names.map(name => ({ quality, platform: 'wy', source: source(name) })),
})

test('当前档命中后不再启动任何降级档', async () => {
	const calls = []
	const result = await runRoute({
		stages: [stage('master', ['master.js']), stage('hires', ['hires.js']), stage('flac', ['flac.js'])],
		route: config(), deadline: Date.now() + 1000,
		attemptOne: async candidate => {
			calls.push(candidate.quality)
			return { url: `https://cdn.example/${candidate.quality}`, quality: candidate.quality }
		},
		recordTimeout: () => {},
	})
	assert.equal(result.stopReason, 'matched')
	assert.equal(result.winner.quality, 'master')
	assert.deepEqual(calls, ['master'])
})

test('只有当前档失败后才进入下一档，下一档成功即停止', async () => {
	const calls = []
	const result = await runRoute({
		stages: [stage('master', ['master.js']), stage('hires', ['hires.js']), stage('flac', ['flac.js'])],
		route: config(), deadline: Date.now() + 1000,
		attemptOne: async candidate => {
			calls.push(candidate.quality)
			return candidate.quality === 'hires'
				? { url: 'https://cdn.example/hires', quality: 'hires' }
				: { failed: true, error: 'no master' }
		},
		recordTimeout: () => {},
	})
	assert.equal(result.winner.quality, 'hires')
	assert.deepEqual(calls, ['master', 'hires'])
	assert.deepEqual(result.stages.map(item => item.outcome), ['exhausted', 'matched'])
})

test('单档失败上限阻止坏源矩阵继续扩散', async () => {
	const calls = []
	const high = Array.from({ length: 20 }, (_, index) => `bad-${index}.js`)
	const result = await runRoute({
		stages: [stage('hires', high), stage('flac', ['good.js'])],
		route: config(), deadline: Date.now() + 1000,
		attemptOne: async candidate => {
			calls.push(`${candidate.quality}:${candidate.source.name}`)
			return candidate.quality === 'flac'
				? { url: 'https://cdn.example/flac', quality: 'flac' }
				: { failed: true, error: 'bad source' }
		},
		recordTimeout: () => {},
	})
	assert.equal(result.attempts, 3)
	assert.equal(calls.filter(item => item.startsWith('hires:')).length, 2)
	assert.equal(result.winner.quality, 'flac')
})

test('慢速高档有独立时间片，迟到结果不能覆盖已交付降级', async () => {
	let finishSlow
	const slow = new Promise(resolve => { finishSlow = resolve })
	const result = await runRoute({
		stages: [stage('hires', ['slow.js']), stage('flac', ['good.js'])],
		route: config({ rungBudgetMs: 60, candidateBudgetMs: 60 }), deadline: Date.now() + 300,
		attemptOne: candidate => candidate.quality === 'hires'
			? slow
			: Promise.resolve({ url: 'https://cdn.example/flac', quality: 'flac' }),
		recordTimeout: () => {},
	})
	assert.equal(result.winner.quality, 'flac')
	assert.equal(result.stopReason, 'matched')
	assert.ok(result.stages[0].failures <= 1)
	finishSlow({ url: 'https://cdn.example/late-hires', quality: 'hires' })
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(result.winner.quality, 'flac')
})

test('同档允许有限并发，但第一个有效结果会取消其他逻辑任务', async () => {
	const calls = []
	let finishSecond
	const second = new Promise(resolve => { finishSecond = resolve })
	const result = await runRoute({
		stages: [stage('hires', ['one.js', 'two.js']), stage('flac', ['fallback.js'])],
		route: config({ hedge: 2, slots: 2 }), deadline: Date.now() + 1000,
		attemptOne: async candidate => {
			calls.push(candidate.source.name)
			return candidate.source.name === 'one.js'
				? { url: 'https://cdn.example/hires', quality: 'hires' }
				: second
		},
		recordTimeout: () => {},
	})
	assert.equal(result.winner.quality, 'hires')
	assert.deepEqual(calls.sort(), ['one.js', 'two.js'])
	finishSecond({ url: 'https://cdn.example/late', quality: 'hires' })
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(result.winner.url, 'https://cdn.example/hires')
})
