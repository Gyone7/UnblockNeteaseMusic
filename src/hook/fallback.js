'use strict'

// 上游失败时的兜底回包：
//   1. 同一登录态最近一次已改写的会员/账号响应（vip-cache）
//   2. batch 逐子项拼装（vip-batch-parts）
//   3. 歌单/privilege 的 last-good 原样回放（state-cache）
//   4. 有真实 uid 时按本地会员配置合成（vip-synthesized）
// 拿不到 uid 时宁可不合成，也绝不返回 userId=0 覆盖客户端登录态。

const crypto = require('../crypto')
const logs = require('../admin/logs')
const vip = require('../vip')
const cache = require('./cache')
const logging = require('./logging')

const serveFallback = ctx => {
	if (!ctx || !ctx.res || ctx.res.writableEnded) return false
	const entry = cache.recallVipFallback(ctx) || cache.recallStateCache(ctx)
	let plainBody = null
	let encrypted = false
	let fallbackKind = 'vip-cache'

	if (entry) {
		plainBody = entry.body
		encrypted = entry.encrypted
		fallbackKind = entry.kind || fallbackKind
	}
	else if (ctx.error) {
		// 进程刚重启 / 新登录态：缓存为空，且上游确实失败（超时/DNS 错误）。
		// 此时不能再直接断连，否则客户端判定「无会员」→ 歌曲变灰、切档弹窗。
		const synthesized = vip.synthesizeResponse(
			ctx.netease && (ctx.netease.rawPath || ctx.netease.path),
			{
				param: ctx.netease && ctx.netease.param,
				ownerUid: cache.ownerUidFor(ctx),
			}
		)
		if (synthesized) {
			try {
				plainBody = JSON.stringify(synthesized)
				// 合成的是明文库；若原请求是加密 eapi，回写给客户端时也要加密。
				encrypted = Boolean(ctx.netease && ctx.netease.encrypted)
				// 供后续同样的超时请求复用，避免每次都走合成分支。
				cache.rememberVipFallback(ctx, plainBody, encrypted)
				fallbackKind = 'vip-synthesized'
			}
			catch (error) {
				plainBody = null
			}
		}
	}
	if (!plainBody) return false

	let body
	try {
		body = encrypted ? crypto.eapi.encrypt(Buffer.from(plainBody)) : Buffer.from(plainBody)
	}
	catch (error) {
		return false
	}
	ctx.proxyRes = {
		statusCode: 200,
		readable: false,
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': 'no-store',
			'content-length': String(body.length),
			'x-unblock-fallback': fallbackKind,
		},
		body,
		on: () => {},
	}
	if (ctx.log) {
		const contentType = fallbackKind === 'vip-synthesized'
			? 'application/json（本地会员合成）'
			: fallbackKind === 'state-cache'
				? 'application/json（最近一次成功响应）'
				: 'application/json（本地会员缓存）'
		logs.update(ctx.log.rid, {
			status: 200,
			responseAt: Date.now(),
			responseContentType: contentType,
			responsePreview: plainBody.slice(0, logging.RESPONSE_PREVIEW_LIMIT),
			responseTruncated: plainBody.length > logging.RESPONSE_PREVIEW_LIMIT,
			responseBytes: body.length,
			fallback: fallbackKind,
			// 原始上游错误只作为诊断信息保留，不参与 outcome 判定；否则
			// 已经成功回包的兜底请求仍会被统计成“请求中断/换源失败”。
			upstreamError: ctx.error ? ((ctx.error && ctx.error.message) || String(ctx.error)) : null,
		})
	}
	ctx.fallbackServed = true
	ctx.error = null
	logging.finishRequestLog(ctx)
	return true
}

module.exports = {serveFallback}