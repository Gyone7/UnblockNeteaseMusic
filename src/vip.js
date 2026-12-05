// 本地会员伪装。
//
// 桌面客户端是否允许选择无损 / Hi-Res 由账号的 VIP 标记决定，单曲能否按某个
// 音质播放则由这首歌的 privilege 决定。只替换播放直链不会碰这两处判断，所以
// 用户一选择高音质，客户端在发请求之前就弹出「开通会员」。
//
// ENABLE_LOCAL_VIP 让代理把这两处都按付费会员来回答：
//   true / cvip -> 黑胶 VIP（vipType 11，最高无损）
//   svip        -> 黑胶 SVIP（vipType 100，解锁母带；实测客户端认 100 才发 jymaster）
// LOCAL_VIP_UID 可选，只对列出的用户 id 生效。

const appConfig = require('./config')

const VIP_INFO_PATHS = [
	'/api/music-vip-membership/client/vip/info',
	'/api/music-vip-membership/front/vip/info',
]

const VIP_ACCOUNT_PATHS = [
	'/api/nuser/account/get',
	'/api/w/nuser/account/get',
]

// 顶栏「¥4续费」营销图标；清空后客户端会回退到真正的会员等级标。
const VIP_ICON_PATHS = ['/api/delivery/cashier/pc/vip/icon']
// 新版桌面客户端启动时会用 vipauth 查询资源授权，返回的 canUse=false 会直接
// 让音质/下载入口变灰；它和 vip/info、nuser/account 是同一层启动依赖。
const VIP_AUTH_PATHS = ['/api/vipauth/app/auth/query']

// 桌面客户端 3.x 的 NPU（AI 超分）开关一旦打开，用户选「超清母带 / 臻音」时
// 客户端不会发 level=jymaster，而是先用 level=lossless 取原始音频，再在本地
// 用模型超分，最后把响应里的 level 改回 jymaster。后果：后台日志永远看不到
// 母带请求，代理也没机会按母带路由，实际播的是无损超分出来的假母带。
//
// 下面两个接口决定 NPU 是否启用，把它们改成「不支持」，客户端才会发真实的
// level=jymaster。客户端对两者都有容错：modelList 为空或 modelOffline=true 走
// NpuInit_Delivery_Undercover / NoSupport 直接返回；abtest 分组不是 "c" 时走
// NpuInit_Blacklist 直接返回。
const NPU_DELIVERY_PATHS = ['/api/dai/distribute/getModelInfoList']
const ABTEST_PATHS = ['/api/rtrs/abt/front/expinfo/list']
// 实验名固定；分组改成 t1 命中客户端的黑名单分支。
const NPU_ABTEST_EXP = 'PH-PC-NPU-Switch'
const NPU_ABTEST_GROUP = 't1'

const BATCH_PATHS = new Set(['/batch', '/api/batch'])
const isFallbackPath = path => BATCH_PATHS.has(path)
	|| VIP_INFO_PATHS.includes(path)
	|| VIP_ACCOUNT_PATHS.includes(path)
	|| VIP_ICON_PATHS.includes(path)
	|| VIP_AUTH_PATHS.includes(path)
	|| USER_DETAIL_PATHS.some(pattern => pattern.test(path))
	|| NPU_DELIVERY_PATHS.includes(path)
	|| ABTEST_PATHS.includes(path)
const YEAR = 366 * 24 * 60 * 60 * 1000
const VIP_LEVEL = 7
// 客户端音质菜单直接读 privilege.flag 的能力位：
// hires(12) / dolby(14) / jymaster(16) / jyeffect(17) / sky(18)。
// sky(沉浸环绕声) 可以由音源里真实的 6 声道 atmos 文件交付，所以放出来；
// vivid(全景声, bit21) 仍然清掉——没有任何音源能给 7.1/Audio Vivid，
// 强行放出来只能拿 5.1 冒充，属于假交付。
const TRY_FLAG_BIT = 1 << 10
const HIRES_FLAG_BIT = 1 << 12
const SKY_FLAG_BIT = 1 << 18
const QUALITY_FLAG_BITS = HIRES_FLAG_BIT | (1 << 14) | (1 << 16) | (1 << 17) | SKY_FLAG_BIT
const REMOVED_QUALITY_BITS = (1 << 21)
// 头像旁的 SVIP 标：redplus.rights 为 true 且 redVipLevel >= 8 时客户端画 SVIP 标，
// 小于 8 会画成普通黑胶等级标。
const SVIP_BADGE_LEVEL = 8
// 客户端启动后还会拉一次自己的用户详情，这一份会覆盖账号响应里的会员资料。
// 只改 userId 与当前登录账号一致的详情，避免把别人的会员标也改出来。
const USER_DETAIL_PATHS = [/^\/api\/w\/v1\/user\/detail(?:\/.*)?$/, /^\/api\/v1\/user\/detail(?:\/.*)?$/]
let ownerUid = 0

