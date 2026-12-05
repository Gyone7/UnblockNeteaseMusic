// 音源测试的“实际音质”核对：把各平台搜索/明细接口返回的声明大小，
// 与实测 Content-Length 按参考项目 lx-lxwalnut-music-mobile 的
// matchQualityBySize 规则比对，得到“确认/疑似/无法匹配”的结论。
// 路由取链逻辑不在这里，测试模块之外不会调用本文件的 enrich/match。
const request = require('../request')
const { toStandardQuality, rankOf, QUALITY_TIERS } = require('../provider/lx/quality')
const { formatSize, parseSizeToMB, typeEntry } = require('../provider/lx/size')

const SIZE_ERROR_MB = 0
const NON_AUDIO_MAX_SIZE_MB = 0.01
const KW_ANTI_THEFT_MAX_SIZE_MB = 0.2

const roundMB = value => Math.round((Number(value) || 0) * 100) / 100

// 把 item.types / item._types 归一成 quality -> { mb, size, hash }。
// 两种形态都兼容：参考项目用 { size: '31.63 MB' }，新搜索结果还会带 mb/bytes。
const qualitySizesOf = item => {
	const sizes = {}
	const remember = (quality, info) => {
		if (!quality || !info) return
		const mb = Number(info.mb) > 0 ? Number(info.mb) : parseSizeToMB(info.size)
		if (!(mb > 0)) return
		sizes[quality] = {
			mb,
			size: info.size || formatSize(info.bytes || mb * 1024 * 1024),
			hash: info.hash || null,
		}
	}
	const _types = (item && item._types) || {}
	Object.keys(_types).forEach(quality => remember(quality, _types[quality]))
	const types = (item && item.types) || []
	if (Array.isArray(types)) {
		types.forEach(info => {
			if (info) remember(info.type || info.quality, info)
		})
	}
	return sizes
}

// 参考项目 classify.ts matchQualityBySize 的等价实现：
// 先找误差 <= errorMB 的精确命中；唯一命中即确认。多个命中时返回列表，
// 没有精确命中则在 0.5–2 倍比值内找最接近的档位，作为“疑似”。
const matchQualityBySize = (actualSizeRounded, sizes, errorMB = SIZE_ERROR_MB) => {
	const numeric = {}
	Object.keys(sizes || {}).forEach(quality => {
		const value = sizes[quality]
		const mb = typeof value === 'number' ? value : Number(value && value.mb)
		if (mb > 0) numeric[quality] = mb
	})
	const actual = roundMB(actualSizeRounded)
	const matchedQualities = []
	Object.keys(numeric).forEach(quality => {
		if (Math.abs(actual - roundMB(numeric[quality])) <= errorMB) matchedQualities.push(quality)
	})
	const matchedQuality = matchedQualities.length === 1 ? matchedQualities[0] : null
	if (matchedQuality) return { matchedQualities, matchedQuality, closestQuality: null }
	let closestQuality = null
	let smallestRatioDiff = Infinity
	Object.keys(numeric).forEach(quality => {
		const expected = numeric[quality]
		if (!(expected > 0) || actual <= 0) return
		const ratio = actual / expected
		if (ratio < 0.5 || ratio > 2) return
		const diff = Math.abs(ratio - 1)
		if (diff < smallestRatioDiff) {
			smallestRatioDiff = diff
			closestQuality = quality
		}
	})
	return { matchedQualities, matchedQuality: null, closestQuality }
}

