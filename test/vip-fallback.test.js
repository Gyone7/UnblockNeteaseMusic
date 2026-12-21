const test = require('node:test')
const assert = require('node:assert')

// 兜底缓存默认落盘到 sources/.fallback；单测关闭，避免污染仓库。
process.env.LX_FALLBACK_PERSIST = '0'
const hook = require('../src/hook')
const crypto = require('../src/crypto')

const originalVip = process.env.ENABLE_LOCAL_VIP
process.env.ENABLE_LOCAL_VIP = 'svip'

const ctxFor = (cookie, path = '/api/nuser/account/get', options = {}) => ({
	req: {headers: {cookie}, body: options.body || '', url: options.url || '/eapi/fallback'},
	res: {writableEnded: false},
	netease: {path, param: options.param || null},
	log: null,
})

test('maps the xeapi request path to the same api path and keeps eapi response crypto', () => {
	assert.equal(hook._internal.xeapiApiPath('/xeapi/music-vip-membership/front/vip/info'), '/api/music-vip-membership/front/vip/info')
	assert.equal(hook._internal.xeapiApiPath('/xeapi/batch?x=1'), '/api/batch')
	const plain = JSON.stringify({code: 200, data: {redVipLevel: 8}})
	const sealed = crypto.eapi.encrypt(Buffer.from(plain))
	assert.equal(crypto.eapi.decrypt(sealed).toString('utf8'), plain)
})

test('serves the last patched membership response when upstream fails', () => {
	const ctx = ctxFor('MUSIC_U=owner-session')
	hook._internal.rememberVipFallback(ctx, '{"code":200,"profile":{"vipType":100}}', false)
	assert.equal(hook.request.fallback(ctx), true)
	assert.equal(ctx.proxyRes.statusCode, 200)
	assert.equal(ctx.proxyRes.readable, false)
	assert.equal(ctx.proxyRes.body.toString('utf8'), '{"code":200,"profile":{"vipType":100}}')
})

test('fallback marks the request served and clears the upstream error', () => {
	const ctx = ctxFor('MUSIC_U=served-session')
	hook._internal.rememberVipFallback(ctx, '{"code":200,"profile":{"userId":10001,"vipType":100}}', false)
	ctx.error = new Error('connect ECONNREFUSED 127.0.0.1:80')
	assert.equal(hook.request.fallback(ctx), true)
	assert.equal(ctx.fallbackServed, true)
	assert.equal(ctx.error, null)
	assert.equal(ctx.proxyRes.headers['x-unblock-fallback'], 'vip-cache')
})

test('does not reuse a membership cache across cookies', () => {
	const owner = ctxFor('MUSIC_U=owner-session')
	hook._internal.rememberVipFallback(owner, '{"code":200,"profile":{"userId":7}}', false)
	const other = ctxFor('MUSIC_U=other-session')
	assert.equal(hook.request.fallback(other), false)
})

test('vipauth cache survives changing encrypted bodies but stays per resource type', () => {
	const first = ctxFor('MUSIC_U=resource-session', '/api/vipauth/app/auth/query', {
		body: 'first-encrypted-body',
		param: {resourceTypeList: '33', resourceIdList: '0'},
	})
	hook._internal.rememberVipFallback(first, '{"code":200,"data":[{"canUse":true,"resourceType":33}]}', false)
	const restarted = ctxFor('MUSIC_U=resource-session', '/api/vipauth/app/auth/query', {
		body: 'different-encrypted-body',
		param: {resourceTypeList: '33', resourceIdList: '0'},
	})
	assert.equal(hook.request.fallback(restarted), true)
	assert.match(restarted.proxyRes.body.toString('utf8'), /"resourceType":33/)

	const otherResource = ctxFor('MUSIC_U=resource-session', '/api/vipauth/app/auth/query', {
		body: 'first-encrypted-body',
		param: {resourceTypeList: '31', resourceIdList: '0'},
	})
	assert.equal(hook.request.fallback(otherResource), false)
})

test('does not fall back for playback paths', () => {
	const ctx = ctxFor('MUSIC_U=owner-session', '/api/song/enhance/player/url')
	hook._internal.rememberVipFallback(ctxFor('MUSIC_U=owner-session'), '{"code":200}', false)
	assert.equal(hook.request.fallback(ctx), false)
})