const LEVELS = [
	'standard', 'higher', 'exhigh', 'lossless', 'hires',
	'jyeffect', 'dolby', 'atmos', 'sky', 'jymaster',
]

// 客户端音质菜单和歌曲列表角标都按 privilege 的 maxbr 生成；
// 只改 plLevel 而不抬高 maxbr，菜单最多只到 SQ。
const LEVEL_BITRATE = {
	standard: 128000,
	higher: 192000,
	exhigh: 320000,
	lossless: 999000,
	hires: 1999000,
	dolby: 2999000,
	jyeffect: 3999000,
	jymaster: 4999000,
	sky: 5999000,
	atmos: 6999000,
}

const mode = () => {
	const value = String(appConfig.vip.mode || '').trim().toLowerCase()
	if (value === 'svip') return 'svip'
	if (value === 'true' || value === '1' || value === 'cvip') return 'cvip'
	return null
}

const uids = () => appConfig.vip.uids

// 仅用于排查会员伪装是否真的命中；默认关闭。
const debug = (...args) => {
	if (appConfig.vip.debug) console.log('[local-vip]', ...args)
}

// 客户端用字符串音质等级描述一首歌的实际码率。
const audioLevel = br => {
	const value = Number(br) || 0
	// 高码率无损不再一律压成 lossless：让客户端至少识别到 Hi-Res /
	// 母带档，配合 patchItem 的 flag 位一起把音质菜单放开。码率无法区分
	// jymaster 与 hires，这里保守地映射到 hires，具体档位仍由 song.level 决定。
	if (value >= 1999000) return 'hires'
	if (value >= 999000) return 'lossless'
	if (value >= 320000) return 'exhigh'
	if (value >= 192000) return 'higher'
	return 'standard'
}

// 会员权益响应：associator / musicPackage 是黑胶 VIP 与音乐包，redplus 才是 SVIP。
// 客户端靠这一份判断账号能播放、下载到什么音质。
const patchEntitlement = (info, level, allowed) => {
	const data = info && info.data
	if (!data) return false
	if (allowed.length && !allowed.includes(Number(data.userId))) return false
	// 配置了 LOCAL_VIP_UID 时由 vip/info 确认本人；未配置白名单时本地会员
	// 对所有账号生效，也顺手记下当前账号，供用户详情按本人放行。
	if (!ownerUid) ownerUid = Number(data.userId) || ownerUid
	const now = Number(data.now) || Date.now()
	const expireTime = now + YEAR
	const base = {
		iconUrl: null,
		dynamicIconUrl: null,
		isSign: false,
		isSignIap: false,
		isSignDeduct: false,
		isSignIapDeduct: false,
	}
	try {
		data.redVipLevel = level === 'svip' ? SVIP_BADGE_LEVEL : VIP_LEVEL
		data.redVipAnnualCount = 1
		data.musicPackage = Object.assign({}, base, data.musicPackage, {
			vipCode: 230,
			vipLevel: VIP_LEVEL,
			rights: true,
			expireTime,
		})
		data.associator = Object.assign({}, base, data.associator, {
			vipCode: 100,
			vipLevel: VIP_LEVEL,
			rights: true,
			expireTime,
		})
		if (level === 'svip') {
			data.redplus = Object.assign({}, base, data.redplus, {
				vipCode: 300,
				vipLevel: SVIP_BADGE_LEVEL,
				rights: true,
				expireTime,
			})
			data.albumVip = Object.assign({}, base, data.albumVip, {
				vipCode: 400,
				vipLevel: 0,
				rights: true,
				expireTime,
			})
		}
		debug('vip-info', data.userId, level, 'redplus', !!(data.redplus && data.redplus.rights))
		return true
	}
	catch (error) {
		return false
	}
}

