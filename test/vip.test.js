const test = require('node:test')
const assert = require('node:assert')
const vip = require('../src/vip')

test('syncs vip type on own user detail before vip info or account arrives', () => {
	// 客户端重启时，user/detail 可能先于 vip/info 到达；不能因为还不知道
	// owner uid 就放过这份详情，否则客户端会缓存 vipType=0，歌单变灰。
	const detail = {profile: {userId: 10001, vipType: 0, vipRights: null}}
	assert.equal(vip.applyLocalVip(detail, '/api/w/v1/user/detail', {mode: 'svip', uids: []}), true)
	assert.equal(detail.profile.vipType, 100)
	// 用户详情也要补 vipRights：只有 vipType 时客户端能把 Master 画出来，
	// 但取链会降回 lossless。
	assert.equal(detail.profile.vipRights.redplus.rights, true)
	assert.equal(detail.profile.vipRights.redVipLevel, 8)
})

test('maps a bitrate to the quality level the client understands', () => {
	assert.equal(vip.audioLevel(128000), 'standard')
	assert.equal(vip.audioLevel(192000), 'higher')
	assert.equal(vip.audioLevel(320000), 'exhigh')
	assert.equal(vip.audioLevel(999000), 'lossless')
})

test('releases a free privilege without local vip', () => {
	const item = {
		fee: 1, payed: 0, st: -1, pl: 0, dl: 0, sp: 0, cp: 0, subp: 0,
		plLevel: 'none', dlLevel: 'none', flLevel: 'none',
	}
	vip.patchItem(item, null)
	assert.equal(item.fee, 0)
	assert.equal(item.payed, 1)
	assert.equal(item.st, 0)
	assert.equal(item.subp, 1)
	assert.equal(item.sp, 7)
	assert.equal(item.cp, 1)
	assert.equal(item.pl, 320000)
	assert.equal(item.dl, 320000)
	assert.equal(item.plLevel, 'exhigh')
	assert.equal(item.dlLevel, 'exhigh')
})

test('raises a privilege to master for a local svip', () => {
	const item = {
		fee: 1, payed: 0, st: 0, pl: 320000, dl: 320000, sp: 7, cp: 1, subp: 1,
		maxbr: 999000, playMaxbr: 0, downloadMaxbr: 0,
		maxBrLevel: 'hires', playMaxBrLevel: 'hires', downloadMaxBrLevel: 'hires',
		plLevel: 'exhigh', dlLevel: 'exhigh', flLevel: 'none',
	}
	vip.patchItem(item, 'svip')
	// SVIP 的数值上限抬到沉浸环绕声(sky 5999000)，等级名仍是母带。
	assert.equal(item.maxbr, 5999000)
	assert.equal(item.playMaxbr, 5999000)
	assert.equal(item.downloadMaxbr, 5999000)
	assert.equal(item.pl, 5999000)
	assert.equal(item.dl, 5999000)
	assert.equal(item.maxBrLevel, 'jymaster')
	assert.equal(item.playMaxBrLevel, 'jymaster')
	assert.equal(item.downloadMaxBrLevel, 'jymaster')
	assert.equal(item.plLevel, 'jymaster')
	assert.equal(item.dlLevel, 'jymaster')
})

test('keeps a cvip at lossless with a matching maxbr', () => {
	const item = {
		fee: 0, payed: 0, st: 0, pl: 320000, dl: 320000, sp: 7, cp: 1, subp: 1,
		maxbr: 999000, playMaxbr: 999000, downloadMaxbr: 999000,
		maxBrLevel: 'vivid', playMaxBrLevel: 'vivid', downloadMaxBrLevel: 'vivid',
		plLevel: 'exhigh', dlLevel: 'exhigh', flLevel: 'exhigh',
	}
	vip.patchItem(item, 'cvip')
	assert.equal(item.maxbr, 999000)
	assert.equal(item.pl, 999000)
	assert.equal(item.dl, 999000)
	assert.equal(item.plLevel, 'lossless')
	assert.equal(item.dlLevel, 'lossless')
})

test('maps a privilege to master even when upstream advertises vivid or dolby', () => {
	const vivid = {
		fee: 0, payed: 0, st: 0, pl: 320000, dl: 320000, sp: 7, cp: 1, subp: 1,
		maxbr: 999000, playMaxbr: 999000, downloadMaxbr: 999000,
		maxBrLevel: 'vivid', playMaxBrLevel: 'vivid', downloadMaxBrLevel: 'vivid',
		plLevel: 'exhigh', dlLevel: 'exhigh', flLevel: 'exhigh',
	}
	vip.patchItem(vivid, 'svip')
	assert.equal(vivid.plLevel, 'jymaster')
	assert.equal(vivid.dlLevel, 'jymaster')
	assert.equal(vivid.maxbr, 5999000)

	const dolby = {
		fee: 0, payed: 0, st: 0, pl: 128000, dl: 128000, sp: 7, cp: 1, subp: 1,
		maxbr: 999000, playMaxbr: 999000, downloadMaxbr: 999000,
		maxBrLevel: 'dolby', playMaxBrLevel: 'dolby', downloadMaxBrLevel: 'dolby',
		plLevel: 'standard', dlLevel: 'standard', flLevel: 'standard',
	}
	vip.patchItem(dolby, 'svip')
	assert.equal(dolby.plLevel, 'jymaster')
	assert.equal(dolby.dlLevel, 'jymaster')
	assert.equal(dolby.maxbr, 5999000)
})

