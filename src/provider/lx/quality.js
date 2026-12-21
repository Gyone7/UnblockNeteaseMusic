// 音质档位：声明映射、降级阶梯、探测结果判定与酷狗 hash 适配。

const qualityMeta = require('../../quality-meta')

// Different sources name the same quality differently. Netease's own level names
// (jymaster/sky/vivid) appear verbatim in some LX sources, so they must
// live in the same family as our internal names, otherwise a master request would
// settle on "flac24bit" and the real "jymaster" would never be asked for.
const QUALITY_FAMILIES = [
	['master', 'jymaster', 'flac24bit', '24bit', 'hires'],
	['hires', 'flac24bit', '24bit'],
	['flac24bit', '24bit'],
	['atmos', 'atmos_plus', 'sky', 'vivid'],
	['sky', 'atmos', 'atmos_plus', 'vivid'],
	['vivid', 'atmos_plus', 'atmos', 'sky'],
]

// 同一个音质族里也要有先后：客户端点名哪个档位，就先在所有音源里找这个
// 档位；只有找不到时才接受同族的近似档位。不能让普通 atmos 先满足 vivid，
// 也不能让普通 flac24bit 先满足 hires。
const QUALITY_PREFERENCE = {
	master: ['master', 'jymaster', 'hires', 'flac24bit', '24bit'],
	jymaster: ['jymaster', 'master', 'hires', 'flac24bit', '24bit'],
	hires: ['hires', 'jymaster', 'flac24bit', '24bit'],
	flac24bit: ['flac24bit', '24bit', 'hires', 'jymaster'],
	atmos: ['atmos', 'sky', 'atmos_plus', 'vivid'],
	// 点名 atmos_plus 时必须先找 atmos_plus 本体，而不是让普通 vivid 抢先满足。
	atmos_plus: ['atmos_plus', 'atmos', 'sky', 'vivid'],
	// 声明 sky 的源实际给的是 2 声道 24bit（实测 4 首全部如此），真正能交付
	// 5.1 的是 atmos / atmos_plus 的 6 声道文件，所以 sky 请求先找 atmos。
	sky: ['atmos', 'atmos_plus', 'sky', 'vivid'],
	vivid: ['vivid', 'atmos_plus', 'atmos', 'sky'],
	// 客户端 level=lossless / sq 会被归一为 flac；源里只有 24bit 时允许上升
	// 匹配（路由阶段仍由 acceptsForStage 决定是否接受）。
	flac: ['flac', 'flac24bit', '24bit'],
}

// 这些档位不能用普通 flac 冒充；否则排在前面的低音源会“成功”返回 flac，
// 支持 master/24bit 的音源根本没机会被试到。
const HIGH_QUALITY = new Set(['flac24bit', '24bit', 'hires', 'master', 'atmos', 'atmos_plus', 'jymaster', 'sky', 'vivid'])

// Netease 客户端原生档位名 -> 内部标准档位名。高音质档位保留客户端原名，
// 这样 QUALITY_PREFERENCE 里的精确优先顺序才会生效；同时兼容客户端可能
// 发送的展示名/英文名，避免新 UI 的 level 字符串被当成未知档位。
const CLIENT_ALIASES = {
	jymaster: 'jymaster',
	sky: 'sky',
	vivid: 'vivid',
	master: 'jymaster',
	surround: 'sky',
	// 已下线的臻音 / 空间音频旧名，归一为 hires。
	jyeffect: 'hires',
	spatial: 'hires',
	'spatial audio': 'hires',
	spatial_audio: 'hires',
	spatialaudio: 'hires',
	spatial_effect: 'hires',
	'spatial-audio': 'hires',
	audio_vivid: 'vivid',
	audiovivid: 'vivid',
	sq: 'flac',
	hq: '320k',
	'hi-res': 'hires',
	hi_res: 'hires',
	hires: 'hires',
	// 网易云客户端 level 名（standard/higher/exhigh/lossless/dolby）与
	// hook.js 的 LEVEL_QUALITY 保持一一对应，避免测试面板与真实取链对同一
	// 客户端档位给出不同结论。
	standard: '128k',
	higher: '192k',
	exhigh: '320k',
	lossless: 'flac',
	dolby: 'atmos',
	atmos: 'atmos',
	atmos_plus: 'atmos_plus',
}