// 账号响应：profile.vipType 是客户端绘制会员标识、解锁音质菜单的开关。
// 头像旁的会员标则直接读 profile.vipRights：redplus.rights + redVipLevel。
// 只改 vipType 会出现「能听无损但没有标」的状态。
const patchProfile = (profile, level) => {
	if (!profile || typeof profile !== 'object') return false
	try {
		// 3.1.43 桌面端靠 vipType 决定音质菜单上限：100=黑胶 SVIP（母带可选），
		// 11=黑胶 VIP（最高无损，母带选项会被客户端回落到当前设置）。
		// 2026-12-04 实测：写 100 时客户端确实发出 level=jymaster，写 11 后只到 hires/lossless。
		profile.vipType = level === 'svip' ? 100 : 11
		const expireTime = Date.now() + YEAR
		const rights = (vipCode, vipLevel) => ({
			vipCode,
			vipLevel,
			rights: true,
			iconUrl: null,
			expireTime,
		})
		const old = profile.vipRights && typeof profile.vipRights === 'object' ? profile.vipRights : {}
		profile.vipRights = Object.assign({}, old, {
			associator: rights(100, VIP_LEVEL),
			musicPackage: rights(level === 'svip' ? 230 : 220, VIP_LEVEL),
			redplus: level === 'svip' ? rights(300, SVIP_BADGE_LEVEL) : null,
			albumVip: level === 'svip' ? rights(400, 0) : null,
			redVipAnnualCount: 1,
			redVipLevel: level === 'svip' ? SVIP_BADGE_LEVEL : VIP_LEVEL,
			relationType: 0,
			memberLogo: null,
		})
		return true
	}
	catch (error) {
		return false
	}
}

const patchAccount = (account, level, allowed) => {
	const profile = account && account.profile
	if (!profile) return false
	if (allowed.length && !allowed.includes(Number(profile.userId))) return false
	if (!patchProfile(profile, level)) return false
	ownerUid = Number(profile.userId) || ownerUid
	if (account.account && typeof account.account === 'object' && 'vipType' in account.account)
		account.account.vipType = profile.vipType
	return true
}

const patchUserDetail = (detail, level, allowed) => {
	const profile = detail && detail.profile
	if (!profile) return false
	const uid = Number(profile.userId)
	if (!uid) return false
	if (allowed.length && !allowed.includes(uid)) return false
	// 客户端启动顺序不固定：用户详情可能早于 vip/info / account 到达。
	// 未配置白名单且还不知道本人 uid 时，先按本地会员放行当前详情；一旦
	// vip/info 或 account 确认了 uid，就只改这个账号，避免改到别人。
	if (!allowed.length && ownerUid && uid !== ownerUid) return false
	// 客户端不只用 vipType 解锁音质菜单，还会用 profile.vipRights 判断
	// 实际可播放到的档位。只补 vipType 时菜单能勾选 Master，但取链会
	// 静默降回 lossless；这里复用账号接口的完整权益补丁。
	if (!patchProfile(profile, level)) return false
	debug('user-detail hit', uid, level, 'owner', ownerUid, 'allowed', allowed.join(','))
	return true
}

// 单个响应可能是独立接口，也可能是 /batch 里的一项。
const patchVipIcon = icon => {
	if (!icon || typeof icon !== 'object') return false
	if (!icon.data || typeof icon.data !== 'object') return false
	icon.data.picUrl = ''
	icon.data.vipTagText = ''
	icon.data.vipTagType = ''
	icon.data.vipType = 'vip'
	return true
}

