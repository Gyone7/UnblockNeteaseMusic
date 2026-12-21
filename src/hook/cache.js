'use strict'

// 弱网兜底缓存：会员/账号响应、batch 子响应、歌单等 last-good 元数据。
//
// 云盘把带宽占满时，网易的会员/账号接口可能迟迟不返回。客户端重启会把这
// 当成“未登录/无会员”。本地会员模式下保留每个登录态最近一次已经改写好的
// 响应，上游超时或报错时用它兜底；只按 cookie 哈希分桶，不落 cookie。
//
// 缓存落盘到 sources/.fallback/：代理自己重启（更新容器）后，第一批 /batch
// 仍能回放上次的账号/会员/歌单响应，不会因为“缓存是空的”直接断连。

const fallbackCache = require('../fallback-cache')
const vip = require('../vip')
const routes = require('../routes')

const VIP_FALLBACK_TTL = 7 * 24 * 60 * 60 * 1000
const VIP_FALLBACK_BODY_MAX = 256 * 1024
const vipFallbackCache = fallbackCache.createCache('vip', {
	ttlMs: VIP_FALLBACK_TTL,
	maxEntries: 64,
	maxEntryBytes: VIP_FALLBACK_BODY_MAX,
	maxTotalBytes: 8 * 1024 * 1024,
})
// 每个登录态最近一次确认过的本人 uid。合成账号/会员响应时它比白名单更可靠；
// 没有它时宁可不合成，也不能返回 userId=0 把客户端登录态覆盖掉。
const ownerUidCache = fallbackCache.createCache('owner', {
	ttlMs: 30 * 24 * 60 * 60 * 1000,
	maxEntries: 16,
	maxEntryBytes: 64,
	maxTotalBytes: 4 * 1024,
})

const isBatchPath = path => routes.isBatch(path)
const ownerKey = ctx => {
	const identity = fallbackCache.loginHash(ctx)
	return identity ? 'uid|' + identity : null
}
const ownerUidFor = ctx => {
	const entry = ownerUidCache.recall(ownerKey(ctx))
	return Number(entry && entry.body) || 0
}
const rememberOwnerUidFor = (ctx, uidValue) => {
	const uid = Number(uidValue) || 0
	const key = ownerKey(ctx)
	if (uid > 0 && key) ownerUidCache.remember(key, String(uid))
}
// 只从“确认本人身份”的响应里取 uid；不能直接用 vip 模块的全局 ownerUid，
// 否则同一代理上切换账号时会把 A 的 uid 写到 B 的登录态下。
const confirmedOwnerUid = (body, path) => {
	if (!body || typeof body !== 'object') return 0
	if (isBatchPath(path)) {
		for (const subPath of Object.keys(body)) {
			const uid = confirmedOwnerUid(body[subPath], subPath)
			if (uid) return uid
		}
		return 0
	}
	if (vip.VIP_ACCOUNT_PATHS.includes(path))
		return Number(body.profile && body.profile.userId) || Number(body.account && body.account.userId) || 0
	if (vip.VIP_INFO_PATHS.includes(path))
		return Number(body.data && body.data.userId) || 0
	if (routes.isUserDetail(path))
		return Number(body.profile && body.profile.userId) || 0
	return 0
}

