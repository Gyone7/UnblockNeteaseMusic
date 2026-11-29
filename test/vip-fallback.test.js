const test = require('node:test')
const assert = require('node:assert')
const hook = require('../src/hook')

const originalVip = process.env.ENABLE_LOCAL_VIP
process.env.ENABLE_LOCAL_VIP = 'svip'

const ctxFor = (cookie, path = '/api/nuser/account/get', options = {}) => ({
	req: {headers: {cookie}, body: options.body || '', url: options.url || '/eapi/fallback'},
	res: {writableEnded: false},
	netease: {path, param: options.param || null},
	log: null,
})

test('serves the last patched membership response when upstream fails', () => {
	const ctx = ctxFor('MUSIC_U=owner-session')
	hook._internal.rememberVipFallback(ctx, '{"code":200,"profile":{"vipType":100}}', false)
	assert.equal(hook.request.fallback(ctx), true)
	assert.equal(ctx.proxyRes.statusCode, 200)
	assert.equal(ctx.proxyRes.readable, false)
	assert.equal(ctx.proxyRes.body.toString('utf8'), '{"code":200,"profile":{"vipType":100}}')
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

test('restores local vip environment', () => {
	if (originalVip === undefined) delete process.env.ENABLE_LOCAL_VIP
	else process.env.ENABLE_LOCAL_VIP = originalVip
})