// vipauth 返回的是按资源类型逐项的授权结果；canUse=false 会让客户端把音质、
// 下载等入口置灰。本地会员模式下直接把它翻成可用，并补一个未来过期时间。
const patchVipAuth = auth => {
	const data = auth && auth.data
	if (!Array.isArray(data)) return false
	const now = Date.now()
	const expireTime = now + YEAR
	let patched = false
	for (const item of data) {
		if (!item || typeof item !== 'object') continue
		item.canUse = true
		item.canNotUseReasonCode = 0
		item.trialType = 0
		item.trialStatus = 0
		item.leftTime = 0
		if (!Number(item.expireTime) || Number(item.expireTime) < now) item.expireTime = expireTime
		patched = true
	}
	return patched
}

// NPU 模型下发接口：把超分模型标成不支持。
// 客户端要求 code===200 且 data 为真才用新数据，否则回退 localStorage 里的
// 上一次 npuLatestDeliveryInfo，所以只能清空 data.modelList，不能把 data 置空。
const patchNpuDelivery = delivery => {
	if (!delivery || typeof delivery !== 'object') return false
	const data = delivery.data
	if (!data || typeof data !== 'object') return false
	if (!Array.isArray(data.modelList)) return false
	let patched = false
	for (const item of data.modelList) {
		if (!item || typeof item !== 'object') continue
		if (item.modelId !== 'super_res_model') continue
		item.modelOffline = true
		patched = true
	}
	if (!patched) return false
	data.modelList = data.modelList.filter(item => !item || typeof item !== 'object' || item.modelId !== 'super_res_model')
	return true
}

// abtest 实验列表：把 NPU 分组改到黑名单组，客户端就不会初始化 NPU。
const patchAbtest = body => {
	if (!body || typeof body !== 'object') return false
	const list = Array.isArray(body.data) ? body.data : null
	if (!list) return false
	let patched = false
	for (const item of list) {
		if (!item || typeof item !== 'object') continue
		if (item.expName !== NPU_ABTEST_EXP) continue
		if (item.expGroupName === NPU_ABTEST_GROUP) continue
		item.expGroupName = NPU_ABTEST_GROUP
		patched = true
	}
	return patched
}

const applyLocalVip = (body, path, options) => {
	const settings = options || {}
	const level = settings.mode !== undefined ? settings.mode : mode()
	if (!body) return false
	// NPU 超分与会员伪装无关，只受 LX_DISABLE_NPU 控制：即使没开本地会员，也要
	// 让客户端发真实的 level=jymaster，否则后台永远看不到母带请求。
	let patched = false
	if (!BATCH_PATHS.has(path) && appConfig.vip.disableNpu) {
		if (NPU_DELIVERY_PATHS.includes(path) && patchNpuDelivery(body)) patched = true
		if (ABTEST_PATHS.includes(path) && patchAbtest(body)) patched = true
	}
	if (!level) return patched
	const allowed = Array.isArray(settings.uids) ? settings.uids : uids()
	const batched = BATCH_PATHS.has(path)
	for (const target of VIP_INFO_PATHS) {
		const entry = batched ? body[target] : (path === target ? body : null)
		if (entry && patchEntitlement(entry, level, allowed)) patched = true
	}
	for (const target of VIP_ACCOUNT_PATHS) {
		const entry = batched ? body[target] : (path === target ? body : null)
		if (entry && patchAccount(entry, level, allowed)) patched = true
	}
	for (const target of VIP_ICON_PATHS) {
		const entry = batched ? body[target] : (path === target ? body : null)
		if (entry && patchVipIcon(entry)) patched = true
	}
	for (const target of VIP_AUTH_PATHS) {
		const entry = batched ? body[target] : (path === target ? body : null)
		if (entry && patchVipAuth(entry)) patched = true
	}
	if (!batched && USER_DETAIL_PATHS.some(pattern => pattern.test(path))) {
		if (patchUserDetail(body, level, allowed)) patched = true
	}
	return patched
}