test('patches the vip entitlement response as a cvip', () => {
	const info = {data: {userId: 7, now: 1700000000000}}
	assert.equal(vip.applyLocalVip(info, '/api/music-vip-membership/client/vip/info', {mode: 'cvip', uids: []}), true)
	assert.equal(info.data.redVipLevel, 7)
	assert.equal(info.data.redVipAnnualCount, 1)
	assert.equal(info.data.associator.vipCode, 100)
	assert.equal(info.data.musicPackage.vipCode, 230)
	assert.equal(info.data.redplus, undefined)
})

test('adds the svip entitlement only for svip mode', () => {
	const info = {data: {userId: 7, now: 1700000000000}}
	assert.equal(vip.applyLocalVip(info, '/api/music-vip-membership/front/vip/info', {mode: 'svip', uids: []}), true)
	assert.equal(info.data.redplus.vipCode, 300)
	assert.equal(info.data.albumVip.vipCode, 400)
	assert.equal(info.data.albumVip.vipLevel, 0)
})

test('patches the account vip flag', () => {
	const account = {profile: {userId: 7, vipType: 0}, account: {vipType: 0}}
	assert.equal(vip.applyLocalVip(account, '/api/nuser/account/get', {mode: 'svip', uids: []}), true)
	assert.equal(account.profile.vipType, 100)
	assert.equal(account.account.vipType, 100)

	const cvip = {profile: {userId: 7, vipType: 0}}
	vip.applyLocalVip(cvip, '/api/w/nuser/account/get', {mode: 'cvip', uids: []})
	assert.equal(cvip.profile.vipType, 11)
})

test('patches account vip type to 100 for svip', () => {
	const account = {profile: {userId: 7, vipType: 0, vipRights: {redplus: {rights: true}}}}
	vip.applyLocalVip(account, '/api/nuser/account/get', {mode: 'svip', uids: []})
	assert.equal(account.profile.vipType, 100)
	assert.equal(account.profile.vipRights.redplus.rights, true)
	assert.equal(account.profile.vipRights.redplus.vipCode, 300)
	assert.equal(account.profile.vipRights.redVipLevel, 8)
})

test('patches own user detail after account uid is known', () => {
	const account = {profile: {userId: 10001, vipType: 0}}
	vip.applyLocalVip(account, '/api/nuser/account/get', {mode: 'svip', uids: []})
	const detail = {profile: {userId: 10001, vipType: 0, vipRights: null}}
	assert.equal(vip.applyLocalVip(detail, '/api/w/v1/user/detail/10001', {mode: 'svip', uids: []}), true)
	assert.equal(detail.profile.vipType, 100)
	assert.equal(detail.profile.vipRights.redplus.rights, true)

	const other = {profile: {userId: 6397142681, vipType: 0, vipRights: null}}
	assert.equal(vip.applyLocalVip(other, '/api/w/v1/user/detail/6397142681', {mode: 'svip', uids: []}), false)
})

test('records the owner from vip info and patches that user detail', () => {
	const info = {data: {userId: 10001, now: 1700000000000}}
	assert.equal(vip.applyLocalVip(info, '/api/music-vip-membership/client/vip/info', {mode: 'svip', uids: [10001]}), true)
	const detail = {profile: {userId: 10001, vipType: 0, vipRights: null}}
	assert.equal(vip.applyLocalVip(detail, '/api/w/v1/user/detail/10001', {mode: 'svip', uids: [10001]}), true)
	assert.equal(detail.profile.vipType, 100)
	assert.equal(detail.profile.vipRights.redplus.rights, true)

	// 客户端原始路径带 uid，代理路由阶段会去掉末尾数字，规则也要命中基础路径。
	const stripped = {profile: {userId: 10001, vipType: 0, vipRights: null}}
	assert.equal(vip.applyLocalVip(stripped, '/api/w/v1/user/detail', {mode: 'svip', uids: [10001]}), true)
	assert.equal(stripped.profile.vipType, 100)

	const other = {profile: {userId: 6397142681, vipType: 0, vipRights: null}}
	assert.equal(vip.applyLocalVip(other, '/api/w/v1/user/detail/6397142681', {mode: 'svip', uids: [10001]}), false)
})

test('sets the retained high-quality capability bits and clears the trial and removed bits', () => {
	const qualityBits =
		(1 << 12) | (1 << 14) | (1 << 16) | (1 << 17) | (1 << 18)
	const removedBits =
		(1 << 21)
	const item = {
		flag: 3638276, // 含试听位和歌曲的高音质能力位
		pl: 320000, dl: 320000, plLevel: 'exhigh', dlLevel: 'exhigh',
		freeTrialPrivilege: {resConsumable: true, userConsumable: true, listenType: 3},
	}
	vip.patchItem(item, 'svip')
	assert.equal(item.flag & 1024, 0)
	assert.equal(item.flag & qualityBits, qualityBits)
	assert.equal(item.flag & removedBits, 0)
	assert.equal(item.freeTrialPrivilege.resConsumable, false)
	assert.equal(item.freeTrialPrivilege.userConsumable, false)
})

