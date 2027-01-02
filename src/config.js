// 统一配置入口：所有"端口 / 阈值 / 缓存大小 / 配额"都从这里读，环境变量优先。
//
// 每个字段都用 getter 实现，访问时才解析环境变量：
//   - 测试可以在同一进程内临时改 env 后立刻生效；
//   - 运行时用 `docker compose up -d -e XXX=...` 重启即生效，不需要改代码。
//
// 命名沿用现有前缀，避免破坏部署脚本：
//   LX_ADMIN_* / LX_SWITCH_* / LX_CIRCUIT_* / LX_URL_CACHE_* / LX_LOG_* …
const path = require('path')
const routingConfig = require('./routing-config')

const raw = name => {
	const value = process.env[name]
	return value == null || String(value).trim() === '' ? null : String(value).trim()
}

// 非法（非数字 / 越界）一律回退默认值；合法值按 integer 决定是否取整，不做 clamp。
const numberEnv = (name, fallback, options = {}) => {
	const text = raw(name)
	if (text == null) return fallback
	const value = Number(text)
	if (!Number.isFinite(value)) return fallback
	if (options.min != null && value < options.min) return fallback
	if (options.max != null && value > options.max) return fallback
	return options.integer ? Math.round(value) : value
}

const boolEnv = (name, fallback) => {
	const text = raw(name)
	if (text == null) return fallback
	return ['1', 'true', 'yes', 'on'].includes(text.toLowerCase())
}

const stringEnv = (name, fallback) => {
	const text = raw(name)
	return text == null ? fallback : text
}

const listEnv = (name, fallback) => {
	const text = raw(name)
	const source = text == null ? fallback : text
	return String(source || '')
		.split(',')
		.map(item => item.trim())
		.filter(Boolean)
}

const routingNumber = (key, name, fallback, options) => numberEnv(name, routingConfig.value(key, fallback), options)

// 路由参数的正式前缀是 LX_ROUTE_*；LX_SWITCH_* 作为历史别名继续兼容。
// 环境变量优先级：LX_ROUTE_* > LX_SWITCH_* > 持久化策略 > 默认值。
const routeNumber = (key, names, fallback, options) => {
	for (const name of names) {
		const text = raw(name)
		if (text == null) continue
		const value = Number(text)
		if (!Number.isFinite(value)) return fallback
		if (options && options.min != null && value < options.min) return fallback
		if (options && options.max != null && value > options.max) return fallback
		return options && options.integer ? Math.round(value) : value
	}
	return routingConfig.value(key, fallback)
}

const routeBool = (names, fallback) => {
	for (const name of names) {
		const text = raw(name)
		if (text == null) continue
		return ['1', 'true', 'yes', 'on'].includes(text.toLowerCase())
	}
	return fallback
}

