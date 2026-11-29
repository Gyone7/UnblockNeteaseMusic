// 统一配置入口：所有"端口 / 阈值 / 缓存大小 / 配额"都从这里读，环境变量优先。
//
// 每个字段都用 getter 实现，访问时才解析环境变量：
//   - 测试可以在同一进程内临时改 env 后立刻生效；
//   - 运行时用 `docker compose up -d -e XXX=...` 重启即生效，不需要改代码。
//
// 命名沿用现有前缀，避免破坏部署脚本：
//   LX_ADMIN_* / LX_SWITCH_* / LX_CIRCUIT_* / LX_PLATFORM_* / LX_URL_CACHE_* / LX_LOG_* …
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

const config = {
	admin: {
		get enabled() { return boolEnv('LX_ADMIN_ENABLED', true) },
		get port() { return numberEnv('LX_ADMIN_PORT', 8088, {min: 1, max: 65535, integer: true}) },
		get bind() { return stringEnv('LX_ADMIN_BIND', '0.0.0.0') },
		get maxImportBytes() { return numberEnv('LX_ADMIN_MAX_IMPORT_BYTES', 8 * 1024 * 1024, {min: 1024 * 1024, max: 64 * 1024 * 1024, integer: true}) },
		get bodyMaxBytes() { return numberEnv('LX_ADMIN_BODY_MAX_BYTES', 9 * 1024 * 1024, {min: 1024 * 1024, max: 128 * 1024 * 1024, integer: true}) },
	},

	// LX 音源脚本初始化（加载 / 执行 / inited 事件）的最长等待。
	runtime: {
		get initTimeoutMs() { return numberEnv('LX_RUNTIME_INIT_TIMEOUT_MS', 20000, {min: 1000, max: 120000, integer: true}) },
		// 启动保护：音源未就绪时拒绝播放取链，避免客户端缓存 30 秒试听。
		get guard() { return boolEnv('STARTUP_GUARD', true) },
	},

	// 管理台“音源测试”结果的落盘上限与写入节流，避免结果文件无限增长。
	testResults: {
		get maxResults() { return numberEnv('LX_TEST_RESULTS_MAX', 800, {min: 10, max: 5000, integer: true}) },
		get maxSearches() { return numberEnv('LX_TEST_SEARCHES_MAX', 20, {min: 1, max: 200, integer: true}) },
		get saveDelayMs() { return numberEnv('LX_TEST_SAVE_DELAY_MS', 200, {min: 0, max: 5000, integer: true}) },
	},

	proxy: {
		// CLI `-p 8080:8081` 优先；这里只是启动默认值
		get port() { return stringEnv('LX_PROXY_PORT', '8080:8081') },
		get address() { return stringEnv('LX_PROXY_ADDRESS', null) },
		get connectTimeoutMs() { return numberEnv('LX_PROXY_CONNECT_TIMEOUT_MS', 10000, {min: 1000, max: 120000, integer: true}) },
		get handshakeTimeoutMs() { return numberEnv('LX_PROXY_HANDSHAKE_TIMEOUT_MS', 5000, {min: 1000, max: 30000, integer: true}) },
	},

	sources: {
		get dir() { return stringEnv('LX_SOURCES_DIR', path.resolve(process.cwd(), 'sources')) },
		get failover() { return boolEnv('LX_FAILOVER', true) },
		get failoverLimit() { return numberEnv('LX_FAILOVER_SOURCES', 2, {min: 0, max: 10, integer: true}) },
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
		get urlTtlMs() { return numberEnv('LX_URL_CACHE_TTL_MS', 5 * 60 * 1000, {min: 1000}) },
		get urlMax() { return numberEnv('LX_URL_CACHE_MAX', 200, {min: 1, integer: true}) },
		get runtimeMax() { return numberEnv('LX_RUNTIME_CACHE_MAX', 24, {min: 1, integer: true}) },
	},

	circuit: {
		get failures() { return routingNumber('cooldowns.runtimeFailures', 'LX_CIRCUIT_FAILURES', 3, {min: 1, integer: true}) },
		get cooldownMs() { return routingNumber('cooldowns.runtimeBaseMs', 'LX_CIRCUIT_COOLDOWN_MS', 5 * 60 * 1000, {min: 1000}) },
		get maxCooldownMs() { return routingNumber('cooldowns.runtimeMaxMs', 'LX_CIRCUIT_MAX_COOLDOWN_MS', 30 * 60 * 1000, {min: 1000}) },
		get activeBias() { return numberEnv('LX_ACTIVE_SOURCE_BIAS', 0.08, {min: 0, max: 1}) },
	},

	platform: {
		get failures() { return routingNumber('cooldowns.platformFailures', 'LX_PLATFORM_FAILURES', 6, {min: 2, integer: true}) },
		get cooldownMs() { return routingNumber('cooldowns.platformCooldownMs', 'LX_PLATFORM_COOLDOWN_MS', 90 * 1000, {min: 1000}) },
		get priorWeight() { return numberEnv('LX_PLATFORM_PRIOR_WEIGHT', 2, {min: 1}) },
	},

	switch: {
		get slots() { return routingNumber('budgets.slots', 'LX_SWITCH_SLOTS', 6, {min: 1, max: 12, integer: true}) },
		get candidateBudgetMs() { return routingNumber('budgets.candidateBudgetMs', 'LX_SWITCH_CANDIDATE_BUDGET_MS', 4000, {min: 1000, max: 15000, integer: true}) },
		get rungBudgetMs() { return routingNumber('budgets.rungBudgetMs', 'LX_SWITCH_RUNG_BUDGET_MS', 0, {min: 0, max: 30000, integer: true}) },
		get sourceInflight() { return routingNumber('budgets.sourceInflight', 'LX_SWITCH_SOURCE_INFLIGHT', 2, {min: 1, max: 4, integer: true}) },
		get readyTimeoutMs() { return routingNumber('budgets.readyTimeoutMs', 'LX_SWITCH_READY_TIMEOUT_MS', 3000, {min: 500, max: 10000, integer: true}) },
		get maxAttempts() { return routingNumber('budgets.maxAttempts', 'LX_SWITCH_MAX_ATTEMPTS', 32, {min: 1, max: 128, integer: true}) },
		get qualityTries() { return routingNumber('budgets.qualityTries', 'LX_SWITCH_QUALITY_TRIES', 2, {min: 1, max: 8, integer: true}) },
		get sourceTries() { return routingNumber('budgets.sourceTries', 'LX_SWITCH_SOURCE_TRIES', 8, {min: 1, max: 32, integer: true}) },
		get timeoutMs() { return routingNumber('budgets.timeoutMs', 'LX_SWITCH_TIMEOUT_MS', 20000, {min: 1000, max: 120000, integer: true}) },
		get requestTimeoutMs() { return numberEnv('LX_SWITCH_REQUEST_TIMEOUT_MS', 8000, {min: 1000, max: 120000, integer: true}) },
		get candidates() { return routingNumber('budgets.candidates', 'LX_SWITCH_CANDIDATES', 2, {min: 1, max: 3, integer: true}) },
		get cellRouting() { return boolEnv('LX_CELL_ROUTING', true) },
		get cellInflight() { return routingNumber('budgets.cellInflight', 'LX_CELL_INFLIGHT', 2, {min: 1, max: 8, integer: true}) },
		get cellFailures() { return routingNumber('cooldowns.cellFailures', 'LX_CELL_FAILURES', 3, {min: 1, max: 20, integer: true}) },
		get cellCooldownMs() { return routingNumber('cooldowns.cellCooldownMs', 'LX_CELL_COOLDOWN_MS', 60000, {min: 1000}) },
		get cellBlockedCooldownMs() { return routingNumber('cooldowns.cellBlockedMs', 'LX_CELL_BLOCKED_COOLDOWN_MS', 300000, {min: 1000}) },
		get cellBlockedMaxCooldownMs() { return routingNumber('cooldowns.cellBlockedMaxMs', 'LX_CELL_BLOCKED_MAX_COOLDOWN_MS', 900000, {min: 1000}) },
		get cellRateMax() { return routingNumber('cooldowns.cellRateMax', 'LX_CELL_RATE_MAX', 8, {min: 1, max: 60, integer: true}) },
		get cellRateWindowMs() { return routingNumber('cooldowns.cellRateWindowMs', 'LX_CELL_RATE_WINDOW_MS', 60000, {min: 1000}) },
		// Parallel attempts inside one quality stage. 1 = strictly sequential.
		get hedge() { return numberEnv('LX_SWITCH_HEDGE', 3, {min: 1, max: 6, integer: true}) },
		// Warm the platform searches in parallel before the first attempt needs them.
		get searchWarm() { return boolEnv('LX_SEARCH_WARM', true) },
		// After this many real failures in one quality stage, skip its remaining
		// candidates and fall through to the next (lower) quality. Sound-effect
		// tiers (atmos) get their own, smaller budget because almost no source can
		// actually serve them.
		get rungFailures() { return routingNumber('budgets.rungFailures', 'LX_SWITCH_RUNG_FAILURES', 8, {min: 1, max: 20, integer: true}) },
		get atmosTries() { return routingNumber('budgets.atmosTries', 'LX_SWITCH_ATMOS_TRIES', 3, {min: 1, max: 10, integer: true}) },
		get debug() { return boolEnv('LX_SWITCH_DEBUG', false) },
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
		// 检索到仓库后自动分析并自动导入可用脚本（不需要再手工点“导入”）。
		get autoImport() { return boolEnv('LX_GITHUB_AUTO_IMPORT', true) },
		get autoAnalyzeRepos() { return numberEnv('LX_GITHUB_AUTO_REPOS', 6, {min: 1, max: 20, integer: true}) },
		get autoImportLimit() { return numberEnv('LX_GITHUB_AUTO_IMPORT_LIMIT', 8, {min: 1, max: 40, integer: true}) },
		// 只自动导入至少有无损档位的脚本（分数来自能力探测），避免把 128k 小脚本也收进来。
		get autoImportMinScore() { return numberEnv('LX_GITHUB_AUTO_IMPORT_MIN_SCORE', 45, {min: 0, max: 200, integer: true}) },
	},

	// 音源脚本自身的行为（第三方相关，保持独立）
	vip: {
		get mode() { return stringEnv('ENABLE_LOCAL_VIP', null) },		// 保持数字数组：vip.js 用 includes(Number(profile.userId)) 判断归属，
		// 若返回字符串会把本人也挡在允许列表外。
		get uids() {
			return listEnv('LOCAL_VIP_UID', '')
				.map(item => parseInt(item, 10))
				.filter(item => !isNaN(item))
		},
		get debug() { return boolEnv('LOCAL_VIP_DEBUG', false) },
	},
}

module.exports = config
