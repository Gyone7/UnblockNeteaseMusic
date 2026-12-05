// 桌面客户端 3.1.43 的 NPU（AI 超分）绕过修复。
//
// 客户端打开「NPU AI 超分」后，选「超清母带」时会故意发 level=lossless，
// 再在本地用模型超分，最后把响应 level 改回 jymaster。代理改写下面两个接口，
// 让客户端认为 NPU 不可用，从而发真实的 level=jymaster：
//   /api/dai/distribute/getModelInfoList -> 摘掉 super_res_model
//   /api/rtrs/abt/front/expinfo/list     -> PH-PC-NPU-Switch 分组改成 t1
//
// 关键约束：这两处修复与会员伪装无关，ENABLE_LOCAL_VIP 未开启时也必须生效。
const test = require('node:test')
const assert = require('node:assert/strict')
const vip = require('../src/vip')

const NPU_DELIVERY_PATH = '/api/dai/distribute/getModelInfoList'
const ABTEST_PATH = '/api/rtrs/abt/front/expinfo/list'
const NPU_EXP = 'PH-PC-NPU-Switch'

// 真实抓包（客户端 3.1.43，NPU 开关打开时的模型下发响应）。
// 用 String.raw 原样保留 JSON 里的 \" 转义，保证样本与线上逐字一致。
const RAW_DELIVERY = String.raw`{"code":200,"data":{"modelList":[{"modelId":"super_res_model","modelStrategyId":"2331273","modelUrl":"https://a1.music.126.net/obj/x/T","modelMd5":"6bbb05bdfa704c72d2ded3a23eb781a7","modelExt":"{\"supportNPU\":\"true\",\"modelSet\":[\"model_192k\",\"model_96k\"]}","modelOffline":false,"modelSize":1785872}],"configList":[]},"message":"","trp":{"rules":[]}}`

// 真实抓包：PH-PC-NPU-Switch 命中实验组 "c"，即客户端会启动 NPU。
const RAW_ABTEST = String.raw`{"code":200,"message":"成功","data":[{"expName":"PH-PC-Home-refreshButton","expGroupName":"t1","hitWl":"false","status":0},{"expName":"PH-PC-NPU-Switch","expGroupName":"c","hitWl":"false","status":0},{"expName":"PH-PC-Use-ACC","expGroupName":"t1","hitWl":"false","status":0}]}`

// 每次取一份全新样本，避免测试之间互相污染。
const sample = raw => JSON.parse(raw)

const withEnv = (name, value, fn) => {
	const saved = process.env[name]
	if (value === undefined) delete process.env[name]
	else process.env[name] = value
	try {
		return fn()
	}
	finally {
		if (saved === undefined) delete process.env[name]
		else process.env[name] = saved
	}
}

test('does not touch unrelated paths', () => {
	const body = {
		code: 200,
		data: {modelList: [{modelId: 'super_res_model', modelOffline: false}]},
	}
	assert.equal(vip.applyLocalVip(body, '/api/song/enhance/privilege'), false)
	assert.equal(body.data.modelList.length, 1)
	assert.equal(body.data.modelList[0].modelOffline, false)
})

test('LX_DISABLE_NPU=false turns the patches off', () => {
	const modulePaths = [require.resolve('../src/config'), require.resolve('../src/vip')]
	const clearCache = () => {
		for (const modulePath of modulePaths) delete require.cache[modulePath]
	}
	const saved = process.env.LX_DISABLE_NPU
	const body = sample(RAW_DELIVERY)
	try {
		process.env.LX_DISABLE_NPU = 'false'
		// config 的 getter 是惰性的，但这里仍按约定清缓存，确保拿到干净的模块单例。
		clearCache()
		const fresh = require('../src/vip')
		assert.equal(fresh.applyLocalVip(body, NPU_DELIVERY_PATH), false)
		// 关闭后 body 必须完全没被修改。
		assert.equal(body.data.modelList.length, 1)
		assert.equal(body.data.modelList[0].modelOffline, false)
	}
	finally {
		// 恢复环境变量并再清一次缓存，避免污染同进程的其它测试。
		if (saved === undefined) delete process.env.LX_DISABLE_NPU
		else process.env.LX_DISABLE_NPU = saved
		clearCache()
	}
})
