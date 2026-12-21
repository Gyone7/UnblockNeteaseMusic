'use strict'

const test = require('node:test')
const assert = require('node:assert')
const routes = require('../src/routes')
const vip = require('../src/vip')

test('每条注册路径都有角色，且没有重复登记', () => {
	const seen = new Set()
	for (const path of routes.API_PATHS) {
		assert.equal(seen.has(path), false, `重复登记：${path}`)
		seen.add(path)
		assert.ok(routes.roleOf(path), `缺少角色：${path}`)
		assert.ok(['vip', 'state', 'none'].includes(routes.cacheKindOf(path)), `缓存类型异常：${path}`)
	}
})

test('会员兜底覆盖账号、权益、授权与 batch', () => {
	for (const path of [
		'/api/nuser/account/get',
		'/api/w/nuser/account/get',
		'/api/music-vip-membership/client/vip/info',
		'/api/music-vip-membership/front/vip/info',
		'/api/vipauth/app/auth/query',
		'/batch',
		'/api/batch',
	]) {
		assert.equal(routes.isVipPath(path), true, path)
		assert.equal(vip.isFallbackPath(path), true, path)
	}
	assert.equal(routes.isVipPath('/api/v3/playlist/detail'), false)
})

test('用户详情按正则识别，不会当成固定路径', () => {
	assert.equal(routes.isTarget('/api/v1/user/detail/541801533'), true)
	assert.equal(routes.isTarget('/api/w/v1/user/detail'), true)
	assert.equal(routes.roleOf('/api/v1/user/detail/1'), 'user-detail')
	assert.equal(routes.isVipPath('/api/v1/user/detail/1'), true)
	// 前缀相近但不同的路径不能误判
	assert.equal(routes.isTarget('/api/v1/user/detailx'), false)
})

test('歌单元数据可回放，取链与搜索不回放', () => {
	for (const path of [
		'/api/v3/playlist/detail',
		'/api/v6/playlist/detail',
		'/api/playlist/v4/detail',
		'/api/song/enhance/privilege',
	]) {
		assert.equal(routes.cacheKindOf(path), 'state', path)
	}
	assert.equal(routes.cacheKindOf('/api/song/enhance/player/url'), 'none')
	assert.equal(routes.cacheKindOf('/api/cloudsearch/pc'), 'none')
})

test('xeapi 路径归一成对应的 api 路径', () => {
	assert.equal(routes.xeapiPath('/xeapi/music-vip-membership/front/vip/info'), '/api/music-vip-membership/front/vip/info')
	assert.equal(routes.xeapiPath('/xeapi/batch?x=1'), '/api/batch')
	assert.equal(routes.isVipPath('/api/music-vip-membership/front/vip/info'), true)
})