// 本地会员伪装。
//
// 桌面客户端是否允许选择无损 / Hi-Res 由账号的 VIP 标记决定，单曲能否按某个
// 音质播放则由这首歌的 privilege 决定。只替换播放直链不会碰这两处判断，所以
// 用户一选择高音质，客户端在发请求之前就弹出「开通会员」。
//
// ENABLE_LOCAL_VIP 让代理把这两处都按付费会员来回答：
//   true / cvip -> 黑胶 VIP（vipType 11）
//   svip        -> SVIP（vipType 100）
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

const BATCH_PATHS = new Set(['/batch', '/api/batch'])
const isFallbackPath = path => BATCH_PATHS.has(path)
	|| VIP_INFO_PATHS.includes(path)
	|| VIP_ACCOUNT_PATHS.includes(path)
	|| VIP_ICON_PATHS.includes(path)
	|| VIP_AUTH_PATHS.includes(path)
	|| USER_DETAIL_PATHS.some(pattern => pattern.test(path))
const YEAR = 366 * 24 * 60 * 60 * 1000
const VIP_LEVEL = 7
// 客户端音质菜单直接读 privilege.flag 的能力位：
// hires(12) / dolby(14) / jymaster(16) / jyeffect(17)。
// 客户端不再下发沉浸环绕音 sky(18) 和全景声 vivid(21)，避免菜单里继续
// 出现这两个选项；旧客户端如果仍缓存了这两个值，播放链路会按 atmos 兜底。
const TRY_FLAG_BIT = 1 << 10
const QUALITY_FLAG_BITS = (1 << 12) | (1 << 14) | (1 << 16) | (1 << 17)
const REMOVED_QUALITY_BITS = (1 << 18) | (1 << 21)
// 头像旁的 SVIP 标：redplus.rights 为 true 且 redVipLevel >= 8 时客户端画 SVIP 标，
// 小于 8 会画成普通黑胶等级标。
const SVIP_BADGE_LEVEL = 8
// 客户端启动后还会拉一次自己的用户详情，这一份会覆盖账号响应里的会员资料。
// 只改 userId 与当前登录账号一致的详情，避免把别人的会员标也改出来。
const USER_DETAIL_PATHS = [/^\/api\/w\/v1\/user\/detail(?:\/.*)?$/, /^\/api\/v1\/user\/detail(?:\/.*)?$/]
let ownerUid = 0

const LEVELS = [
	'standard', 'higher', 'exhigh', 'lossless', 'hires',
	'jyeffect', 'dolby', 'atmos', 'jymaster',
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
	// 配了 LOCAL_VIP_UID 时，vip/info 就能确认本人 uid，后续用户详情据此放行。
	if (allowed.length) ownerUid = Number(data.userId) || ownerUid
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
	// 还不知道当前登录 uid 时不碰用户详情，防止把别人的会员标也改出来。
	const known = (ownerUid && uid === ownerUid) || allowed.includes(uid)
	if (!known) return false
	debug('user-detail hit', uid, level, 'owner', ownerUid, 'allowed', allowed.join(','))
	return patchProfile(profile, level)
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

const applyLocalVip = (body, path, options) => {
	const settings = options || {}
	const level = settings.mode !== undefined ? settings.mode : mode()
	if (!level || !body) return false
	const allowed = Array.isArray(settings.uids) ? settings.uids : uids()
	const batched = BATCH_PATHS.has(path)
	let patched = false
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
		if ('flag' in value && ('pl' in value || 'dl' in value || 'plLevel' in value || 'dlLevel' in value))
			value.flag = (Number(value.flag) | QUALITY_FLAG_BITS) & ~TRY_FLAG_BIT & ~REMOVED_QUALITY_BITS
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
		value.maxbr = targetBitrate
		if ('playMaxbr' in value) value.playMaxbr = targetBitrate
		if ('downloadMaxbr' in value) value.downloadMaxbr = targetBitrate
		// 旧版播放器还读 pl/dl 数值字段；只写 level 字段会在这里被 999000 卡住。
		if ('pl' in value) value.pl = targetBitrate
		if ('dl' in value) value.dl = targetBitrate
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
	// 供单元测试直接指定伪装等级，不依赖进程环境变量。
	_internal: {patchEntitlement, patchAccount},
}
