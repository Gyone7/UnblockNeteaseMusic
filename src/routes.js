'use strict'

// 接口注册表：代理侧所有“需要认识”的路径只在这里登记一次。
//
// 之前同一批路径分散在三处：
//   - src/hook.js  hook.target.path（哪些请求要解析/改写）
//   - src/vip.js   isFallbackPath（哪些能走会员兜底/合成）
//   - src/hook.js  STATE_CACHE_PATHS（哪些能回放 last-good）
// 新增一个接口要同时改三处，漏一处就表现为“会员接口没生效”或“歌单超时直接灰”。
// 2026-12 的 /xeapi/ 漏识别、front/vip/info 漏改，根因都是这份清单不唯一。
//
// role 说明：
//   entitlement  会员权益（vip/info）
//   account      账号（nuser/account/get）
//   icon         顶栏会员营销图标
//   auth         vipauth 资源授权
//   npu          NPU 超分模型下发
//   abtest       NPU 实验分组
//   batch        批量接口，按子路径处理
//   user-detail  用户详情（路径带 uid，用正则匹配）
//   song         播放/下载取链
//   state        歌单/歌曲/privilege 等元数据
//   search       搜索
//   other        收藏、播放上报等
//
// cache 说明：vip = 会员兜底缓存；state = last-good 原样回放；none = 不缓存。

const USER_DETAIL_PATTERNS = [
	/^\/api\/w\/v1\/user\/detail(?:\/.*)?$/,
	/^\/api\/v1\/user\/detail(?:\/.*)?$/,
]

const definitions = [
	// 会员 / 账号 / 权益
	{ path: '/api/music-vip-membership/client/vip/info', role: 'entitlement', cache: 'vip' },
	{ path: '/api/music-vip-membership/front/vip/info', role: 'entitlement', cache: 'vip' },
	{ path: '/api/nuser/account/get', role: 'account', cache: 'vip' },
	{ path: '/api/w/nuser/account/get', role: 'account', cache: 'vip' },
	{ path: '/api/delivery/cashier/pc/vip/icon', role: 'icon', cache: 'vip' },
	{ path: '/api/vipauth/app/auth/query', role: 'auth', cache: 'vip' },
	{ path: '/api/dai/distribute/getModelInfoList', role: 'npu', cache: 'vip' },
	{ path: '/api/rtrs/abt/front/expinfo/list', role: 'abtest', cache: 'vip' },
	{ path: '/batch', role: 'batch', cache: 'vip' },
	{ path: '/api/batch', role: 'batch', cache: 'vip' },

	// 播放 / 下载取链
	{ path: '/api/song/enhance/player/url', role: 'song', cache: 'none' },
	{ path: '/api/song/enhance/player/url/v1', role: 'song', cache: 'none' },
	{ path: '/api/song/enhance/download/url', role: 'song', cache: 'none' },
	{ path: '/api/song/enhance/download/url/v1', role: 'song', cache: 'none' },

	// 元数据：失败时允许原样回放最近一次成功响应
	{ path: '/api/v3/playlist/detail', role: 'state', cache: 'state' },
	{ path: '/api/v6/playlist/detail', role: 'state', cache: 'state' },
	{ path: '/api/playlist/v4/detail', role: 'state', cache: 'state' },
	{ path: '/api/v3/song/detail', role: 'state', cache: 'state' },
	{ path: '/api/song/enhance/privilege', role: 'state', cache: 'state' },
	{ path: '/api/playlist/privilege', role: 'state', cache: 'state' },
	{ path: '/api/album/privilege', role: 'state', cache: 'state' },
	{ path: '/api/artist/privilege', role: 'state', cache: 'state' },
	{ path: '/api/v1/album', role: 'state', cache: 'state' },
	{ path: '/api/album/v3/detail', role: 'state', cache: 'state' },
	{ path: '/api/v1/artist', role: 'state', cache: 'state' },
	{ path: '/api/v1/artist/songs', role: 'state', cache: 'state' },
	{ path: '/api/artist/top/song', role: 'state', cache: 'state' },
	{ path: '/api/v1/radio/get', role: 'state', cache: 'state' },
	{ path: '/api/v3/discovery/recommend/songs', role: 'state', cache: 'state' },
	{ path: '/api/v1/discovery/recommend/songs', role: 'state', cache: 'state' },
	// 老专辑页接口：需要改写权限，但响应过大且不常失败，不纳入 last-good。
	{ path: '/api/album/play', role: 'state', cache: 'none' },

	// 搜索
	{ path: '/api/v1/search/get', role: 'search', cache: 'none' },
	{ path: '/api/v1/search/song/get', role: 'search', cache: 'none' },
	{ path: '/api/search/complex/get', role: 'search', cache: 'none' },
	{ path: '/api/cloudsearch/pc', role: 'search', cache: 'none' },

	// 其它需要改写的动作
	{ path: '/api/v1/playlist/manipulate/tracks', role: 'other', cache: 'none' },
	{ path: '/api/song/like', role: 'other', cache: 'none' },
	{ path: '/api/v1/play/record', role: 'other', cache: 'none' },
]

const byPath = new Map(definitions.map(item => [item.path, item]))
const API_PATHS = new Set(definitions.map(item => item.path))
const BATCH_PATHS = definitions.filter(item => item.role === 'batch').map(item => item.path)
const BATCH_SET = new Set(BATCH_PATHS)

const isUserDetail = path => USER_DETAIL_PATTERNS.some(pattern => pattern.test(String(path || '')))
const entryOf = path => byPath.get(String(path || '')) || null
const roleOf = path => {
	if (isUserDetail(path)) return 'user-detail'
	const entry = entryOf(path)
	return entry ? entry.role : null
}

// 需要代理解析/改写的全部路径（含动态的用户详情）。
const isTarget = path => Boolean(entryOf(path)) || isUserDetail(path)
// 会员兜底与合成覆盖的路径：账号、权益、图标、授权、NPU、batch、用户详情。
const isVipPath = path => {
	const role = roleOf(path)
	return role === 'entitlement' || role === 'account' || role === 'icon'
		|| role === 'auth' || role === 'npu' || role === 'abtest'
		|| role === 'batch' || role === 'user-detail'
}
const isBatch = path => BATCH_SET.has(String(path || ''))
const cacheKindOf = path => {
	const entry = entryOf(path)
	return entry ? entry.cache : 'none'
}
const pathsOfRole = role => definitions.filter(item => item.role === role).map(item => item.path)

// /xeapi/ 是 3.1.39+ 的新请求信封，URL 路径仍然对应 /api/ 接口名。
const xeapiPath = path => '/api' + String(path || '').replace(/^\/xeapi/, '').replace(/\?.+$/, '')

module.exports = {
	API_PATHS,
	BATCH_PATHS,
	USER_DETAIL_PATTERNS,
	entryOf,
	roleOf,
	isTarget,
	isVipPath,
	isBatch,
	isUserDetail,
	cacheKindOf,
	pathsOfRole,
	xeapiPath,
}