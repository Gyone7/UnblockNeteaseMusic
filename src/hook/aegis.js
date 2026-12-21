'use strict'

// 3.1.39+ 的桌面客户端启动时会向 /api/gorilla/anti/crawler/security/key/get
// 换一把 Aegis 公钥，拿到后把后续接口整体切到 /xeapi/ 信封（B/S/R）。
//
// 代理目前解不开 xeapi 的请求体：netease.param 永远是 null，取链时 ids /
// level / encodeType 全部丢失，只能按默认档（320k）取，客户端上表现为
// “切无损、Hi-Res 点不动”，清缓存重启才会退回 eapi。
//
// 客户端是否启用加密并不取决于这次公钥交换的结果：实测回 200 空 data、
// 404、502 三种情况，客户端都会继续切 /xeapi/（它自带可用的密钥材料）。
// 因此本模块只保留为诊断/对照开关，默认 pass 不干预；真正让客户端回到 eapi
// 的是本地配置项 network#aegisEncryptEnabled（见 scripts/disable-aegis-encrypt.js）。

const config = require('../config')
const crypto = require('../crypto')

const KEY_EXCHANGE_PATHS = new Set([
	'/api/gorilla/anti/crawler/security/key/get',
])

const normalize = path => String(path || '').replace(/\/\d*$/, '')

const isKeyExchange = path => KEY_EXCHANGE_PATHS.has(normalize(path))

// 默认压制；只有显式配置 pass 才放行。
const mode = () => String(config.aegis.keyMode || 'fail').toLowerCase()

const blocking = () => mode() !== 'pass'

const suppressedPayload = () => JSON.stringify({code: 200, message: 'success', data: {}})

// 回包格式跟着请求信封走：eapi / xeapi 的业务回包都是 AES-128-ECB(eapiKey)，
// 只有 /api/linux/forward 是明文。xeapi 的回包同样用 eapiKey 解密，
// 所以两种信封可以共用这一份密文。
//
// 实测只回 200 + 空 data 时，客户端仍会切到 xeapi（SDK 把 200 当成“密钥可用”），
// 因此默认按失败回包处理：客户端拿不到密钥就只能继续走 eapi。
const attach = (ctx, netease) => {
	if (mode() === 'reject') {
		// 让 SDK 初始化直接失败：非 2xx + 非 JSON 体，避免“请求成功但没密钥”被当成可用。
		const body = Buffer.from('<html><body>502 Bad Gateway</body></html>')
		ctx.localResponse = {
			statusCode: 502,
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'content-length': String(body.length),
				'cache-control': 'no-store',
				'x-unblock-aegis': 'key-rejected',
			},
			body,
			plain: body.toString(),
		}
		return true
	}
	if (mode() === 'fail') {
		const body = Buffer.from(JSON.stringify({code: 404, message: 'not found'}))
		ctx.localResponse = {
			statusCode: 404,
			headers: {
				'content-type': 'application/json; charset=utf-8',
				'content-length': String(body.length),
				'cache-control': 'no-store',
				'x-unblock-aegis': 'key-blocked',
			},
			body,
			plain: body.toString(),
		}
		return true
	}
	const plain = suppressedPayload()
	const body = netease && netease.forward
		? Buffer.from(plain)
		: crypto.eapi.encrypt(Buffer.from(plain))
	ctx.localResponse = {
		statusCode: 200,
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'content-length': String(body.length),
			'cache-control': 'no-store',
			'x-unblock-aegis': 'key-suppressed',
		},
		body,
		plain,
	}
	return true
}

// 命中公钥交换并且策略是压制时，就地生成本地回包，不再请求上游。
const handle = (ctx, netease) => {
	if (!netease || !isKeyExchange(netease.path)) return false
	if (!blocking()) return false
	return attach(ctx, netease)
}

module.exports = {
	KEY_EXCHANGE_PATHS,
	isKeyExchange,
	blocking,
	suppressedPayload,
	handle,
}