const toStandardQuality = quality => {
	const value = String(quality == null ? '' : quality).trim().toLowerCase()
	if (!value) return ''
	if (value === '24bit' || value === '24-bit' || value === '24 bit' || value === 'flac_24bit' || value === 'flac-24bit') return 'flac24bit'
	if (value === 'hi-res' || value === 'hi_res' || value === 'hi res') return 'hires'
	if (Object.prototype.hasOwnProperty.call(CLIENT_ALIASES, value)) return CLIENT_ALIASES[value]
	return value
}

// 音源脚本在 `inited.sources[platform].qualitys` 里可能写大小写混用、别名
// （128K / FLAC / 24bit / Hi-Res / jymaster）甚至重复项。能力表、测试结果和
// 页面都按同一套标准名读写，避免同一个档位被拆成两列或匹配不到测试结果。
// 与 toStandardQuality 的区别：客户端别名 jymaster 在这里统一成 master，
// 与音源侧/取链档位以及前端“Master 列”的口径保持一致。
const SOURCE_QUALITY_ALIASES = Object.freeze({
	'24bit': 'flac24bit',
	'24-bit': 'flac24bit',
	'24 bit': 'flac24bit',
	'flac_24bit': 'flac24bit',
	'flac-24bit': 'flac24bit',
	'flac 24bit': 'flac24bit',
	'hi-res': 'hires',
	'hi_res': 'hires',
	'hi res': 'hires',
	jymaster: 'master',
	dolby: 'atmos',
	'atmos+': 'atmos_plus',
	'atmos plus': 'atmos_plus',
	atmosplus: 'atmos_plus',
	surround: 'sky',
	// 已下线的臻音 / 空间音频旧名，音源声明里出现时归一为 hires。
	jyeffect: 'hires',
	spatial: 'hires',
	'spatial audio': 'hires',
	spatial_audio: 'hires',
	spatialaudio: 'hires',
	spatial_effect: 'hires',
	'spatial-audio': 'hires',
	audio_vivid: 'vivid',
	audiovivid: 'vivid',
})

const STANDARD_SOURCE_QUALITIES = new Set([
	'32k', '64k', '128k', '192k', '256k', '320k',
	'flac', 'flac24bit', 'hires', 'master',
	'atmos', 'atmos_plus', 'sky', 'vivid',
])

const normalizeSourceQuality = quality => {
	const raw = String(quality == null ? '' : quality).trim()
	if (!raw) return ''
	const lower = raw.toLowerCase().replace(/\s+/g, ' ')
	if (Object.prototype.hasOwnProperty.call(SOURCE_QUALITY_ALIASES, lower)) return SOURCE_QUALITY_ALIASES[lower]
	if (STANDARD_SOURCE_QUALITIES.has(lower)) return lower
	// 未知档位不丢弃，统一小写以便去重和比较，同时由调用方保留 rawQualitys。
	return lower.replace(/\s+/g, '')
}

const normalizeSourceQualities = list => {
	const result = []
	const seen = new Set()
	for (const item of (Array.isArray(list) ? list : [])) {
		if (typeof item !== 'string') continue
		const raw = item.trim()
		if (!raw) continue
		const canonical = normalizeSourceQuality(raw)
		if (!canonical || seen.has(canonical)) continue
		seen.add(canonical)
		result.push(canonical)
	}
	return result
}

// 客户端 level/br -> 内部档位。hook.js 与测试面板共用同一口径，避免同一个
// level=lossless 在两处解析成 flac / flac24bit 两种结果。
const normalizeClientLevel = input => {
	const trace = input && typeof input === 'object' ? input : { level: input }
	const level = String((trace && trace.level) || '').trim().toLowerCase()
	if (level && Object.prototype.hasOwnProperty.call(CLIENT_ALIASES, level)) return CLIENT_ALIASES[level]
	if (level) return null
	const br = Number(trace && trace.br) || 0
	if (br >= 1400000) return 'hires'
	if (br >= 999000) return 'flac'
	if (br >= 320000) return '320k'
	if (br >= 192000) return '192k'
	if (br >= 128000) return '128k'
	return null
}