// 极端网络 / 客户端重启场景：VIP 权益接口上游超时且内存 fallback 缓存为空时，
// 直接按本地会员配置合成一个最小合法响应。服务端否则会直接断开连接，客户端
// 判定为「未登录 / 无会员」，表现为歌曲变灰、切换音质弹窗。
// 只合成结构、不携带任何真实个人信息；uid 取配置里的白名单，避免误伪装他人。
const synthesizeVipResponse = (path, options) => {
	const settings = options || {}
	const level = settings.mode || mode()
	if (!level) return null
	const allowed = Array.isArray(settings.uids) ? settings.uids : uids()
	const uid = Number(settings.ownerUid) || (allowed.length ? Number(allowed[0]) : 0)
	const now = Date.now()
	const expireTime = now + YEAR
	const svip = level === 'svip'
	const rights = (vipCode, vipLevel) => ({
		vipCode, vipLevel, rights: true, iconUrl: null, expireTime,
	})
	// 会员权益：associator / musicPackage / redplus 决定能否播高音质。
	if (VIP_INFO_PATHS.includes(path)) {
		return {
			code: 200,
			data: {
				userId: uid,
				now,
				redVipLevel: svip ? SVIP_BADGE_LEVEL : VIP_LEVEL,
				redVipAnnualCount: 1,
				associator: rights(100, VIP_LEVEL),
				musicPackage: rights(svip ? 230 : 220, VIP_LEVEL),
				redplus: svip ? rights(300, SVIP_BADGE_LEVEL) : null,
				albumVip: svip ? rights(400, 0) : null,
			},
		}
	}
	// 账号响应：profile.vipType 解锁音质菜单。
	if (VIP_ACCOUNT_PATHS.includes(path)) {
		const profile = {userId: uid, vipType: svip ? 100 : 11}
		patchProfile(profile, level)
		return {code: 200, profile}
	}
	// vipauth：canUse=false 会让音质/下载入口变灰，必须逐 resourceType 合成。
	if (VIP_AUTH_PATHS.includes(path)) {
		const param = settings.param || {}
		const raw = param.resourceTypeList || param.resourceType || (settings.resourceTypes || '')
		const codes = String(Array.isArray(raw) ? raw.join(',') : raw)
			.split(',').map(x => parseInt(x, 10)).filter(x => Number.isFinite(x) && x > 0)
		const types = codes.length ? codes : [33]
		return {
			code: 200,
			data: types.map(resourceType => ({
				resourceType,
				canUse: true,
				canNotUseReasonCode: 0,
				trialType: 0,
				trialStatus: 0,
				leftTime: 0,
				expireTime,
			})),
		}
	}
	// 顶栏会员标：清空续费营销内容，客户端回退真正的会员等级标。
	if (VIP_ICON_PATHS.includes(path)) {
		return {code: 200, data: {picUrl: '', vipTagText: '', vipTagType: '', vipType: 'vip'}}
	}
	// 用户详情：只合成最小 profile，个人信息留空由客户端按 uid 自行填充。
	if (USER_DETAIL_PATHS.some(pattern => pattern.test(path))) {
		const profile = {userId: uid}
		patchProfile(profile, level)
		return {code: 200, profile}
	}
	return null
}

const levelOf = value => (LEVELS.includes(value) ? value : null)

