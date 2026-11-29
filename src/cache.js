// 清理过期条目的定时器。unref 让它在测试 / 短生命周期进程里不阻止退出。
const collector = (job, cycle) => {
	const timer = setTimeout(() => {
		let keep = false
		Object.keys(job.cache || {})
		.forEach(key => {
			if (!job.cache[key]) return
			job.cache[key].expiration < Date.now()
				? job.cache[key] = null
				: keep = true
		})
		keep ? collector(job, cycle) : job.collector = null
	}, cycle)
	if (typeof timer.unref === 'function') timer.unref()
	return timer
}

// 失败结果只短暂缓存：极端网络下 find()/元数据查询失败若被钉住 30 分钟，
// 网络恢复后同一首歌仍会持续失败（用户看到的「歌曲变灰」）。成功结果维持
// 原 TTL，失败只保留几秒用于合并同一瞬间的并发重试。
const failureTtl = Number(process.env.LX_CACHE_FAILURE_TTL_MS)
const FAILURE_TTL_MS = Number.isFinite(failureTtl) && failureTtl > 0 && failureTtl <= 2147483647
	? failureTtl
	: 5000

module.exports = (job, parameter, live = 30 * 60 * 1000) => {
	const cache = job.cache ? job.cache : job.cache = Object.create(null)
	if (!job.collector) job.collector = collector(job, Math.max(1000, live / 2))
	// 显式区分字符串、数字与对象 id/key；null 原型避免 __proto__ 等参数
	// 读写 Object.prototype，导致不同请求共用缓存或污染 job 对象。
	let key
	if (parameter == null) key = 'null:'
	else if (typeof(parameter) === 'object') {
		const identity = parameter.id == null ? parameter.key : parameter.id
		let serialized
		try { serialized = identity == null ? JSON.stringify(parameter) : String(identity) }
		catch (error) { serialized = String(parameter) }
		key = 'object:' + typeof(identity) + ':' + serialized
	}
	else key = typeof(parameter) + ':' + String(parameter)
	if (!Object.prototype.hasOwnProperty.call(cache, key) || !cache[key] || cache[key].expiration < Date.now()) {
		// 关键：execution 必须是「同一个」promise 返回给所有调用方。旧实现在
		// .catch() 里把 execution 换成一个新的 rejected promise，导致首次调用
		// 拿到的是 .catch handler 的返回值（resolve(undefined)）——调用方以为
		// 成功却拿到空结果，极端网络下首请求失败就直接表现为歌曲变灰。
		// 这里改为始终保持同一个 execution，成功/失败都按 TTL 调整过期时间。
		let execution
		try {
			execution = Promise.resolve(job(parameter))
		}
		catch (error) {
			execution = Promise.reject(error)
		}
		const entry = cache[key] = {expiration: Date.now() + live, execution}
		// 只更新当前条目；旧请求结束时不能覆盖已过期后重新发起的执行。
		execution.then(
			() => { if (cache[key] === entry) entry.expiration = Date.now() + live },
			() => { if (cache[key] === entry) entry.expiration = Date.now() + FAILURE_TTL_MS },
		)
	}
	return cache[key].execution
}