// 取链模块里已“死掉”的档位：没有任何音源能精确声明它们（能力表里恒为 0 格），
// 留在阶梯里只会多出一列永远取不到的空列，白白消耗轮次和总预算，还会让客户端
// 看到“点了沉浸环绕声/臻音全景声却一路降档”。这里静态清理，请求连列都进不来。
// atmos / atmos_plus 不在此列：它们有真实声明，管理台测试档位还要用。
// hires 也不再退役：桌面客户端 3.1.43 的音质菜单明确有“高解析度无损”入口，
// 之前“客户端没有 Hi-Res 入口”的判断是错的；现在它必须保留自己的列和测试格。
const RETIRED_QUALITIES = new Set()
const isRetiredQuality = quality => RETIRED_QUALITIES.has(toStandardQuality(quality))

// 客户端音质菜单真正能点、且我们真能交付的档位（升序）。
// 桌面客户端 3.1.43 实测 5 档：Master / Hi-Res / 无损 / 极高 / 标准。
// sky/vivid 已退役；atmos/atmos_plus/24bit 只是音源侧声明。
// 这 5 档是唯一的对外口径：客户端菜单、管理台“取链顺序”、测试下拉
// 全部以它为准，数量必须一致。
// 客户端菜单与展示顺序统一由 quality-meta 维护，这里不再另存一份。
const CLIENT_QUALITIES = qualityMeta.CLIENT_QUALITIES
// 客户端档位 -> 真正去音源取链时用的档位（第一跳）。
// jymaster 请求在 index.js 折叠成 master；管理台据此把同一批
// 单元格挂到客户端档位下面，而不是显示成空列。
const CLIENT_STAGE = qualityMeta.CLIENT_STAGE
const clientStageOf = quality => CLIENT_STAGE[toStandardQuality(quality)] || toStandardQuality(quality)

// Map a requested quality to one the source actually declares. 只接受“精确同名 /
// 同标准档”的声明：降级由 qualityLadder 的阶梯显式负责，不能让一个
// flac24bit 声明偷偷顶替 lossless，也不能让 atmos 顶替 atmos_plus。
// 唯一保留的同义是 jymaster <-> master（客户端叫 master，多数源声明 jymaster）。
const resolveQuality = (declared, requested) => {
	const list = (declared || []).map(String)
	if (!requested || requested === 'all') return null
	if (list.includes(requested)) return requested
	const standard = toStandardQuality(requested)
	const hit = list.find(quality => toStandardQuality(quality) === standard)
	return hit || null
}

// 阶梯探针：当前档位没有精确声明时，允许用“同族、且规格不低于当前档位”的
// 声明去探一次（例如源只声明 flac24bit，无损请求用它探 24bit 文件）。
// 跨族（hires -> flac24bit、master -> hires）一律不探，保证严格按列取链。
const probeQualityForStage = (declared, stage) => {
	const want = toStandardQuality(stage)
	const wantRank = rankOf(want)
	const wantFamily = familyOf(want)
	if (!wantFamily) return null
	let winner = null
	let winnerRank = Infinity
	for (const quality of (declared || []).map(String)) {
		const standard = toStandardQuality(quality)
		if (!wantFamily.has(standard)) continue
		const rank = rankOf(standard)
		if (rank < wantRank) continue
		if (rank < winnerRank) {
			winner = quality
			winnerRank = rank
		}
	}
	return winner
}

const familyOf = quality => {
	const standard = toStandardQuality(quality)
	if (LOSSY_FAMILY.has(standard)) return LOSSY_FAMILY
	if (FLAC_FAMILY.has(standard)) return FLAC_FAMILY
	if (HIRES_FAMILY.has(standard)) return HIRES_FAMILY
	if (MASTER_FAMILY.has(standard)) return MASTER_FAMILY
	if (ATMOS_QUALITIES.has(standard)) return ATMOS_QUALITIES
	if (SKY_FAMILY.has(standard)) return SKY_FAMILY
	if (VIVID_FAMILY.has(standard)) return VIVID_FAMILY
	return null
}

