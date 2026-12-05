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
const HIGH_TIER_REQUESTS = new Set(['hires', 'jyeffect', 'sky'])
const deliveredTier = (declared, requested, flacInfo) => {
	if (!flacInfo || !flacInfo.flac) return declared
	const want = toStandardQuality(requested)
	if (!HIGH_TIER_REQUESTS.has(want)) return declared
	// 沉浸环绕声只按真实声道数认定：atmos/atmos_plus 给 6 声道时就是 5.1，
	// 按客户端档位记 sky；2 声道的一律不认。
	if (want === 'sky' && (Number(flacInfo.channels) || 0) >= 6) return 'sky'
	const bits = Number(flacInfo.bitsPerSample) || 0
	const rate = Number(flacInfo.sampleRate) || 0
	if (bits < 24) return declared
	if (want === 'jyeffect' && rate >= 96000 && toStandardQuality(declared) !== 'jyeffect') return 'jyeffect'
	if (rate >= 48000 && rankOf(declared) < rankOf('hires')) return 'hires'
	return declared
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
	const list = [requested].concat(lower)
	return list.filter((item, index) => list.indexOf(item) === index).slice(0, 4)
}

// Catches the "30 秒试听" case directly, but a high-bitrate MP3 served for a
// lossless request is still playable. Treat that as a downgrade, not a failure.
const qualityMismatch = (probeResult, quality, duration) => {
	const standard = toStandardQuality(quality)
	const type = String(probeResult.type || '').toLowerCase()
	const kbps = duration > 0 && probeResult.size ? Math.round(probeResult.size * 8 / duration / 1000) : 0
	if (LOSSLESS.has(standard) && (/audio\/mpeg/.test(type) || /\.mp3(\?|$)/i.test(String(probeResult.url || '')))) {
		// 普通无损请求允许高码率 MP3 作为降级结果；母带 / Hi-Res 也允许
		// “高码率 MP3”降级（例如 3114 kbps），但仍拒绝低码率 MP3 冒充，
		// 避免日志写 master、实际却播放 128k。24bit / 空间音频必须真正
		// 拿到对应容器，不接受 MP3 降级。
		if (standard === 'flac' && kbps >= 240) return null
		const highBitrate = (standard === 'master' || standard === 'jymaster' || standard === 'hires')
		if (highBitrate && kbps >= 1000) return null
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
const flacResolutionError = (flacInfo, quality) => {
	if (!flacInfo) return null
	// probeFlacDetails 只在 URL/响应看起来是 FLAC 时才调用。拿到了字节
	// 但魔数不是 fLaC，说明源把 AAC/MP3 伪装成了 FLAC，不能按声明音质放行。
	if (!flacInfo.flac) return `音质不符：声明 ${quality}，实际不是 FLAC 容器`
	const standard = toStandardQuality(quality)
	const bits = Number(flacInfo.bitsPerSample)
	const rate = Number(flacInfo.sampleRate)
	if (!bits || !rate) return null
	if (standard === 'hires' && (bits < 24 || rate < 48000)) {
		return `音质不符：声明 ${quality}，实际 ${bits}bit/${rate}Hz FLAC`
	}
	if (standard === 'flac24bit' && bits < 24) {
		return `音质不符：声明 ${quality}，实际 ${bits}bit/${rate}Hz FLAC`
	}
	// 母带是 24bit/176.4kHz 以上的承诺，普通 24bit/96kHz 只能算 hires。
	// 否则音源声明 master 时，24/96 文件会被记成精确命中，客户端显示"母带"
	// 但实际只是 Hi-Res。
	if ((standard === 'master' || standard === 'jymaster') && (bits < 24 || rate < 176400)) {
		return `音质不符：声明 ${quality}，实际 ${bits}bit/${rate}Hz FLAC`
	}
	// 空间音频无法仅凭 FLAC 头完全确认，但至少不能把 16bit/44.1kHz 的
	// 普通无损当成臻音交付。
	if (standard === 'jyeffect' && (bits < 24 || rate < 48000)) {
		return `音质不符：声明 ${quality}，实际 ${bits}bit/${rate}Hz FLAC`
	}
	return null
}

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
	deliveredTier,
	acceptsForStage,
	SPATIAL_QUALITIES,
	ATMOS_QUALITIES,
	QUALITY_LADDER,
	EXPECTED_MIN_KBPS,
	LOSSLESS,
	qualityLadder,
	qualityMismatch,
	flacResolutionError,
	CLIENT_ALIASES,
}