// 实测大小 -> 实际档位结论。返回 null 表示没有可比对的元数据，
// 调用方应回落到原来的码率/容器校验。
const auditBySize = (probe, quality, sizes) => {
	if (!probe || !probe.size || !(Number(probe.size) > 0)) return null
	const map = sizes || {}
	if (!Object.keys(map).length) return null
	const standard = toStandardQuality(quality)
	const actualSize = roundMB(Number(probe.size) / 1024 / 1024)
	const match = matchQualityBySize(actualSize, map)
	const expectedSize = map[quality] ? roundMB(map[quality].mb) : null
	const base = { verified: true, actualSize, expectedSize, bucket: 'error', degraded: false, ok: false, actualQuality: null }
	const wanted = standard
	if (match.matchedQualities.length) {
		// 同 rank 视为一致（master 与 jymaster、24bit 与 flac24bit）。
		const same = match.matchedQualities.find(candidate => rankOf(candidate) === rankOf(wanted))
		if (same) {
			return Object.assign(base, {
				ok: true, bucket: 'pass', actualQuality: same,
				reason: null, note: null, expectedSize: map[same] ? roundMB(map[same].mb) : expectedSize,
			})
		}
		const actual = match.matchedQualities
			.map(candidate => ({ candidate, rank: rankOf(candidate) }))
			.sort((a, b) => b.rank - a.rank)[0].candidate
		const actualRank = rankOf(actual)
		if (actualRank < rankOf(wanted)) {
			return Object.assign(base, {
				ok: true, degraded: true, bucket: 'downgrade', actualQuality: actual,
				reason: `降级：请求 ${quality}，实际 ${actual}（大小 ${actualSize}MB）`,
				expectedSize: map[actual] ? roundMB(map[actual].mb) : expectedSize,
			})
		}
		return Object.assign(base, {
			ok: true, bucket: 'pass', actualQuality: actual,
			reason: null, note: `实际 ${actual}，高于请求的 ${quality}`,
			expectedSize: map[actual] ? roundMB(map[actual].mb) : expectedSize,
		})
	}
	if (match.closestQuality) {
		const actual = match.closestQuality
		const actualRank = rankOf(actual)
		return Object.assign(base, {
			ok: actualRank >= rankOf(wanted),
			degraded: actualRank < rankOf(wanted),
			bucket: actualRank < rankOf(wanted) ? 'downgrade' : 'pass',
			actualQuality: actual,
			reason: actualRank < rankOf(wanted)
				? `疑似降级：请求 ${quality}，实测更接近 ${actual}（大小 ${actualSize}MB，预期 ${map[actual] ? roundMB(map[actual].mb) : '?'}MB）`
				: null,
			note: actualRank >= rankOf(wanted)
				? `实测更接近 ${actual}，高于请求的 ${quality}`
				: null,
			expectedSize: map[actual] ? roundMB(map[actual].mb) : expectedSize,
		})
	}
	const expectedText = QUALITY_TIERS
		.filter(tier => map[tier])
		.map(tier => `${tier}=${roundMB(map[tier].mb)}MB`)
		.join('、')
	return Object.assign(base, {
		ok: false, bucket: 'error',
		reason: `无法匹配任何档位：实测 ${actualSize}MB（已验证档位：${expectedText || '无'}）`,
	})
}

const timeoutError = label => new Error(`${label}超时`)
const runWithTimeout = async (promise, ms, label) => {
	let timer = null
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(timeoutError(label)), Math.max(1, Number(ms) || 8000))
	})
	try {
		return await Promise.race([promise, timeout])
	}
	finally {
		clearTimeout(timer)
	}
}

// ---------------- 酷狗 ----------------
const KG_QUALITY_MAP = {
	128: '128k',
	320: '320k',
	flac: 'flac',
	high: 'hires',
	viper_clear: 'master',
	viper_atmos: 'atmos',
	viper_atmos_plus: 'atmos_plus',
}