// Pick the closest quality the source actually declares, so a request for
// "flac24bit"/"hires" does not silently fall back to a low bitrate inside the source.
const bestQuality = (declared, requested) => {
	const resolved = resolveQuality(declared, requested)
	if (resolved) return resolved
	// 高音质档位没有声明时不冒充：交给 qualityLadder 在所有音源上试完，
	// 仍找不到对应档位后再逐级降级。
	if (HIGH_QUALITY.has(toStandardQuality(requested))) {
		// 高音质档位没有精确声明时，允许拿更高族的真实高解析声明做兜底
		// （flac24bit/hires/master），交付档位仍由实测规格封顶；纯 flac 声明
		// 不能冒充任何高解析档位（那会变成 16bit/44.1k 假母带）。
		const wantedRank = rankOf('flac24bit')
		const high = (declared || []).map(String)
			.filter(quality => rankOf(quality) >= wantedRank)
			.sort((a, b) => rankOf(b) - rankOf(a))
		return high[0] || null
	}
	const list = (declared || []).map(String)
	const lossless = ['flac', 'flac24bit', '24bit', 'hires']
	const wanted = toStandardQuality(requested)
	if (lossless.includes(wanted)) {
		return list.find(quality => lossless.includes(quality)) || list.find(quality => quality === '320k') || list[0] || requested
	}
	return list.find(quality => quality === '320k') || list[0] || requested
}

const musicInfoFor = (platform, item, quality) => {
	if (platform === 'kg') {
		const key = toStandardQuality(quality)
		// 保留客户端原名后，仍要给酷狗 hash 表回退到旧内部档位名，
		// 否则 jymaster/sky/vivid 可能拿不到对应文件。
		const fallback = {
			jymaster: ['master'],
			hires: ['flac24bit'],
			sky: ['atmos'],
			atmos_plus: ['atmos'],
			vivid: ['atmos_plus', 'atmos'],
		}[key]
		const hashes = item.hashes || {}
		const hash = hashes[key] || hashes[quality]
			|| (fallback || []).map(name => hashes[name]).find(Boolean)
			|| item.hash
		return Object.assign({}, item, { hash })
	}
	return item
}

const QUALITY_RANK = qualityMeta.QUALITY_RANK

// 音源侧审计使用的完整档位表（不是管理台测试下拉的顺序）。
// 管理台测试下拉与客户端五个入口一一对应：Master → Hi-Res →
// 无损(SQ) → 极高(HQ) → 标准(128K)。atmos_plus/atmos 是音源侧档位，
// 由后台审计覆盖，不混进客户端测试下拉。
const QUALITY_TIERS = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '128k']

// 展示名与参考项目 QUALITY_LABELS 对齐（Master / Atmos+ / Atmos / Hi-Res /
// FLAC / 320K / 128K），同时保留项目内已有的中文别名。
const QUALITY_LABELS = {
	'32k': '32K', '64k': '64K', '128k': '128K', '192k': '192K', '256k': '256K', '320k': '320K',
	flac: 'FLAC', flac24bit: '24bit FLAC', '24bit': '24bit FLAC',
	atmos: 'Atmos', atmos_plus: 'Atmos+', sky: '沉浸环绕', vivid: '全景声',
	hires: 'Hi-Res', master: 'Master', jymaster: 'Master',
}
const qualityLabel = quality => QUALITY_LABELS[quality] || String(quality || '未知')
// attempt.js 需要它判断 quality.floor 硬下限；之前只从本文件导入却没导出，
// 导致 `undefined < undefined` 恒为 false，用户设的最低音质完全失效。
const rankOf = quality => {
	const value = toStandardQuality(quality)
	return Object.prototype.hasOwnProperty.call(QUALITY_RANK, value) ? QUALITY_RANK[value] : -1
}
const SPATIAL_QUALITIES = new Set(['sky', 'vivid'])
const ATMOS_QUALITIES = new Set(['atmos', 'atmos_plus'])
const LOSSY_FAMILY = new Set(['32k', '64k', '128k', '192k', '256k', '320k'])
const FLAC_FAMILY = new Set(['flac', 'flac24bit', '24bit'])
const HIRES_FAMILY = new Set(['hires'])
const MASTER_FAMILY = new Set(['master', 'jymaster'])
const SKY_FAMILY = new Set(['sky'])
const VIVID_FAMILY = new Set(['vivid'])

