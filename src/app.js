#!/usr/bin/env node
const { swallow } = require('./util/swallow')

const package = require('../package.json')
const config = require('./cli.js')
const appConfig = require('./config')
config.program({name: package.name.replace(/@.+\//, ''), version: package.version})
.option(['-v', '--version'], {action: 'version'})
.option(['-p', '--port'], {metavar: 'port', help: 'specify server port'})
.option(['-a', '--address'], {metavar: 'address', help: 'specify server host'})
.option(['-u', '--proxy-url'], {metavar: 'url', help: 'request through upstream proxy'})
.option(['-f', '--force-host'], {metavar: 'host', help: 'force the netease server ip'})
.option(['-o', '--match-order'], {metavar: 'source', nargs: '+', help: 'set priority of sources'})
.option(['-t', '--token'], {metavar: 'token', help: 'set up proxy authentication'})
.option(['-e', '--endpoint'], {metavar: 'url', help: 'replace virtual endpoint with public host'})
.option(['-s', '--strict'], {action: 'store_true', help: 'enable proxy limitation'})
.option(['-h', '--help'], {action: 'help'})
.parse(process.argv)

global.address = config.address
config.port = require('./startup').parsePorts(config.port || appConfig.proxy.port)
if (!config.port) {
	console.log('Port must be a number higher than 0 and lower than 65535.')
	process.exit(1)
}
if (config.proxyUrl && !/http(s?):\/\/.+:\d+/.test(config.proxyUrl)) {
	console.log('Please check the proxy url.')
	process.exit(1)
}
if (config.endpoint && !/http(s?):\/\/.+/.test(config.endpoint)) {
	console.log('Please check the endpoint host.')
	process.exit(1)
}
if (config.forceHost && require('net').isIP(config.forceHost) === 0) {
	console.log('Please check the server host.')
	process.exit(1)
}
if (config.matchOrder) {
	const provider = new Set(['netease', 'qq', 'xiami', 'baidu', 'kugou', 'kuwo', 'migu', 'joox', 'youtube', 'lx'])
	const candidate = config.matchOrder
	if (candidate.some((key, index) => index != candidate.indexOf(key))) {
		console.log('Please check the duplication in match order.')
		process.exit(1)
	}
	else if (candidate.some(key => !provider.has(key))) {
		console.log('Please check the availability of match sources.')
		process.exit(1)
	}
	global.source = candidate
}
if (config.token && !/\S+:\S+/.test(config.token)) {
	console.log('Please check the authentication token.')
	process.exit(1)
}

const parse = require('url').parse
const hook = require('./hook')
const server = require('./server')

// Third-party LX source scripts sometimes reject promises without catching them;
// log instead of letting that crash the proxy/admin process.
process.on('unhandledRejection', reason => {
	console.log('unhandledRejection:', (reason && reason.message) || String(reason))
})
const random = array => array[Math.floor(Math.random() * array.length)]
const target = Array.from(hook.target.host)

global.port = config.port
global.proxy = config.proxyUrl ? parse(config.proxyUrl) : null
global.hosts = target.reduce((result, host) => Object.assign(result, {[host]: config.forceHost}), {})
server.whitelist = ['://[\\w.]*music\\.126\\.net', '://[\\w.]*vod\\.126\\.net']
if (config.strict) server.blacklist.push('.*')
server.authentication = config.token || null
global.endpoint = config.endpoint
if (config.endpoint) server.whitelist.push(escape(config.endpoint))

// hosts['music.httpdns.c.163.com'] = random(['59.111.181.35', '59.111.181.38'])
// hosts['httpdns.n.netease.com'] = random(['59.111.179.213', '59.111.179.214'])

const dns = host => new Promise((resolve, reject) => require('dns').lookup(host, {all: true}, (error, records) => error ? reject(error) : resolve(records.map(record => record.address))))
const timeout = (promise, fallback, ms = 2500) => {
	let timer = null
	const deadline = new Promise(resolve => {
		timer = setTimeout(() => resolve(fallback), ms)
		if (timer.unref) timer.unref()
	})
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}
const httpdns = host => timeout(require('./request')('POST', 'http://music.httpdns.c.163.com/d', {}, host).then(response => response.json()).then(jsonBody => jsonBody.dns.reduce((result, domain) => result.concat(domain.ips), [])), [])
const httpdns2 = host => timeout(require('./request')('GET', 'http://httpdns.n.netease.com/httpdns/v2/d?domain=' + host).then(response => response.json()).then(jsonBody => Object.keys(jsonBody.data).map(key => jsonBody.data[key]).reduce((result, value) => result.concat(value.ip || []), [])), [])

// 在服务开始监听后预加载前几个 LX 音源；首个完成 inited 就释放启动保护。
// 预加载失败也不会永久阻断播放：到 initTimeoutMs 后照常放行。
let preloading = false
const preloadSources = () => {
	if (preloading || !appConfig.runtime.guard) return
	preloading = true
	let files = []
	try {
		const runtime = require('./provider/lx/source-runtime')
		files = runtime.resolveSourceFiles().slice(0, 3)
		if (!files.length) {
			server.startup.ready = true
			return
		}
		const attempts = files.map(file => Promise.resolve()
			.then(() => runtime.getRuntime(file))
			.then(instance => runtime.waitReady(instance, appConfig.runtime.initTimeoutMs).then(() => instance))
			.then(instance => {
				// The first ready sources are also the fastest way to rebuild the
				// capability table after a restart. Record their declarations now;
				// the admin capability warmer fills in the rest off the main loop.
				try {
					const declarations = require('./provider/lx/declarations')
					const snapshot = declarations.snapshot(instance)
					require('./admin/sources').recordCapabilities(require('path').basename(file), {
						platforms: snapshot.platforms || {},
						meta: { name: snapshot.scriptName, version: snapshot.version },
					})
				}
				catch (error) { swallow('app.js#1', error) }
			}))
		const firstReady = typeof Promise.any === 'function'
			? Promise.any(attempts).then(() => true).catch(() => false)
			: Promise.allSettled(attempts).then(list => list.some(item => item.status === 'fulfilled'))
		let deadlineTimer = null
		const deadline = new Promise(resolve => {
			deadlineTimer = setTimeout(() => resolve(false), appConfig.runtime.initTimeoutMs)
			if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref()
		})
		Promise.race([firstReady, deadline])
		.then(ready => {
			if (deadlineTimer) clearTimeout(deadlineTimer)
			server.startup.ready = true
			console.log(`LX startup guard released (${ready ? 'source ready' : 'timeout'})`)
		})
		.catch(() => {
			if (deadlineTimer) clearTimeout(deadlineTimer)
			server.startup.ready = true
		})
	}
	catch (error) {
		server.startup.ready = true
		console.log('LX preload skipped:', error && error.message)
	}
}

// 启动阶段不要把代理端口绑在 DNS/HTTPDNS 预取后面。网络被占满时这几个请求
// 可能一直不返回，客户端重启就会以为后台没启动；代理必须先监听，预取结果
// 到了再补进 SNI/白名单。
const whitelistedHosts = new Set()
const mergePrefetchedHosts = result => {
	const host = hook.target.host
	for (const array of result || []) {
		for (const name of array || []) host.add(name)
	}
	for (const name of host) {
		if (whitelistedHosts.has(name)) continue
		whitelistedHosts.add(name)
		server.whitelist.push(escape(name))
	}
}
const prefetch = query => timeout(query(target.join(',')), []).catch(() => [])
const start = () => {
	mergePrefetchedHosts([])
	const log = type => console.log(`${['HTTP', 'HTTPS'][type]} Server running @ http://${address || '0.0.0.0'}:${port[type]}`)
	if (port[0]) server.http.listen(port[0], address).once('listening', () => log(0))
	if (port[1]) server.https.listen(port[1], address).once('listening', () => log(1))
	preloadSources()
}

start()
Promise.all([prefetch(httpdns), prefetch(httpdns2)].concat(target.map(host => timeout(dns(host), []).catch(() => []))))
	.then(mergePrefetchedHosts)
	.catch(error => console.log('DNS prefetch failed (proxy already listening):', error && error.message))

// 先把上次的能力快照读进内存，再启动管理台。这样容器刚起来、第一个
// /api/state 请求到达时，“取链顺序”已经是满表，而不是等后台探测回填。
try { require('./admin/sources').readCapabilities() } catch (error) { swallow('app.js#2', error) }

// LX 音源管理台（音源导入 / 链接导入 / 五平台全音质测试）。
let adminServer = null
if (appConfig.admin.enabled) {
	require('./admin').start()
		.then(server => { adminServer = server })
		.catch(error => console.log('admin UI disabled:', error && error.message));
}

// 容器/服务重启时先把兜底缓存落盘，再关闭监听。
// 不做这一步，sources/.fallback/ 里 3 秒防抖的最后一次写入会丢：重启后的
// 第一批 /batch 没有账号/会员可回放，客户端会把“空缓存”当成未登录。
let shuttingDown = false
const closeServer = server => new Promise(resolve => {
	if (!server || !server.listening) return resolve()
	try { if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections() } catch (error) { swallow('app.js#shutdown-idle', error) }
	server.close(() => resolve())
})
const shutdown = signal => {
	if (shuttingDown) return
	shuttingDown = true
	const startedAt = Date.now()
	console.log(`[shutdown] ${signal}: flushing fallback caches`)
	try {
		const caches = (hook._internal && hook._internal.fallbackCaches) || {}
		Object.keys(caches).forEach(name => {
			try { caches[name].flush() }
			catch (error) { swallow('app.js#shutdown-flush-' + name, error) }
		})
	}
	catch (error) { swallow('app.js#shutdown-flush', error) }
	// 兜底：容器默认 10 秒后 SIGKILL，这里最多等 5 秒。
	const forced = setTimeout(() => {
		console.log('[shutdown] forced exit')
		process.exit(0)
	}, 5000)
	if (typeof forced.unref === 'function') forced.unref()
	Promise.all([closeServer(server.http), closeServer(server.https), closeServer(adminServer)])
		.catch(error => swallow('app.js#shutdown-close', error))
		.then(() => {
			console.log(`[shutdown] done in ${Date.now() - startedAt}ms`)
			process.exit(0)
		})
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