const config = {
	admin: {
		get enabled() { return boolEnv('LX_ADMIN_ENABLED', true) },
		get port() { return numberEnv('LX_ADMIN_PORT', 8088, {min: 1, max: 65535, integer: true}) },
		get bind() { return stringEnv('LX_ADMIN_BIND', '0.0.0.0') },
		get maxImportBytes() { return numberEnv('LX_ADMIN_MAX_IMPORT_BYTES', 8 * 1024 * 1024, {min: 1024 * 1024, max: 64 * 1024 * 1024, integer: true}) },
		get bodyMaxBytes() { return numberEnv('LX_ADMIN_BODY_MAX_BYTES', 9 * 1024 * 1024, {min: 1024 * 1024, max: 128 * 1024 * 1024, integer: true}) },
		// 导入后的自动流水线：解析能力 → 快速体检 → 连续两轮零通过隔离。
		// 默认全开；任何一个环节想回到手动，单独关掉对应变量即可。
		get autoPipeline() { return boolEnv('LX_ADMIN_AUTO_PIPELINE', true) },
		get autoInspect() { return boolEnv('LX_ADMIN_AUTO_INSPECT', true) },
		get autoHealthCheck() { return boolEnv('LX_ADMIN_AUTO_HEALTH_CHECK', true) },
		// 进程重启会丢掉 auto-pipeline 的复测定时器；启动时把未通过记录重新排队，
		// 否则上一次运行留下的失败徽标会一直挂到用户手动测试为止。
		// autoRecheckStaleMs=0 表示每次启动都复测失败记录；需要降低启动网络开销时
		// 可设置为例如 600000（10 分钟），只复测更旧的记录。
		get autoRecheckFailed() { return boolEnv('LX_ADMIN_AUTO_RECHECK_FAILED', true) },
		get autoRecheckStaleMs() { return numberEnv('LX_ADMIN_AUTO_RECHECK_STALE_MS', 0, {min: 0}) },
		get autoQuarantine() { return boolEnv('LX_ADMIN_AUTO_QUARANTINE', true) },
		get autoDedupe() { return boolEnv('LX_ADMIN_AUTO_DEDUPE', true) },
		get autoRetryMs() { return numberEnv('LX_ADMIN_AUTO_RETRY_MS', 5 * 60 * 1000, {min: 30000}) },
		get autoInspectTimeoutMs() { return numberEnv('LX_ADMIN_AUTO_INSPECT_TIMEOUT_MS', 12000, {min: 1000, max: 120000, integer: true}) },
		// 解析能力只加载脚本读取 inited 声明，彼此独立，可少量并发；体检会真实请求
		// 音源搜索/取链，继续串行，避免把音源接口和本机带宽压满。
		get autoInspectConcurrency() { return numberEnv('LX_ADMIN_AUTO_INSPECT_CONCURRENCY', 2, {min: 1, max: 4, integer: true}) },
		get autoHealthConcurrency() { return numberEnv('LX_ADMIN_AUTO_HEALTH_CONCURRENCY', 2, {min: 1, max: 4, integer: true}) },
		get autoHealthTimeoutMs() { return numberEnv('LX_ADMIN_AUTO_HEALTH_TIMEOUT_MS', 50000, {min: 3000, max: 120000, integer: true}) },
		get autoHealthSourceTimeoutMs() { return numberEnv('LX_ADMIN_AUTO_HEALTH_SOURCE_TIMEOUT_MS', 9000, {min: 2000, max: 60000, integer: true}) },
	},

	// LX 音源脚本初始化（加载 / 执行 / inited 事件）的最长等待。
	runtime: {
		get initTimeoutMs() { return numberEnv('LX_RUNTIME_INIT_TIMEOUT_MS', 20000, {min: 1000, max: 120000, integer: true}) },
		// 启动保护：音源未就绪时拒绝播放取链，避免客户端缓存 30 秒试听。
		get guard() { return boolEnv('STARTUP_GUARD', true) },
	},

	// 33 个音源 × 5 平台 × 6 档全量矩阵会产生约 960 条结果，旧上限 800 会把
	// 最早几个音源截掉，刷新页面后表格只剩后 28 个音源。默认提高到 2000 条，
	// 仍保留上限防止文件无限增长。
	testResults: {
		get maxResults() { return numberEnv('LX_TEST_RESULTS_MAX', 2000, {min: 10, max: 5000, integer: true}) },
		get maxSearches() { return numberEnv('LX_TEST_SEARCHES_MAX', 20, {min: 1, max: 200, integer: true}) },
		get saveDelayMs() { return numberEnv('LX_TEST_SAVE_DELAY_MS', 200, {min: 0, max: 5000, integer: true}) },
	},

	proxy: {
		// CLI `-p 8080:8081` 优先；这里只是启动默认值
		get port() { return stringEnv('LX_PROXY_PORT', '8080:8081') },
		get address() { return stringEnv('LX_PROXY_ADDRESS', null) },
		// 每请求 stdout 日志（MITM/TUNNEL 行）。管理台已有完整请求日志，
		// 容器里默认由 compose 设为 0，避免 json-file 无限增长。
		get httpLog() { return boolEnv('LX_HTTP_LOG', true) },
		get connectTimeoutMs() { return numberEnv('LX_PROXY_CONNECT_TIMEOUT_MS', 10000, {min: 1000, max: 120000, integer: true}) },
		// 会员/账号接口的快速兜底窗口。2.5s 在带宽被占满时几乎必然超时，
		// 会把本来只是“慢”的会员请求打成兜底；6s 给上游一次机会，真正断网
		// 时仍有缓存/合成兜底。
		get vipTimeoutMs() { return numberEnv('LX_PROXY_VIP_TIMEOUT_MS', 6000, {min: 1000, max: 60000, integer: true}) },
		// /batch 常把账号、会员和歌单详情打包在一起，不能套用会员接口的 6s
		// 快速超时；否则弱网下整批被中断，歌单详情反而丢失。
		get batchTimeoutMs() { return numberEnv('LX_PROXY_BATCH_TIMEOUT_MS', 12000, {min: 1000, max: 120000, integer: true}) },
		// 响应体传输的空闲超时。歌单详情可达数百 KB~数 MB，带宽占满时 10s
		// 会把 JSON 截断，客户端解析失败后把歌单画灰。30s 只用于“完全停滞”，
		// 正常慢速传输不会被误杀。
		get bodyTimeoutMs() { return numberEnv('LX_PROXY_BODY_TIMEOUT_MS', 30000, {min: 1000, max: 300000, integer: true}) },
		get handshakeTimeoutMs() { return numberEnv('LX_PROXY_HANDSHAKE_TIMEOUT_MS', 5000, {min: 1000, max: 30000, integer: true}) },
	},

	sources: {
		get dir() { return stringEnv('LX_SOURCES_DIR', path.resolve(process.cwd(), 'sources')) },
		// 取消“启用单个音源”后，所有音源一起参与路由；这个上限只防止无限膨胀。
		get allLimit() { return numberEnv('LX_ALL_SOURCES_LIMIT', 16, {min: 1, max: 64, integer: true}) },
		get log() { return boolEnv('LX_SOURCE_LOG', false) },
		get platforms() { return listEnv('LX_SOURCE_PLATFORMS', 'kg,kw,tx,mg,wy') },
		get followLevel() { return boolEnv('LX_SOURCE_FOLLOW_LEVEL', true) },
		get quality() { return stringEnv('LX_SOURCE_QUALITY', null) },
		get flac() { return boolEnv('ENABLE_FLAC', false) },
		get testResultsFile() { return stringEnv('LX_TEST_RESULTS_FILE', null) },
	},

	cache: {
		// 直链不只在内存里活 5 分钟：容器重启后重新取链是“客户端切不上音质”的
		// 主要原因。20 分钟内重复播放/切档直接复用，超过新鲜期才重新探测。
		get urlTtlMs() { return numberEnv('LX_URL_CACHE_TTL_MS', 20 * 60 * 1000, {min: 1000}) },
		get urlFreshMs() { return numberEnv('LX_URL_CACHE_FRESH_MS', 60 * 1000, {min: 0}) },
		get urlMax() { return numberEnv('LX_URL_CACHE_MAX', 200, {min: 1, integer: true}) },
		get runtimeMax() { return numberEnv('LX_RUNTIME_CACHE_MAX', 24, {min: 1, integer: true}) },
	},

	circuit: {
		// 默认关闭音源整体熔断：单曲多次失败不应该把全部音源锁死。
		// 需要保留熔断保护时显式设置 LX_CIRCUIT_ENABLED=true。
		get enabled() { return boolEnv('LX_CIRCUIT_ENABLED', false) },
		get failures() { return routingNumber('cooldowns.runtimeFailures', 'LX_CIRCUIT_FAILURES', 3, {min: 1, integer: true}) },
		get cooldownMs() { return routingNumber('cooldowns.runtimeBaseMs', 'LX_CIRCUIT_COOLDOWN_MS', 5 * 60 * 1000, {min: 1000}) },
		get maxCooldownMs() { return routingNumber('cooldowns.runtimeMaxMs', 'LX_CIRCUIT_MAX_COOLDOWN_MS', 30 * 60 * 1000, {min: 1000}) },
	},

	switch: {
		get slots() { return routeNumber('budgets.slots', ['LX_ROUTE_SLOTS', 'LX_SWITCH_SLOTS'], 6, {min: 1, max: 12, integer: true}) },
		get candidateBudgetMs() { return routeNumber('budgets.candidateBudgetMs', ['LX_ROUTE_CANDIDATE_BUDGET_MS', 'LX_SWITCH_CANDIDATE_BUDGET_MS'], 4000, {min: 1000, max: 15000, integer: true}) },
		get rungBudgetMs() { return routeNumber('budgets.rungBudgetMs', ['LX_ROUTE_RUNG_BUDGET_MS', 'LX_SWITCH_RUNG_BUDGET_MS'], 0, {min: 0, max: 30000, integer: true}) },
		get sourceInflight() { return routeNumber('budgets.sourceInflight', ['LX_ROUTE_SOURCE_INFLIGHT', 'LX_SWITCH_SOURCE_INFLIGHT'], 2, {min: 1, max: 4, integer: true}) },
		get readyTimeoutMs() { return routeNumber('budgets.readyTimeoutMs', ['LX_ROUTE_READY_TIMEOUT_MS', 'LX_SWITCH_READY_TIMEOUT_MS'], 3000, {min: 500, max: 10000, integer: true}) },
		get maxAttempts() { return routeNumber('budgets.maxAttempts', ['LX_ROUTE_MAX_ATTEMPTS', 'LX_SWITCH_MAX_ATTEMPTS'], 128, {min: 1, max: 128, integer: true}) },
		get qualityTries() { return routeNumber('budgets.qualityTries', ['LX_ROUTE_QUALITY_TRIES', 'LX_SWITCH_QUALITY_TRIES'], 2, {min: 1, max: 8, integer: true}) },
		get sourceTries() { return routeNumber('budgets.sourceTries', ['LX_ROUTE_SOURCE_TRIES', 'LX_SWITCH_SOURCE_TRIES'], 3, {min: 1, max: 32, integer: true}) },
		get timeoutMs() { return routeNumber('budgets.timeoutMs', ['LX_ROUTE_TIMEOUT_MS', 'LX_SWITCH_TIMEOUT_MS'], 15000, {min: 1000, max: 120000, integer: true}) },
		// Playback/quality-switch budget. Background prefetch and admin tests use
		// the larger timeoutMs above; an interactive click should never wait 20s.
		get interactiveTimeoutMs() { return numberEnv('LX_SWITCH_INTERACTIVE_TIMEOUT_MS', 10000, {min: 1000, max: 60000, integer: true}) },
		// 兼容旧配置保留的字段；现在总尝试预算由 maxAttempts 控制。
		get maxStageCells() { return numberEnv('LX_SWITCH_MAX_CELLS', 12, {min: 1, max: 64, integer: true}) },
		// 兼容旧配置保留的字段；严格按列取链后不再在超时前提前交付低档结果。
		get fastDeliverMs() { return numberEnv('LX_SWITCH_FAST_DELIVER_MS', 3000, {min: 500, max: 30000, integer: true}) },
		// 延迟并发（hedged request）：第一个候选发出后等待这段时间仍无结果，
		// 再补发第二个来自不同音源/平台的候选；第一个很快返回时不会多发请求。
		get hedgeDelayMs() { return numberEnv('LX_ROUTE_HEDGE_DELAY_MS', 600, {min: 0, max: 5000, integer: true}) },
		get prefetch() { return boolEnv('LX_PREFETCH', true) },
		get prefetchDelayMs() { return numberEnv('LX_PREFETCH_DELAY_MS', 1200, {min: 0, max: 30000, integer: true}) },
		get requestTimeoutMs() { return numberEnv('LX_SWITCH_REQUEST_TIMEOUT_MS', 8000, {min: 1000, max: 120000, integer: true}) },
		get candidates() { return routeNumber('budgets.candidates', ['LX_ROUTE_CANDIDATES', 'LX_SWITCH_CANDIDATES'], 1, {min: 1, max: 3, integer: true}) },
		get cellInflight() { return routeNumber('budgets.cellInflight', ['LX_ROUTE_CELL_INFLIGHT', 'LX_CELL_INFLIGHT'], 2, {min: 1, max: 8, integer: true}) },
		// Parallel attempts inside one quality stage. 4 = 同一音质列允许 4 路并发，
		// 哪个格子先拿到链接就先交付并把它排到下次的前排。
		get hedge() { return routeNumber('budgets.hedge', ['LX_ROUTE_HEDGE', 'LX_SWITCH_HEDGE'], 4, {min: 1, max: 6, integer: true}) },
		// Warm the platform searches in parallel before the first attempt needs them.
		get searchWarm() { return routeBool(['LX_ROUTE_SEARCH_WARM', 'LX_SEARCH_WARM'], routingConfig.value('budgets.searchWarm', false)) },
		// After this many real failures in one quality stage, skip its remaining
		// candidates and fall through to the next (lower) quality. Sound-effect
		// tiers (atmos) get their own, smaller budget because almost no source can
		// actually serve them.
		get rungFailures() { return routeNumber('budgets.rungFailures', ['LX_ROUTE_RUNG_FAILURES', 'LX_SWITCH_RUNG_FAILURES'], 2, {min: 1, max: 20, integer: true}) },
		get atmosTries() { return routeNumber('budgets.atmosTries', ['LX_ROUTE_ATMOS_TRIES', 'LX_SWITCH_ATMOS_TRIES'], 2, {min: 1, max: 10, integer: true}) },
		get debug() { return routeBool(['LX_ROUTE_DEBUG', 'LX_SWITCH_DEBUG'], routingConfig.value('budgets.debug', false)) },
		get matchLog() { return boolEnv('LX_MATCH_LOG', true) },
		get upgradeLosslessToMaster() { return boolEnv('LX_UPGRADE_LOSSLESS_TO_MASTER', false) },
		get debugRequests() { return boolEnv('LX_DEBUG_REQUESTS', false) },
	},

	probe: {
		get headTimeoutMs() { return numberEnv('LX_PROBE_HEAD_TIMEOUT_MS', 1800, {min: 500}) },
		get getTimeoutMs() { return numberEnv('LX_PROBE_GET_TIMEOUT_MS', 2800, {min: 500}) },
	},

	logs: {
		get maxBytes() { return numberEnv('LX_LOG_MAX_BYTES', 12 * 1024 * 1024, {min: 1024 * 1024, max: 64 * 1024 * 1024}) },
		get keepDays() { return numberEnv('LX_LOG_KEEP_DAYS', 14, {min: 1, max: 90, integer: true}) },
		get quotaSource() { return numberEnv('LX_LOG_QUOTA_SOURCE', 300, {min: 20, max: 5000, integer: true}) },
		get quotaOther() { return numberEnv('LX_LOG_QUOTA_OTHER', 100, {min: 10, max: 1000, integer: true}) },
		get debug() { return boolEnv('LX_LOG_DEBUG', false) },
	},

	scheduler: {
		get intervalMs() {
			const value = numberEnv('LX_UPDATE_CHECK_INTERVAL_MS', 0, {min: 0})
			return value >= 60 * 1000 ? Math.round(value) : 0
		},
	},

	certs: {
		get dir() { return stringEnv('LX_CERT_DIR', path.join(__dirname, '..', 'certs')) },
		get key() { return stringEnv('LX_TLS_KEY', null) },
		get cert() { return stringEnv('LX_TLS_CERT', null) },
	},

	// GitHub 音源检索（管理台“在线音源”）。
		github: {
		get apiBase() { return stringEnv('LX_GITHUB_API_BASE', 'https://api.github.com') },
		get token() { return stringEnv('LX_GITHUB_TOKEN', null) },
		get timeoutMs() { return numberEnv('LX_GITHUB_TIMEOUT_MS', 15000, {min: 1000, max: 60000, integer: true}) },
		get maxDownloadBytes() { return numberEnv('LX_GITHUB_MAX_DOWNLOAD_BYTES', 32 * 1024 * 1024, {min: 1024 * 1024, max: 128 * 1024 * 1024, integer: true}) },
		// GitHub API 官方额度很低（搜索接口更低）；这里做本地滑动窗口限流，
		// 避免一次点击把额度打满后只能等冷却。下载镜像可填多个前缀，
		// 支持 `https://ghproxy.net/` 这种前缀，也支持 `{url}` 占位模板。
		get rateLimitPerMinute() { return numberEnv('LX_GITHUB_RATE_LIMIT', 60, {min: 1, max: 600, integer: true}) },
		get rateWindowMs() { return numberEnv('LX_GITHUB_RATE_WINDOW_MS', 60000, {min: 1000, max: 300000, integer: true}) },
		get mirrors() {
			return listEnv('LX_GITHUB_MIRRORS', '')
				.map(item => item.trim())
				.filter(item => /^https?:\/\//i.test(item))
				.slice(0, 8)
		},
		// 搜索/元数据接口的镜像基址（按顺序回退）。可填 GitHub API 反代，
		// 也可以填 `https://ghproxy.net/{url}` 这种模板；直连始终排第一。
		// 默认带一个公共反代：官方搜索接口额度耗尽时仍能检索公开仓库；
		// token 不会发给非同源镜像，设置该变量即可完全覆盖默认值。
		get apiMirrors() {
			const flag = process.env.LX_GITHUB_API_MIRRORS
			if (flag && /^(off|none|false|0)$/i.test(flag.trim())) return []
			return listEnv('LX_GITHUB_API_MIRRORS', 'https://gh-proxy.com/https://api.github.com')
				.map(item => item.trim())
				.filter(item => /^https?:\/\//i.test(item))
				.slice(0, 8)
		},
		// 检索到仓库后自动分析并自动导入可用脚本（不需要再手工点“导入”）。
		get autoImport() { return boolEnv('LX_GITHUB_AUTO_IMPORT', true) },
		get autoAnalyzeRepos() { return numberEnv('LX_GITHUB_AUTO_REPOS', 6, {min: 1, max: 20, integer: true}) },
		get autoImportLimit() { return numberEnv('LX_GITHUB_AUTO_IMPORT_LIMIT', 8, {min: 1, max: 40, integer: true}) },
		// 只自动导入至少有无损档位的脚本（分数来自能力探测），避免把 128k 小脚本也收进来。
		get autoImportMinScore() { return numberEnv('LX_GITHUB_AUTO_IMPORT_MIN_SCORE', 45, {min: 0, max: 200, integer: true}) },
	},

	// 歌词按“实际供音频的平台”抓取，再回写给客户端；关闭后歌词接口原样透传。
	lyrics: {
		get platform() { return boolEnv('LX_LYRIC_PLATFORM', true) },
		get timeoutMs() { return numberEnv('LX_LYRIC_TIMEOUT_MS', 4000, {min: 500, max: 15000, integer: true}) },
		get cacheTtlMs() { return numberEnv('LX_LYRIC_CACHE_TTL_MS', 6 * 60 * 60 * 1000, {min: 60000}) },
		get cacheMax() { return numberEnv('LX_LYRIC_CACHE_MAX', 500, {min: 20, max: 5000, integer: true}) },
		// 交付平台映射落盘到 sources/.lyric-deliveries.json，容器重启后仍能按原平台取词。
		get persist() { return boolEnv('LX_LYRIC_PERSIST', true) },
	},

	// 客户端 Aegis 信封（/xeapi/）相关。
	// 3.1.39+ 拿到公钥后会把接口整体切成 B/S/R 信封，代理解不开请求体，
	// 音质 level/encodeType 会丢，客户端切档“点不动”。默认压掉公钥交换，
	// 让客户端继续用 eapi；LX_AEGIS_KEY_MODE=pass 恢复原样用于对比。
	aegis: {
		// fail = 直接按 404 拒绝（默认）；block = 200 + 空 data；pass = 不干预。
		get keyMode() { return stringEnv('LX_AEGIS_KEY_MODE', 'pass') },
	},

	// 音源脚本自身的行为（第三方相关，保持独立）
	vip: {
		get mode() { return stringEnv('ENABLE_LOCAL_VIP', null) },
		// 保持数字数组：vip.js 用 includes(Number(profile.userId)) 判断归属，
		// 若返回字符串会把本人也挡在允许列表外。
		get uids() {
			return listEnv('LOCAL_VIP_UID', '')
				.map(item => parseInt(item, 10))
				.filter(item => !isNaN(item))
		},
		get debug() { return boolEnv('LOCAL_VIP_DEBUG', false) },
		// 客户端音质菜单按 privilege.flag 的能力位渲染；打开后清掉 Hi-Res
		// 对应的 1<<12，只隐藏 Hi-Res，不影响 Master/空间音频等其它档位。
		get hideHires() { return boolEnv('LX_HIDE_HIRES', false) },
		// 客户端 NPU（AI 超分）打开后，选母带会先用 lossless 取原始音频再本地
		// 超分，代理永远看不到 jymaster 请求。默认关掉它，让客户端发真母带。
		get disableNpu() { return boolEnv('LX_DISABLE_NPU', true) },
	},
}

// 兼容两套命名：新代码读 config.route，旧代码继续读 config.switch；
// 两者必须是同一个对象，避免 06 个字段各自维护一遍默认值。
config.route = config.switch

module.exports = config