// 某个实际档位能否在"当前阶梯档位"被接受。
// 只接受同族档位：flac24bit 可以替 flac 探链（最终回显仍按实测规格封顶），
// 但 hires 不能替 flac24bit、master 不能替 hires、普通 24bit 不能替空间音频。
// allowFallback 只在最后一档打开（跨族兜底）。
const acceptsForStage = (actual, requestedStage, allowFallback) => {
	if (!actual) return false
	const want = toStandardQuality(requestedStage)
	const have = toStandardQuality(actual)
	if (have === want) return true
	if (allowFallback) return true
	if (!want || rankOf(want) < 0) return false
	const family = familyOf(want)
	if (!family) return false
	return family.has(have)
}
// 与 hook.js 的同名判定保持同一套规则：空间音频是独立交付物，普通
// 24bit/hires 不能用数字 rank 冒充它；atmos 族只接受 atmos 别名。
// 供缓存命中与降级标记复用，避免"日志 success、客户端却是低档"。
const qualitySatisfies = (actual, requested) => {
	if (!actual || !requested) return false
	if (actual === requested) return true
	const want = toStandardQuality(requested)
	const have = toStandardQuality(actual)
	if (SPATIAL_QUALITIES.has(want) || SPATIAL_QUALITIES.has(requested)) return false
	if (want === 'atmos' || want === 'atmos_plus') return ATMOS_QUALITIES.has(have)
	return rankOf(have) >= rankOf(want)
}
// 交付档位要按 FLAC 实测规格回填，而不是音源自己声明的名字。音源把高规格
// 文件标成 hires/flac24bit 时，按声明回显会让客户端认为切档失败。这里只做
// “按实测规格抬档”：24bit 且 48kHz 以上回 hires。
// 母带的 176.4kHz 门槛不在这里放宽，仍由 flacResolutionError 把关。
const HIGH_TIER_REQUESTS = new Set(['hires', 'sky', 'vivid', 'jymaster', 'master', 'atmos', 'atmos_plus', 'flac24bit'])
// 只按 FLAC 头实测规格推断真实档位，不采信音源自己的声明。
// 这里返回的是“该文件至少能证明的规格档”，用于回显与缓存复用：
//   24bit/176.4kHz+ -> jymaster（母带）
//   24bit/48kHz+    -> hires（Hi-Res；96kHz 也算 Hi-Res）
//   24bit           -> flac24bit
//   其它完整 FLAC   -> flac
// 臻音要求 96kHz 的契约随档位下线一并移除，不能仅凭采样率把普通 24bit FLAC
// 当成空间音频。
const specTierOf = flacInfo => {
	const bits = Number(flacInfo.bitsPerSample) || 0
	const rate = Number(flacInfo.sampleRate) || 0
	if (bits >= 24 && rate >= 176400) return 'jymaster'
	if (bits >= 24 && rate >= 48000) return 'hires'
	if (bits >= 24) return 'flac24bit'
	return 'flac'
}
// 该文件是否真正满足某个档位的分辨率承诺。
const meetsResolution = (flacInfo, quality) => {
	const want = toStandardQuality(quality)
	const bits = Number(flacInfo && flacInfo.bitsPerSample) || 0
	const rate = Number(flacInfo && flacInfo.sampleRate) || 0
	const channels = Number(flacInfo && flacInfo.channels) || 0
	if (!flacInfo || !(flacInfo.flac === true || String(flacInfo.codec || '').toLowerCase() === 'flac')) return false
	if (ATMOS_QUALITIES.has(want) || want === 'sky' || want === 'vivid') return channels >= 6
	if (want === 'hires') return bits >= 24 && rate >= 48000
	if (want === 'jymaster' || want === 'master') return bits >= 24 && rate >= 176400
	if (want === 'flac24bit' || want === '24bit') return bits >= 24
	if (want === 'flac') return true
	return true
}
// 回显档位 = min(实测规格, 客户端点名档位)：绝不允许“点无损回母带”，也绝不
// 允许 16bit/44.1k 冒充 hires/master。实测不足以满足点名档位时，返回真实
// 规格档（例如 flac24bit / hires），由 hook 决定降级提示。
const deliveredTier = (declared, requested, flacInfo) => {
	if (!flacInfo || !(flacInfo.flac === true || String(flacInfo.codec || '').toLowerCase() === 'flac')) {
		const want = toStandardQuality(requested)
		if (HIGH_TIER_REQUESTS.has(want)) return '320k'
		return declared
	}
	const want = toStandardQuality(requested)
	if (!want || want === 'all') return specTierOf(flacInfo)
	if (ATMOS_QUALITIES.has(want) || want === 'sky' || want === 'vivid') {
		const channels = Number(flacInfo.channels) || 0
		if (channels >= 6) return want === 'vivid' || want === 'sky' ? want : want
		return specTierOf(flacInfo)
	}
	if (rankOf(want) < rankOf('flac')) return declared
	if (meetsResolution(flacInfo, want)) return want
	return specTierOf(flacInfo)
}

