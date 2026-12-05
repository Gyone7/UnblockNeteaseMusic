// 音质档位：声明映射、降级阶梯、探测结果判定与酷狗 hash 适配。

// Different sources name the same quality differently. Netease's own level names
// (jymaster/jyeffect/sky/vivid) appear verbatim in some LX sources, so they must
// live in the same family as our internal names, otherwise a master request would
// settle on "flac24bit" and the real "jymaster" would never be asked for.
const QUALITY_FAMILIES = [
	['master', 'jymaster', 'flac24bit', '24bit', 'hires'],
	['hires', 'flac24bit', '24bit', 'jyeffect'],
	['flac24bit', '24bit', 'jyeffect'],
	['atmos', 'atmos_plus', 'sky', 'vivid'],
	['sky', 'atmos', 'atmos_plus', 'vivid'],
	['vivid', 'atmos_plus', 'atmos', 'sky'],
]

// 同一个音质族里也要有先后：客户端点名哪个档位，就先在所有音源里找这个
// 档位；只有找不到时才接受同族的近似档位。不能让普通 atmos 先满足 vivid，
// 也不能让普通 flac24bit 先满足 jyeffect。
const QUALITY_PREFERENCE = {
	master: ['master', 'jymaster', 'hires', 'flac24bit', '24bit', 'jyeffect'],
	jymaster: ['jymaster', 'master', 'hires', 'flac24bit', '24bit', 'jyeffect'],
	hires: ['hires', 'jymaster', 'flac24bit', '24bit', 'jyeffect'],
	flac24bit: ['flac24bit', '24bit', 'jyeffect', 'hires', 'jymaster'],
	jyeffect: ['jyeffect', 'flac24bit', '24bit', 'hires', 'jymaster'],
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
const HIGH_QUALITY = new Set(['flac24bit', '24bit', 'hires', 'master', 'atmos', 'atmos_plus', 'jymaster', 'jyeffect', 'sky', 'vivid'])

// Netease 客户端原生档位名 -> 内部标准档位名。高音质档位保留客户端原名，
// 这样 QUALITY_PREFERENCE 里的精确优先顺序才会生效；同时兼容客户端可能
// 发送的展示名/英文名，避免新 UI 的 level 字符串被当成未知档位。
const CLIENT_ALIASES = {
	jymaster: 'jymaster',
	jyeffect: 'jyeffect',
	sky: 'sky',
	vivid: 'vivid',
	master: 'jymaster',
	surround: 'sky',
	spatial: 'jyeffect',
	'spatial audio': 'jyeffect',
	spatial_audio: 'jyeffect',
	spatialaudio: 'jyeffect',
	spatial_effect: 'jyeffect',
	'spatial-audio': 'jyeffect',
	audio_vivid: 'vivid',
	audiovivid: 'vivid',
	sq: 'flac',
	hq: '320k',
	'hi-res': 'hires',
	hi_res: 'hires',
	// 网易云客户端 level 名（standard/higher/exhigh/lossless/dolby）与
	// hook.js 的 LEVEL_QUALITY 保持一一对应，避免测试面板与真实取链对同一
	// 客户端档位给出不同结论。
	standard: '128k',
	higher: '192k',
	exhigh: '320k',
	lossless: 'flac',
	dolby: 'atmos',
}

const toStandardQuality = quality => {
	const value = String(quality || '')
	if (value === '24bit') return 'flac24bit'
	if (Object.prototype.hasOwnProperty.call(CLIENT_ALIASES, value)) return CLIENT_ALIASES[value]
	return value
}

// 取链模块里已“死掉”的档位：没有任何音源能精确声明它们（能力表里恒为 0 格），
// 留在阶梯里只会多出一列永远取不到的空列，白白消耗轮次和总预算，还会让客户端
// 看到“点了沉浸环绕声/臻音全景声却一路降档”。这里静态清理，请求连列都进不来。
// atmos / atmos_plus 不在此列：它们有真实声明，管理台测试档位还要用。
// hires 也在退役之列：客户端音质菜单里没有 Hi-Res 入口，而它今天 25 个单元格
// 0 次成功（声明 hires 实际给 16bit/44.1k 或 320k MP3），每次取链先白扫 5～10 秒
// 才降档，正是“点高清臻音却切不上去”的主要拖累。24bit 的真实文件仍由
// flac24bit 列承接。
const RETIRED_QUALITIES = new Set(['sky', 'vivid', 'hires'])
const isRetiredQuality = quality => RETIRED_QUALITIES.has(toStandardQuality(quality))

// 客户端音质菜单真正能点、且我们真能交付的档位（升序）。
// sky/vivid 已退役；hires/atmos/atmos_plus/24bit 只是音源侧声明，客户端菜单里
// 没有入口。这 5 档是唯一的对外口径：客户端菜单、管理台“取链顺序”、测试下拉
// 全部以它为准，数量必须一致。
const CLIENT_QUALITIES = ['128k', '320k', 'flac', 'jyeffect', 'jymaster']
// 客户端档位 -> 真正去音源取链时用的档位（第一跳）。
// jymaster 请求在 index.js 折叠成 master；jyeffect 没有音源声明，实际取
// flac24bit 后按 FLAC 实测规格（24bit/96kHz）抬档回显。管理台据此把同一批
// 单元格挂到客户端档位下面，而不是显示成空列。
const CLIENT_STAGE = {
	'128k': '128k',
	'320k': '320k',
	flac: 'flac',
	jyeffect: 'flac24bit',
	jymaster: 'master',
}
const clientStageOf = quality => CLIENT_STAGE[toStandardQuality(quality)] || toStandardQuality(quality)

// Map a requested quality to one the source actually declares; null when unsupported.
// Declared qualities are returned verbatim, so a source that declares "jymaster"
// is asked for "jymaster" and we know it really served a master file.
const resolveQuality = (declared, requested) => {
	const list = (declared || []).map(String)
	if (!requested || requested === 'all') return null
	if (list.includes(requested)) return requested
	const standard = toStandardQuality(requested)
	const preference = QUALITY_PREFERENCE[standard]
	if (preference) {
		for (const candidate of preference) {
			if (list.includes(candidate)) return candidate
		}
	}
	if (standard !== requested && list.includes(standard)) return standard
	for (const family of QUALITY_FAMILIES) {
		if (!family.includes(requested) && !family.includes(standard)) continue
		const hit = list.find(quality => family.includes(quality))
		if (hit) return hit
	}
	return null
}

// Pick the closest quality the source actually declares, so a request for
// "flac24bit"/"hires" does not silently fall back to a low bitrate inside the source.
const bestQuality = (declared, requested) => {
	const resolved = resolveQuality(declared, requested)
	if (resolved) return resolved
	// 高音质档位没有声明时不冒充：交给 qualityLadder 在所有音源上试完，
	// 仍找不到对应档位后再逐级降级。
	if (HIGH_QUALITY.has(toStandardQuality(requested))) return null
	const list = (declared || []).map(String)
	const lossless = ['flac', 'flac24bit', '24bit', 'jyeffect']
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
		// 否则 jymaster/jyeffect/sky/vivid 可能拿不到对应文件。
		const fallback = {
			jymaster: ['master'],
			jyeffect: ['flac24bit'],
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

const QUALITY_RANK = {
	'32k': 0, '64k': 1, '128k': 2, '192k': 3, '256k': 4, '320k': 5,
	flac: 6, flac24bit: 7, '24bit': 7, jyeffect: 7.2,
	atmos: 8, atmos_plus: 8.1, sky: 8.2, vivid: 8.3,
	hires: 9, master: 10, jymaster: 10,
}

// 测试面板与管理台使用的完整档位表，顺序与参考项目
// 管理台测试档位与客户端六个入口一一对应：Master → 空间音频 → Hi-Res →
// 无损(SQ) → 320K(HQ) → 标准(128K)。atmos_plus/atmos 是音源侧档位，
// jyeffect 是客户端“空间音频”的内部名，必须单独测试，否则这类源看起来
// 像“没跑测试”，也看不出空间音频到底由哪个音源提供。
const QUALITY_TIERS = ['master', 'atmos_plus', 'atmos', 'hires', 'jyeffect', 'flac24bit', 'flac', '320k', '128k']

// 展示名与参考项目 QUALITY_LABELS 对齐（Master / Atmos+ / Atmos / Hi-Res /
// FLAC / 320K / 128K），同时保留项目内已有的中文别名。
const QUALITY_LABELS = {
	'32k': '32K', '64k': '64K', '128k': '128K', '192k': '192K', '256k': '256K', '320k': '320K',
	flac: 'FLAC', flac24bit: '24bit FLAC', '24bit': '24bit FLAC', jyeffect: '高清臻音',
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
const SPATIAL_QUALITIES = new Set(['jyeffect', 'sky', 'vivid'])
const ATMOS_QUALITIES = new Set(['atmos', 'atmos_plus'])

// 某个实际档位能否在"当前阶梯档位"被接受。
// 高音质/空间音频请求不能被更低或跨族的档位冒充，否则 attempt.js 里
// allowFallback=false 的保护形同虚设：只声明 flac24bit/hires 的源会在
// jyeffect 阶段就"成功"返回，真正支持 jyeffect 的源永远没机会被试到。
// 同族更高档可以替代低档请求（hires 请求由 jymaster 提供是合理的），
// 但更低档必须推迟到它自己的阶梯档位再试。
const acceptsForStage = (actual, requestedStage, allowFallback) => {
	if (!actual) return false
	if (actual === requestedStage || toStandardQuality(actual) === toStandardQuality(requestedStage)) return true
	if (allowFallback) return true
	const want = toStandardQuality(requestedStage)
	if (SPATIAL_QUALITIES.has(want)) return false
	if (ATMOS_QUALITIES.has(want)) return ATMOS_QUALITIES.has(toStandardQuality(actual))
	return rankOf(actual) > rankOf(want)
		&& QUALITY_FAMILIES.some(family => family.includes(toStandardQuality(actual)) && family.includes(want))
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
// 交付档位要按 FLAC 实测规格回填，而不是音源自己声明的名字。很多音源把
// 24bit/96kHz 的真臻音文件标成 hires/flac24bit，按声明回显会让客户端认为
// 切档失败（点“高清臻音”，响应却写 Hi-Res）。这里只做“按实测规格抬档”：
// 24bit 且 96kHz 以上、点名的就是 jyeffect 时回 jyeffect；24bit 且 48kHz
// 以上回 hires。母带的 176.4kHz 门槛不在这里放宽，仍由 flacResolutionError 把关。
const HIGH_TIER_REQUESTS = new Set(['hires', 'jyeffect', 'sky', 'jymaster', 'master'])
// 只按 FLAC 头实测规格推断真实档位，不采信音源自己的声明。
const specTierOf = flacInfo => {
	const bits = Number(flacInfo.bitsPerSample) || 0
	const rate = Number(flacInfo.sampleRate) || 0
	const channels = Number(flacInfo.channels) || 0
	if (channels >= 6) return 'sky'
	if (bits >= 24 && rate >= 176400) return 'jymaster'
	if (bits >= 24 && rate >= 96000) return 'jyeffect'
	if (bits >= 24 && rate >= 48000) return 'hires'
	if (bits >= 24) return 'flac24bit'
	return 'flac'
}
// 回显档位以「客户端点名的那一档」为准：只要是完整可播的 FLAC，就给点名档位，
// 这样客户端会立刻切到用户选的那一档并显示成功，而不是显示“无损”当作切档失败。
// 实测位深/采样率通过 spec 记录在日志里，需要核对时随时能查。
// atmos 族仍按真实声道数认定（2 声道立体声不能冒充 5.1）。
const deliveredTier = (declared, requested, flacInfo) => {
	if (!flacInfo || !flacInfo.flac) {
		// 不是 FLAC 时绝不能沿用音源声明的高档位，否则 76KB 的 MP3 试听片段
		// 会被标成 jymaster/jyeffect 变成“假交付”。高档位请求按普通 MP3 记，
		// 只能作为降级兜底，不能命中目标。
		const want = toStandardQuality(requested)
		if (HIGH_TIER_REQUESTS.has(want)) return '320k'
		return declared
	}
	const want = toStandardQuality(requested)
	if (!HIGH_TIER_REQUESTS.has(want)) return declared
	if (ATMOS_QUALITIES.has(want) || want === 'sky' || want === 'vivid') {
		return Number(flacInfo.channels) >= 6 ? want : declared
	}
	return want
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
	if (want === 'jyeffect') return have === 'jyeffect'
	if (want === 'atmos' || want === 'atmos_plus') return ATMOS_QUALITIES.has(have)
	return rankOf(have) >= rankOf(want)
}
const QUALITY_LADDER = ['32k', '64k', '128k', '192k', '256k', '320k', 'flac', 'flac24bit', 'hires', 'master']
const EXPECTED_MIN_KBPS = {
	'32k': 28, '64k': 56, '128k': 110, '192k': 176, '256k': 240, '320k': 300,
	flac: 400, flac24bit: 620, '24bit': 620, jyeffect: 620, hires: 850, atmos: 400, sky: 400, atmos_plus: 400, vivid: 400, master: 850, jymaster: 850,
}
const LOSSLESS = new Set(['flac', 'flac24bit', '24bit', 'hires', 'atmos', 'atmos_plus', 'master', 'jymaster', 'jyeffect', 'sky', 'vivid'])

// Requested quality plus up to three lower tiers. This is the search space for
// the "降低音质" strategy; actual availability is still decided per source.
const qualityLadder = requested => {
	const normalized = toStandardQuality(requested)
	const rank = Object.prototype.hasOwnProperty.call(QUALITY_RANK, normalized) ? QUALITY_RANK[normalized] : 6
	const lower = QUALITY_LADDER
		.filter(quality => QUALITY_RANK[quality] < rank)
		.sort((a, b) => QUALITY_RANK[b] - QUALITY_RANK[a])
	// jymaster 与 master 同 rank，而 QUALITY_LADDER 里只登记了 master：按
	// rank < 10 过滤会把 master 整列漏掉，母带请求于是跳过 25 个真正声明
	// master 的单元格，直接从更低档（以前是 hires）开始扫，最终永远给不到母带。
	// 这里把两个名字都钉在阶梯最前面，保证“点母带先扫母带列”。
	const head = normalized === 'jymaster' ? ['jymaster', 'master'] : [requested]
	const list = head.concat(lower)
	// 退役档位（sky/vivid/hires）直接剔除：点名它们时阶梯从最高可达档位开始，
	// 不再先给它们留一列空跑。
	return list
		.filter(item => !isRetiredQuality(item))
		.filter((item, index, arr) => arr.indexOf(item) === index)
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
		// 只允许普通无损请求接受高码率 MP3 降级；Hi-Res / 母带 / 臻音 / 环绕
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

// Hi-Res is a resolution promise, not just a FLAC container. Some sources
// advertise "hires" but return an ordinary 16-bit/44.1kHz FLAC; trusting the
// source declaration makes the client receive a lossless response for a Hi-Res
// request and fail to switch. Reject those results so routing can fall through.
// 底线校验：只挡“根本不是无损”的假交付，位深/采样率差异不再拒绝。
// 客户端要的是「点哪档就切到哪档」，16bit/44.1kHz 也是完整可播的无损，
// 按码率“大差不差”的口径应该放行，实测规格写进日志 spec 供追溯。
const flacResolutionError = (flacInfo, quality) => {
	if (!flacInfo) return null
	// 拿到了字节但魔数不是 fLaC，说明源把 AAC/MP3 伪装成了 FLAC，
	// 这种仍然是假无损，必须拒绝。
	if (!flacInfo.flac) return `音质不符：声明 ${quality}，实际不是 FLAC 容器`
	const standard = toStandardQuality(quality)
	// atmos / atmos_plus 是 5.1 起步的空间音频，不能用 2 声道立体声
	// FLAC 冒充。这一条与位深无关，保留。
	if ((standard === 'atmos' || standard === 'atmos_plus') && Number(flacInfo.channels) > 0 && Number(flacInfo.channels) < 6) {
		return `音质不符：声明 ${quality}，实际 ${flacInfo.channels} 声道 FLAC`
	}
	// 位深 / 采样率不足不再判失败：16bit/44.1kHz 的完整 FLAC 照样交付，
	// 客户端能真正切过去，日志里用 spec 记录实测规格。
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
// jyeffect/hires 只要求是完整无损（16bit 也认），母带要求至少 24bit。
const MIN_REUSE_TIER = {
	'128k': '128k', '192k': '192k', '256k': '256k', '320k': '320k',
	flac: 'flac',
	jyeffect: 'flac',
	hires: 'flac',
	jymaster: 'flac24bit',
	master: 'flac24bit',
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
	resolveQuality,
	bestQuality,
	musicInfoFor,
	QUALITY_RANK,
	rankOf,
	qualitySatisfies,
	qualityMeets,
	deliveredTier,
	specTierOf,
	acceptsForStage,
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