test('batch cache ignores nonce/timestamp and can rebuild from per-path parts', () => {
	const first = ctxFor('MUSIC_U=batch-session', '/batch', {
		param: {
			'/api/nuser/account/get': {e_r: true, timestamp: 1},
			'/api/music-vip-membership/client/vip/info': {e_r: true, timestamp: 1},
		},
	})
	hook._internal.rememberVipFallback(first, JSON.stringify({
		'/api/nuser/account/get': {code: 200, account: {id: 10001}, profile: {userId: 10001, vipType: 100}},
		'/api/music-vip-membership/client/vip/info': {code: 200, data: {userId: 10001}},
	}), false)

	// 完整 batch：参数里换了 timestamp，归一化后仍应命中整包缓存。
	const restarted = ctxFor('MUSIC_U=batch-session', '/batch', {
		param: {
			'/api/nuser/account/get': {e_r: true, timestamp: 999},
			'/api/music-vip-membership/client/vip/info': {e_r: true, timestamp: 999},
		},
	})
	restarted.error = new Error('timeout')
	assert.equal(hook.request.fallback(restarted), true)
	const full = JSON.parse(restarted.proxyRes.body.toString())
	assert.equal(full['/api/nuser/account/get'].profile.userId, 10001)
	assert.equal(full['/api/music-vip-membership/client/vip/info'].data.userId, 10001)

	// batch 组合变化：整包不命中，但账号子响应仍能从逐项缓存拼回来。
	const changed = ctxFor('MUSIC_U=batch-session', '/batch', {
		param: {
			'/api/nuser/account/get': {e_r: true, timestamp: 1000},
			'/api/v3/playlist/detail': {id: 123},
		},
	})
	changed.error = new Error('timeout')
	assert.equal(hook.request.fallback(changed), true)
	const partial = JSON.parse(changed.proxyRes.body.toString())
	assert.equal(partial['/api/nuser/account/get'].profile.userId, 10001)
	assert.equal(partial['/api/v3/playlist/detail'], undefined)
})

test('playlist metadata falls back to the last successful response', () => {
	const param = {id: 123, n: 1000, s: 0}
	const first = ctxFor('MUSIC_U=state-session', '/api/v3/playlist/detail', {param})
	hook._internal.rememberStateCache(first, '{"code":200,"playlist":{"id":123,"name":"测试歌单","trackCount":2}}')

	const failed = ctxFor('MUSIC_U=state-session', '/api/v3/playlist/detail', {
		param: {id: 123, n: 1000, s: 0, timestamp: 999},
	})
	failed.error = new Error('upstream body timeout')
	assert.equal(hook.request.fallback(failed), true)
	assert.equal(failed.proxyRes.headers['x-unblock-fallback'], 'state-cache')
	assert.match(failed.proxyRes.body.toString('utf8'), /测试歌单/)

	// 换一张歌单不能误命中别的歌单缓存。
	const other = ctxFor('MUSIC_U=state-session', '/api/v3/playlist/detail', {
		param: {id: 456, n: 1000, s: 0},
	})
	other.error = new Error('upstream body timeout')
	assert.equal(hook.request.fallback(other), false)
})

test('does not synthesize an account response when the real uid is unknown', () => {
	const ctx = ctxFor('MUSIC_U=brand-new-session')
	ctx.error = new Error('timeout')
	assert.equal(hook.request.fallback(ctx), false)
})

test('synthesized fallback encrypts for an eapi request before any response arrives', () => {
	const crypto = require('../src/crypto')
	const previousUid = process.env.LOCAL_VIP_UID
	process.env.LOCAL_VIP_UID = '10001'
	try {
		const ctx = ctxFor('MUSIC_U=eapi-new-session')
		ctx.netease.encrypted = true
		ctx.error = new Error('timeout')
		assert.equal(hook.request.fallback(ctx), true)
		const plain = crypto.eapi.decrypt(ctx.proxyRes.body).toString('utf8')
		assert.match(plain, /"userId":10001/)
		assert.match(plain, /"account"/)
		assert.match(plain, /"vipType":100/)
	}
	finally {
		if (previousUid === undefined) delete process.env.LOCAL_VIP_UID
		else process.env.LOCAL_VIP_UID = previousUid
	}
})

test('restores local vip environment', () => {
	if (originalVip === undefined) delete process.env.ENABLE_LOCAL_VIP
	else process.env.ENABLE_LOCAL_VIP = originalVip
	delete process.env.LX_FALLBACK_PERSIST
})