test('hides the Hi-Res capability bit without removing Master', () => {
	const item = {
		flag: 3638276,
		pl: 320000, dl: 320000, plLevel: 'exhigh', dlLevel: 'exhigh',
	}
	process.env.LX_HIDE_HIRES = 'true'
	try {
		vip.patchItem(item, 'svip')
	} finally {
		delete process.env.LX_HIDE_HIRES
	}
	assert.equal(item.flag & (1 << 12), 0)
	assert.notEqual(item.flag & (1 << 16), 0)
	assert.equal(item.maxbr, 5999000)
})

test('does not clear flags when local vip is disabled', () => {
	const item = {flag: 3638276, pl: 320000, dl: 320000, freeTrialPrivilege: {resConsumable: true}}
	vip.patchItem(item, null)
	assert.equal(item.flag, 3638276)
	assert.equal(item.freeTrialPrivilege.resConsumable, true)
})

test('patches vip endpoints nested in a batch response', () => {
	const batch = {
		'/api/nuser/account/get': {profile: {userId: 7, vipType: 0}},
		'/api/music-vip-membership/client/vip/info': {data: {userId: 7}},
	}
	assert.equal(vip.applyLocalVip(batch, '/batch', {mode: 'cvip', uids: []}), true)
	assert.equal(batch['/api/nuser/account/get'].profile.vipType, 11)
	assert.equal(batch['/api/music-vip-membership/client/vip/info'].data.redVipLevel, 7)
})

test('leaves an account outside LOCAL_VIP_UID untouched', () => {
	const account = {profile: {userId: 8, vipType: 0}}
	assert.equal(vip.applyLocalVip(account, '/api/nuser/account/get', {mode: 'svip', uids: [7]}), false)
	assert.equal(account.profile.vipType, 0)
})

test('does nothing when local vip is disabled', () => {
	assert.equal(vip.applyLocalVip({profile: {userId: 7, vipType: 0}}, '/api/nuser/account/get', {mode: null, uids: []}), false)
})

test('treats membership bootstrap endpoints as fallback candidates', () => {
	assert.equal(vip.isFallbackPath('/api/music-vip-membership/client/vip/info'), true)
	assert.equal(vip.isFallbackPath('/api/nuser/account/get'), true)
	assert.equal(vip.isFallbackPath('/api/w/v1/user/detail'), true)
	assert.equal(vip.isFallbackPath('/api/vipauth/app/auth/query'), true)
	assert.equal(vip.isFallbackPath('/batch'), true)
	assert.equal(vip.isFallbackPath('/api/song/enhance/player/url'), false)
})

test('unlocks vipauth resource grants for a local member', () => {
	const auth = {data: [
		{canUse: false, canNotUseReasonCode: 1004, resourceType: 31, expireTime: 0, trialStatus: 0},
		{canUse: false, canNotUseReasonCode: 1004, resourceType: 41, expireTime: 0, trialStatus: 0},
	]}
	assert.equal(vip.applyLocalVip(auth, '/api/vipauth/app/auth/query', {mode: 'svip', uids: []}), true)
	for (const item of auth.data) {
		assert.equal(item.canUse, true)
		assert.equal(item.canNotUseReasonCode, 0)
		assert.ok(item.expireTime > Date.now())
	}
})

test('reads the member tier from ENABLE_LOCAL_VIP', () => {
	const previous = process.env.ENABLE_LOCAL_VIP
	try {
		process.env.ENABLE_LOCAL_VIP = 'svip'
		assert.equal(vip.mode(), 'svip')
		process.env.ENABLE_LOCAL_VIP = 'true'
		assert.equal(vip.mode(), 'cvip')
		process.env.ENABLE_LOCAL_VIP = 'false'
		assert.equal(vip.mode(), null)
	}
	finally {
		if (previous === undefined) delete process.env.ENABLE_LOCAL_VIP
		else process.env.ENABLE_LOCAL_VIP = previous
	}
})

test('disables npu upscaling so the client asks for a real jymaster stream', () => {
	const delivery = {code: 200, data: {modelList: [
		{modelId: 'super_res_model', modelOffline: false},
		{modelId: 'emoFX', modelOffline: false},
	]}}
	assert.equal(vip.applyLocalVip(delivery, '/api/dai/distribute/getModelInfoList', {mode: null}), true)
	assert.deepEqual(delivery.data.modelList.map(item => item.modelId), ['emoFX'])

	const abtest = {data: [
		{expName: 'PH-PC-NPU-Switch', expGroupName: 'c'},
		{expName: 'other-exp', expGroupName: 'c'},
	]}
	assert.equal(vip.applyLocalVip(abtest, '/api/rtrs/abt/front/expinfo/list', {mode: null}), true)
	assert.equal(abtest.data[0].expGroupName, 't1')
	assert.equal(abtest.data[1].expGroupName, 'c')
})