// 改写歌曲 / privilege 对象。既覆盖旧版客户端的数值字段（pl / dl / st / subp），
// 也覆盖新版客户端的等级字段（plLevel / dlLevel / ...）。
const patchItem = (value, localVip) => {
	if (!value || typeof value !== 'object') return value
	const enabled = Boolean(localVip)
	// SVIP 伪装到超清母带；普通 CVIP 只放到无损。
	const targetLevel = enabled ? (localVip === 'svip' ? 'jymaster' : 'lossless') : null
	const targetBitrate = targetLevel ? LEVEL_BITRATE[targetLevel] : 0
	// 菜单按 maxbr 过滤档位：只给到母带的 4999000，5999000 的沉浸环绕声会被
	// 客户端直接滤掉。SVIP 下把数值上限抬到 sky 档，但等级名仍留 jymaster，
	// 免得把默认档位改成别的。
	const maxBitrate = enabled && localVip === 'svip'
		? Math.max(targetBitrate, LEVEL_BITRATE.sky || 0)
		: targetBitrate
	const isPrivilege = 'maxbr' in value || 'playMaxbr' in value || 'downloadMaxbr' in value
		|| 'maxBrLevel' in value || 'playMaxBrLevel' in value || 'downloadMaxBrLevel' in value
		|| 'plLevel' in value || 'dlLevel' in value
	if ('cp' in value) value.cp = 1
	if ('fee' in value) value.fee = 0
	if ('payed' in value && Number(value.payed) === 0) value.payed = 1

	const songMax = Number(value.maxbr) || 0
	if ('playMaxbr' in value) {
		const current = Number(value.playMaxbr) || 0
		if (!current) value.playMaxbr = targetBitrate || songMax || 320000
		else if (enabled && targetBitrate && current < targetBitrate) value.playMaxbr = targetBitrate
	}
	if ('downloadMaxbr' in value) {
		const current = Number(value.downloadMaxbr) || 0
		if (!current) value.downloadMaxbr = targetBitrate || songMax || 320000
		else if (enabled && targetBitrate && current < targetBitrate) value.downloadMaxbr = targetBitrate
	}

	if ('st' in value && 'pl' in value && 'dl' in value && 'subp' in value) {
		value.st = 0
		value.subp = 1
		const playMax = Number(value.playMaxbr) || songMax || 0
		const downloadMax = Number(value.downloadMaxbr) || songMax || 0
		if (enabled) {
			if (playMax && Number(value.pl) < playMax) value.pl = playMax
			if (downloadMax && Number(value.dl) < downloadMax) value.dl = downloadMax
		}
		else {
			if (!Number(value.pl)) value.pl = 320000
			if (!Number(value.dl)) value.dl = 320000
		}
	}
	if ('sp' in value && 'st' in value && 'subp' in value) value.sp = 7

	if (enabled) {
		// 只放开保留的音质位；sky/vivid 必须从上游已有 flag 里清掉，
		// 否则客户端菜单仍会显示沉浸环绕音和全景声。
		const qualityBits = appConfig.vip.hideHires
			? QUALITY_FLAG_BITS & ~HIRES_FLAG_BIT
			: QUALITY_FLAG_BITS
		const hiddenBits = appConfig.vip.hideHires ? HIRES_FLAG_BIT : 0
		if ('flag' in value && ('pl' in value || 'dl' in value || 'plLevel' in value || 'dlLevel' in value))
			value.flag = (Number(value.flag) | qualityBits) & ~TRY_FLAG_BIT & ~REMOVED_QUALITY_BITS & ~hiddenBits
		if ('freeTrialInfo' in value) value.freeTrialInfo = null
		if (value.freeTrialPrivilege && typeof value.freeTrialPrivilege === 'object') {
			value.freeTrialPrivilege = Object.assign({}, value.freeTrialPrivilege, {
				resConsumable: false,
				userConsumable: false,
				listenType: null,
				cannotListenReason: null,
				playReason: null,
				freeLimitTagType: null,
			})
		}
	}

	if (enabled && targetLevel && isPrivilege) {
		// 数值、等级、下载/播放上限全部对齐。客户端选择音质时用 maxbr 生成菜单，
		// 用 maxBrLevel / plLevel 判断账号权限；两者不一致就会出现“有等级但只有 SQ”。
		value.maxbr = maxBitrate
		if ('playMaxbr' in value) value.playMaxbr = maxBitrate
		if ('downloadMaxbr' in value) value.downloadMaxbr = maxBitrate
		// 旧版播放器还读 pl/dl 数值字段；只写 level 字段会在这里被 999000 卡住。
		if ('pl' in value) value.pl = maxBitrate
		if ('dl' in value) value.dl = maxBitrate
		value.maxBrLevel = targetLevel
		value.playMaxBrLevel = targetLevel
		value.downloadMaxBrLevel = targetLevel
		value.plLevel = targetLevel
		value.dlLevel = targetLevel
	}
	for (const key of ['plLevel', 'dlLevel', 'flLevel']) {
		if (value[key] === 'none') value[key] = 'exhigh'
	}
	return value
}

module.exports = {
	VIP_INFO_PATHS,
	VIP_ACCOUNT_PATHS,
	isFallbackPath,
	mode,
	uids,
	audioLevel,
	applyLocalVip,
	synthesizeResponse: synthesizeVipResponse,
	patchItem,
	patchNpuDelivery,
	patchAbtest,
	// 供单元测试直接指定伪装等级，不依赖进程环境变量。
	_internal: {patchEntitlement, patchAccount},
}
