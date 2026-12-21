'use strict'

// 被忽略的异常也要留痕。
//
// 全项目原本有 100 多处 `catch {}`：出错时既不回包也不记录，排查“为什么没生效”
// 时完全看不到。这里统一计数，并在 LX_LOG_DEBUG=1 时打印，默认零输出、零开销。
//
// 用法：catch (error) { swallow('hook/cache.js#3', error) }
// 统计：swallow.stats() 返回 { label: 次数 }，管理台/测试可直接读取。

const counts = new Map()

const swallow = (label, error) => {
	const key = String(label || 'unknown')
	counts.set(key, (counts.get(key) || 0) + 1)
	if (!debugEnabled()) return
	const detail = error && (error.message || error.code) ? (error.message || error.code) : (error == null ? '' : String(error))
	if (detail) console.warn('[swallow]', key, detail)
	else console.warn('[swallow]', key)
}

const debugEnabled = () => {
	try { return Boolean(require('../config').logs.debug) }
	catch (error) { return false }
}

swallow.stats = () => {
	const result = {}
	for (const [key, value] of counts) result[key] = value
	return result
}
swallow.reset = () => counts.clear()

module.exports = {swallow}