const kgQuality = async (hash, timeoutMs) => {
	if (!hash) return null
	const url = 'https://gateway.kugou.com/goodsmstore/v1/get_res_privilege'
		+ '?appid=1005&clientver=20049&clienttime=' + Date.now() + '&mid=NeZha'
	const body = {
		behavior: 'play',
		clientver: '20049',
		resource: [{ id: 0, type: 'audio', hash }],
		area_code: '1',
		quality: '128',
		qualities: ['128', '320', 'flac', 'high', 'dolby', 'viper_atmos', 'viper_tape', 'viper_clear'],
	}
	const pending = request('POST', url, {
		'content-type': 'application/json',
		'user-agent': 'AndroidClient1005',
	}, JSON.stringify(body))
	const response = await runWithTimeout(pending, timeoutMs, '酷狗音质明细')
	const json = await response.json()
	if (!json || json.error_code !== 0) throw new Error('酷狗音质明细返回异常')
	const song = (json.data && json.data[0]) || null
	if (!song || !Array.isArray(song.relate_goods)) return null
	const types = []
	const _types = {}
	const hashes = {}
	song.relate_goods.forEach(good => {
		if (!good || !good.info) return
		const quality = KG_QUALITY_MAP[good.quality]
		const entry = typeEntry(Number(good.info.filesize))
		if (!quality || !entry) return
		const item = Object.assign({}, entry, { hash: good.hash || null })
		types.push(Object.assign({ type: quality }, item))
		_types[quality] = item
		if (good.hash) hashes[quality] = good.hash
	})
	return { types, _types, hashes }
}

// ---------------- 网易云 ----------------
const WY_QUALITY_MAP = [
	['l', '128k'], ['m', '128k'], ['h', '320k'],
	['sq', 'flac'], ['hr', 'hires'], ['jm', 'master'], ['je', 'atmos'],
]

const wyQuality = async songId => {
	if (!songId) return null
	const url = 'https://music.163.com/api/song/music/detail/get?songId=' + encodeURIComponent(songId)
	const pending = request('GET', url, { referer: 'https://music.163.com/' })
	const json = await runWithTimeout(pending, 8000, '网易云音质明细').then(response => response.json())
	if (!json || (json.code != null && Number(json.code) !== 200)) throw new Error('网易云音质明细返回异常')
	const data = json.data || {}
	const types = []
	const _types = {}
	WY_QUALITY_MAP.forEach(([key, quality]) => {
		if (_types[quality]) return
		const entry = typeEntry(Number(data[key] && data[key].size))
		if (!entry) return
		types.push(Object.assign({ type: quality }, entry))
		_types[quality] = entry
	})
	if (!types.length) return null
	return { types, _types }
}

// 测试开始前补齐“声明大小”。kw/mg/tx 在搜索结果里已经带上，
// 这里只补 kg / wy 这两个必须额外查一次的来源；失败不影响测试，
// 只会退回码率校验并给出 _qualityError 供界面提示。
const enrich = async (platform, item, timeoutMs = 8000) => {
	item = item || {}
	if (Object.keys(qualitySizesOf(item)).length) return item
	try {
		if (platform === 'kg') {
			const extra = await kgQuality(item.hash || (item.hashes && item.hashes['128k']), timeoutMs)
			if (!extra) return Object.assign({}, item, { _qualityError: '酷狗未返回音质明细' })
			return Object.assign({}, item, {
				types: extra.types,
				_types: extra._types,
				hashes: Object.assign({}, item.hashes || {}, extra.hashes),
			})
		}
		if (platform === 'wy') {
			const extra = await wyQuality(item.songmid || item.id)
			if (!extra) return Object.assign({}, item, { _qualityError: '网易云未返回音质明细' })
			return Object.assign({}, item, { types: extra.types, _types: extra._types })
		}
	}
	catch (error) {
		return Object.assign({}, item, { _qualityError: (error && error.message) || '音质明细获取失败' })
	}
	return item
}

module.exports = {
	QUALITY_TIERS,
	SIZE_ERROR_MB,
	NON_AUDIO_MAX_SIZE_MB,
	KW_ANTI_THEFT_MAX_SIZE_MB,
	roundMB,
	qualitySizesOf,
	matchQualityBySize,
	auditBySize,
	enrich,
	// 单测用，不参与运行流程。
	__testing: { kgQuality, wyQuality, KG_QUALITY_MAP, WY_QUALITY_MAP },
}
