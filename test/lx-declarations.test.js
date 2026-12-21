'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const declarations = require('../src/provider/lx/declarations')
const tester = require('../src/admin/tester')

test('解析能力时统一音质别名并保留原始写法', () => {
	const snapshot = declarations.snapshot({
		sources: {
			kg: {
				name: '酷狗',
				actions: ['musicURL', 'lyric'],
				qualitys: ['320K', 'FLAC', 'flac', '24bit', '24-bit', 'Hi-Res', 'JYMaster', 'Atmos+'],
			},
			tx: { actions: ['search'], qualitys: ['128K'] },
			wy: { actions: [], qualitys: ['320k', 'flac'] },
		},
		updateAlerts: [],
		lx: { currentScriptInfo: {} },
	})
	assert.deepEqual(snapshot.platforms.kg.qualitys, ['320k', 'flac', 'flac24bit', 'hires', 'master', 'atmos_plus'])
	assert.deepEqual(snapshot.platforms.kg.actions, ['musicUrl', 'lyric'])
	assert.equal(snapshot.platforms.kg.supportsMusicUrl, true)
	assert.deepEqual(snapshot.platforms.kg.rawQualitys, ['320K', 'FLAC', 'flac', '24bit', '24-bit', 'Hi-Res', 'JYMaster', 'Atmos+'])

	assert.equal(snapshot.platforms.tx.supportsMusicUrl, false)
	assert.deepEqual(snapshot.platforms.tx.qualitys, ['128k'])
	assert.equal(snapshot.platforms.wy.supportsMusicUrl, null)
	assert.deepEqual(snapshot.platforms.wy.qualitys, ['320k', 'flac'])
	assert.equal(Object.prototype.hasOwnProperty.call(snapshot.platforms.wy, 'rawQualitys'), false)
})

test('旧能力文件的数组写法也会归一化，且区分未声明与明确不支持 musicUrl', () => {
	const platforms = declarations.normalizePlatforms({
		kg: ['320K', 'FLAC', 'flac'],
		tx: { actions: ['search'], qualitys: ['128k'] },
		wy: { actions: [], qualitys: ['320k'] },
	})
	assert.deepEqual(platforms.kg.qualitys, ['320k', 'flac'])
	assert.equal(platforms.kg.supportsMusicUrl, null)
	assert.equal(platforms.kg.rawQualitys.includes('FLAC'), true)
	assert.equal(declarations.supportsMusicUrl(platforms.kg), true)
	assert.equal(declarations.supportsMusicUrl(platforms.tx), false)
	assert.equal(declarations.supportsMusicUrl(platforms.wy), true)
})

test('能力体检按归一化后的声明档位匹配，跳过明确不支持取链的平台', () => {
	const runtime = {
		sources: {
			kg: { actions: ['musicURL'], qualitys: ['320K', 'FLAC', '24bit'] },
			tx: { actions: ['search'], qualitys: ['320k'] },
			wy: { actions: [], qualitys: ['128K'] },
		},
	}
	const kg = tester.__testing.qualitiesFor(runtime, 'kg', 'all')
	assert.deepEqual(kg.declared, ['320k', 'flac', 'flac24bit'])
	assert.equal(kg.supported, true)
	// “全部音质”按客户端档位展开；是否声明由 qualityPlan 决定跳过或探测。
	assert.deepEqual(kg.qualities, ['master', 'hires', 'flac', '320k', '128k'])
	const tx = tester.__testing.qualitiesFor(runtime, 'tx', 'all')
	assert.equal(tx.supported, false)
	assert.deepEqual(tx.qualities, [])
	const wy = tester.__testing.qualitiesFor(runtime, 'wy', 'all')
	assert.equal(wy.supported, true)
	assert.deepEqual(wy.declared, ['128k'])
})