// 目标契约：交付档位是否真正满足客户端点名档位。空间音频/母带按实测档位
// 判定，不能用“更高 rank”把 2 声道 hires 当成 5.1，也不能把 24/96 当母带。
const qualityMeets = (delivered, requested) => {
	if (!requested || requested === 'all') return true
	if (!delivered) return false
	const want = toStandardQuality(requested)
	const have = toStandardQuality(delivered)
	if (want === 'sky' || want === 'vivid') return have === want
	if (want === 'jymaster') return have === 'jymaster' || have === 'master'
	if (want === 'atmos' || want === 'atmos_plus') return ATMOS_QUALITIES.has(have)
	return rankOf(have) >= rankOf(want)
}
const QUALITY_LADDER = ['32k', '64k', '128k', '192k', '256k', '320k', 'flac', 'flac24bit', 'hires', 'master']
const EXPECTED_MIN_KBPS = {
	'32k': 28, '64k': 56, '128k': 110, '192k': 176, '256k': 240, '320k': 300,
	flac: 400, flac24bit: 620, '24bit': 620, hires: 850, atmos: 400, sky: 400, atmos_plus: 400, vivid: 400, master: 850, jymaster: 850,
}
const LOSSLESS = new Set(['flac', 'flac24bit', '24bit', 'hires', 'atmos', 'atmos_plus', 'master', 'jymaster', 'sky', 'vivid'])

// Requested quality plus up to three lower tiers. 固定阶梯（而不是按 rank
// 机械取前四名），保证空间音频/母带请求先扫自己的列，再按分辨率逐级下降。
const LADDERS = {
	jymaster: ['master', 'hires', 'flac24bit', 'flac'],
	master: ['master', 'hires', 'flac24bit', 'flac'],
	hires: ['hires', 'flac24bit', 'flac', '320k'],
	flac24bit: ['flac24bit', 'flac', '320k', '256k'],
	'24bit': ['flac24bit', 'flac', '320k', '256k'],
	flac: ['flac', '320k', '256k', '192k'],
	atmos_plus: ['atmos_plus', 'atmos', 'flac24bit', 'flac'],
	atmos: ['atmos', 'atmos_plus', 'flac24bit', 'flac'],
	sky: ['sky', 'atmos_plus', 'atmos', 'flac24bit'],
	vivid: ['vivid', 'atmos_plus', 'atmos', 'flac24bit'],
	'320k': ['320k', '256k', '192k', '128k'],
	'256k': ['256k', '192k', '128k', '64k'],
	'192k': ['192k', '128k', '64k', '32k'],
	'128k': ['128k', '64k', '32k'],
	'64k': ['64k', '32k'],
	'32k': ['32k'],
}
const qualityLadder = requested => {
	const normalized = toStandardQuality(requested)
	const base = LADDERS[normalized] || [requested]
	return base
		.filter((item, index, arr) => item && arr.indexOf(item) === index)
		.slice(0, 4)
}