const vipFallbackKey = ctx => {
	// 用户详情把 uid 放在路径里，打开请求时会被 strip 成 /api/v1/user/detail。
	// 缓存键必须带原始路径，否则自己的详情缓存会被回放给别人的详情请求。
	const path = (ctx.netease && (ctx.netease.rawPath || ctx.netease.path)) || ''
	const identity = fallbackCache.loginHash(ctx)
	if (!path || !identity || !vip.mode() || !vip.isFallbackPath(path)) return null
	// vipauth 同一路径会按 resourceType 返回不同授权，必须按资源类型分桶；
	// 但请求体里的时间戳/nonce 每次启动都会变，不能把整个 body 当 key，否则
	// 重启后永远命中不到上一次成功的缓存。
	const resource = path === '/api/vipauth/app/auth/query'
		? String((ctx.netease && ctx.netease.param && (ctx.netease.param.resourceTypeList || ctx.netease.param.resourceType)) || '')
		: ''
	// batch 一次请求里可能包含完全不同的接口组合，不能只按登录态复用；
	// 但也不能按原始 body 哈希（nonce 每次都变），按子路径+稳定参数归一化。
	const batch = isBatchPath(path) ? fallbackCache.paramHash(ctx.netease.param) : ''
	return path + '|' + identity + '|' + resource + '|' + batch
}
// /batch 的每个子响应单独存一份：下次客户端启动时 batch 组合可能变化，
// 只有整包缓存会全部落空；逐项缓存能把仍然可用的账号/会员/歌单拼回去。
const vipPartKey = (ctx, subPath, subParam) => {
	const identity = fallbackCache.loginHash(ctx)
	if (!identity || !subPath) return null
	return 'part|' + subPath + '|' + identity + '|' + fallbackCache.paramHash(subParam)
}
const rememberVipFallback = (ctx, body, encrypted) => {
	const key = vipFallbackKey(ctx)
	if (!key || !body) return
	// 整包可能因为包含歌单详情而超过 256KB，存不下也没关系，下面会逐项存。
	vipFallbackCache.remember(key, body, {encrypted: Boolean(encrypted), path: ctx.netease.path})
	if (!isBatchPath(ctx.netease.path)) return
	try {
		const json = JSON.parse(body)
		const param = (ctx.netease && ctx.netease.param) || {}
		for (const subPath of Object.keys(json)) {
			const part = json[subPath]
			if (!part || typeof part !== 'object') continue
			const text = JSON.stringify(part)
			const partKey = vipPartKey(ctx, subPath, param[subPath])
			if (!partKey) continue
			if (text.length <= VIP_FALLBACK_BODY_MAX) {
				vipFallbackCache.remember(partKey, text, {encrypted: false, path: subPath})
			}
			else {
				// 大块（歌单详情）走状态缓存，允许单条 2MB。
				stateCache.remember(stateKey(ctx, subPath, param[subPath]), text, {path: subPath})
			}
		}
	}
	catch (error) { /* batch 回包不是对象时忽略，整包缓存仍然有效 */ }
}
const recallVipFallback = ctx => {
	const key = vipFallbackKey(ctx)
	if (!key) return null
	const entry = vipFallbackCache.recall(key)
	if (entry) return {body: entry.body, encrypted: Boolean(entry.meta && entry.meta.encrypted), kind: 'vip-cache'}
	if (!isBatchPath(ctx.netease.path)) return null
	const param = (ctx.netease && ctx.netease.param) || {}
	const merged = {}
	let hit = false
	for (const subPath of Object.keys(param)) {
		const part = vipFallbackCache.recall(vipPartKey(ctx, subPath, param[subPath]))
		if (part) {
			try {
				merged[subPath] = JSON.parse(part.body)
				hit = true
				continue
			}
			catch (error) { /* 单条损坏时继续尝试 state / 合成 */ }
		}
		const cachedState = stateCache.recall(stateKey(ctx, subPath, param[subPath]))
		if (cachedState) {
			try {
				merged[subPath] = JSON.parse(cachedState.body)
				hit = true
				continue
			}
			catch (error) { /* 同上 */ }
		}
		const synthesized = vip.synthesizeResponse(subPath, {
			mode: vip.mode(),
			uids: vip.uids(),
			ownerUid: ownerUidFor(ctx),
			param: param[subPath],
		})
		if (synthesized) {
			merged[subPath] = synthesized
			hit = true
		}
	}
	if (!hit) return null
	return {body: JSON.stringify(merged), encrypted: Boolean(ctx.netease.encrypted), kind: 'vip-batch-parts'}
}

// 歌单/歌曲/privilege 等元数据没有“会员合成”可用，上游超时或 JSON 被截断时
// 客户端会把整张歌单画灰。这里按登录态+稳定参数保存最近一次成功响应（已改写），
// 失败时原样回放。哪些路径可回放由 routes.cacheKindOf() 决定。
const stateCache = fallbackCache.createCache('state', {
	ttlMs: VIP_FALLBACK_TTL,
	maxEntries: 12,
	maxEntryBytes: 2 * 1024 * 1024,
	maxTotalBytes: 16 * 1024 * 1024,
})
const stateKey = (ctx, path, param) => {
	const identity = fallbackCache.loginHash(ctx)
	if (!identity || !path) return null
	return 'state|' + path + '|' + identity + '|' + fallbackCache.paramHash(param)
}
const rememberStateCache = (ctx, body) => {
	const path = ctx.netease && ctx.netease.path
	if (!path || routes.cacheKindOf(path) !== 'state' || !body) return
	stateCache.remember(stateKey(ctx, ctx.netease.rawPath || path, ctx.netease.param), body, {
		path,
		encrypted: Boolean(ctx.netease.encrypted),
	})
}
const recallStateCache = ctx => {
	const path = ctx.netease && ctx.netease.path
	if (!path || routes.cacheKindOf(path) !== 'state') return null
	const entry = stateCache.recall(stateKey(ctx, ctx.netease.rawPath || path, ctx.netease.param))
	if (!entry) return null
	return {
		body: entry.body,
		// 用缓存时记录的回包编码，而不是当前请求的猜测：有些接口上游回明文，
		// 有些回 EAPI 密文，回放错编码客户端同样解不开。
		encrypted: Boolean(entry.meta && entry.meta.encrypted),
		kind: 'state-cache',
	}
}

module.exports = {
	rememberVipFallback,
	recallVipFallback,
	rememberStateCache,
	recallStateCache,
	ownerUidFor,
	rememberOwnerUidFor,
	confirmedOwnerUid,
	caches: {vip: vipFallbackCache, owner: ownerUidCache, state: stateCache},
}