// Catches the "30 秒试听" case directly, but a high-bitrate MP3 served for a
// lossless request is still playable. Treat that as a downgrade, not a failure.
const qualityMismatch = (probeResult, quality, duration) => {
	const standard = toStandardQuality(quality)
	const type = String(probeResult.type || '').toLowerCase()
	const kbps = duration > 0 && probeResult.size ? Math.round(probeResult.size * 8 / duration / 1000) : 0
	// 有些源把真 FLAC 的 Content-Type 写成 audio/mpeg（酷狗/聆澜常见），
	// 不能只凭 MIME 就判成 MP3。URL 是 .flac、容器已嗅探为 FLAC，或已经
	// 读出 fLaC 魔数时，跳过 MP3 分支，后面交给 probeFlacDetails 校验
	// 实际位深/采样率。真的 MP3 即使挂 .flac 后缀，也会在 STREAMINFO
	// 校验时被拒绝。
	const knownFlac = probeResult.flac === true
		|| /^flac$/i.test(String(probeResult.container || ''))
		|| /\.flac(?:[?#]|$)/i.test(String(probeResult.url || ''))
	if (LOSSLESS.has(standard) && !knownFlac && (/audio\/mpeg/.test(type) || /\.mp3(\?|$)/i.test(String(probeResult.url || '')))) {
		// 普通无损请求允许高码率 MP3 作为降级结果；母带 / Hi-Res 也允许
		// “高码率 MP3”降级（例如 3114 kbps），但仍拒绝低码率 MP3 冒充，
		// 避免日志写 master、实际却播放 128k。24bit / 空间音频必须真正
		// 拿到对应容器，不接受 MP3 降级。
		// 只允许普通无损请求接受高码率 MP3 降级；Hi-Res / 母带 / 环绕
		// 一律不接受 MP3（高码率也不行），否则会出现“响应写母带、实际播 MP3”
		// 的假交付。
		if (standard === 'flac' && kbps >= 240) return null
		return kbps
			? `音质不符：声明 ${quality}，实际只有约 ${kbps} kbps MP3`
			: `音质不符：声明 ${quality}，实际返回 MP3`
	}
	if (LOSSLESS.has(standard) && probeResult.size && probeResult.size < 2 * 1024 * 1024) {
		return '音质不符：无损文件小于 2MB'
	}
	if (duration > 0 && probeResult.size) {
		const min = EXPECTED_MIN_KBPS[standard]
		// Lossless formats can vary a lot in bitrate; keep the generous 60%
		// truncation guard there. Lossy tiers are nominal bitrates, and a 128k
		// file must not be accepted as 192k/256k/320k just because it clears a
		// 60% threshold.
		const ratio = LOSSLESS.has(standard) ? 0.6 : 0.9
		if (min && kbps < min * ratio) return `疑似试听/截断：实测约 ${kbps} kbps，明显低于 ${quality}`
	}
	return null
}

// Hi-Res / 24bit / 母带 / 空间音频都是“分辨率承诺”，不是 FLAC 容器本身。
// 音源声明 hires 却给 16bit/44.1kHz 时必须判失败，让阶梯落到真实规格的档位；
// 只有实测分辨率达到当前阶梯档位才算交付。第三个参数是“当前阶梯档位”，
// 缺省时按 quality 自身判定（兼容旧调用）。
const flacResolutionError = (flacInfo, quality, stageQuality) => {
	if (!flacInfo) return null
	if (!flacInfo.flac) return `音质不符：声明 ${quality}，实际不是 FLAC 容器`
	const stage = toStandardQuality(stageQuality || quality)
	const want = toStandardQuality(quality)
	const channels = Number(flacInfo.channels) || 0
	if ((stage === 'atmos' || stage === 'atmos_plus' || stage === 'sky' || stage === 'vivid')
		&& channels > 0 && channels < 6) {
		return `音质不符：声明 ${quality}，实际 ${channels} 声道 FLAC`
	}
	const bits = Number(flacInfo.bitsPerSample) || 0
	const rate = Number(flacInfo.sampleRate) || 0
	const spec = specTierOf(flacInfo)
	const label = flacSpecLabel(flacInfo)
	if (stage === 'jymaster' || stage === 'master') {
		if (!(bits >= 24 && rate >= 176400)) return `音质不符：声明 ${quality}，实测 ${label} 未达母带（24bit/176.4kHz）`
		return null
	}
	if (stage === 'hires') {
		if (!(bits >= 24 && rate >= 48000)) return `音质不符：声明 ${quality}，实测 ${label} 未达 Hi-Res（24bit/48kHz）`
		return null
	}
	if (stage === 'flac24bit' || stage === '24bit') {
		if (!(bits >= 24)) return `音质不符：声明 ${quality}，实测 ${label} 未达 24bit`
		return null
	}
	// 普通无损只要求真 FLAC；atmos/space 已在上面按声道处理。
	if (rankOf(spec) < rankOf('flac')) return `音质不符：声明 ${quality}，实测 ${label} 未达无损`
	if (ATMOS_QUALITIES.has(want) && channels > 0 && channels < 6) {
		return `音质不符：声明 ${quality}，实际 ${channels} 声道 FLAC`
	}
	return null
}

// 实测规格的可读标签，例如 16bit/44.1kHz、24bit/96kHz/5.1。
// 只用于日志与审计，不参与交付判定。
const flacSpecLabel = flacInfo => {
	if (!flacInfo || !flacInfo.flac) return null
	const bits = Number(flacInfo.bitsPerSample) || 0
	const rate = Number(flacInfo.sampleRate) || 0
	const channels = Number(flacInfo.channels) || 0
	const khz = rate ? String(Math.round(rate / 100) / 10) : '?'
	const spatial = channels >= 6 ? '/5.1' : ''
	return `${bits || '?'}bit/${khz}kHz${spatial}`
}

// 跨档位复用缓存时的最低实测规格：同一首歌切换音质时，只有缓存文件真的够档
// 才直接复用，避免“切到母带却还是 128k MP3”这种假切档。
// hires 只要求是完整无损（16bit 也认），母带要求至少 24bit。
const MIN_REUSE_TIER = {
	'128k': '128k', '192k': '192k', '256k': '256k', '320k': '320k',
	flac: 'flac',
	hires: 'hires',
	jymaster: 'jymaster',
	master: 'jymaster',
	atmos: 'atmos',
	atmos_plus: 'atmos_plus',
	sky: 'sky',
	vivid: 'vivid',
}
const minReuseTierFor = requested => MIN_REUSE_TIER[toStandardQuality(requested)] || null

// 复用上限。MP3 档位只能复用同档 MP3：把 24bit 母带文件塞给 320k 请求会让
// 客户端把档位显示成母带（码率也对不上），既费带宽又不“所见即所得”。
// 无损及以上的请求都接受 FLAC 家族缓存，标签由 match.js 按点名档位回显。
const MAX_REUSE_TIER = {
	'128k': '128k', '192k': '192k', '256k': '256k', '320k': '320k',
}
const maxReuseTierFor = requested => MAX_REUSE_TIER[toStandardQuality(requested)] || null

module.exports = {
	QUALITY_FAMILIES,
	HIGH_QUALITY,
	QUALITY_TIERS,
	QUALITY_LABELS,
	qualityLabel,
	toStandardQuality,
	normalizeSourceQuality,
	normalizeSourceQualities,
	SOURCE_QUALITY_ALIASES,
	normalizeClientLevel,
	resolveQuality,
	bestQuality,
	musicInfoFor,
	QUALITY_RANK,
	rankOf,
	qualitySatisfies,
	qualityMeets,
	deliveredTier,
	specTierOf,
	meetsResolution,
	acceptsForStage,
	probeQualityForStage,
	familyOf,
	SPATIAL_QUALITIES,
	ATMOS_QUALITIES,
	QUALITY_LADDER,
	EXPECTED_MIN_KBPS,
	LOSSLESS,
	qualityLadder,
	RETIRED_QUALITIES,
	isRetiredQuality,
	CLIENT_QUALITIES,
	CLIENT_STAGE,
	clientStageOf,
	qualityMismatch,
	flacResolutionError,
	flacSpecLabel,
	minReuseTierFor,
	maxReuseTierFor,
	CLIENT_ALIASES,
}
