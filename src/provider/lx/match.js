// 搜索结果与网易元数据的匹配打分：标题 / 歌手 / 专辑 / 时长 / 版本类型。
// 纯函数，不依赖运行时或网络，便于单独测试。
//
// 严格匹配的核心原则：目标是什么版本，就只交付什么版本。
// 目标原版（录音室版）时，任何带 Live/现场/翻唱/伴奏/Remix/片段 标记的候选都
// 直接拒绝；目标本身是 Live 时，也只接受 Live 候选，不能被录音室版顶替。

const normalize = value =>
	String(value == null ? '' : value)
		.toLowerCase()
		.replace(/[\s'.,，&"、()（）`~\-<>|/\]\[!！:：·]/g, '')

// Search results decorate titles far more than Netease does
// ("Song (电视剧主题曲)" / "Song【片段】"). Strip bracketed qualifiers for the
// title comparison pass; dangerous version qualifiers are checked separately
// before scoring so stripping never lets a Live/Cover title slip through.
const stripQualifiers = value =>
	String(value == null ? '' : value)
		.replace(/（[^（）]*）/g, ' ')
		.replace(/\([^()]*\)/g, ' ')
		.replace(/【[^【】]*】/g, ' ')
		.replace(/\[[^\[\]]*\]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()

const nameForms = value => {
	const raw = normalize(value)
	const stripped = normalize(stripQualifiers(value))
	return raw === stripped ? [raw] : [raw, stripped].filter(Boolean)
}

const singerOf = info => (info.artists || []).map(artist => artist && artist.name).filter(Boolean).join('、')

// "Janet Jackson、Nelly" and "Janet Jackson feat. Nelly" are the same act.
const singerTokens = value => String(value == null ? '' : value)
	.split(/[、,，/&|]|\bfeat\b|\bft\b|\bwith\b/i)
	.map(token => normalize(token))
	.filter(Boolean)

// Album names get decorated with the same generic words across editions
// ("The One 演唱会" / "周杰伦 2002 The One 演唱会"). Only neutral noise is
// removed here; live/cover markers are inspected by variantProfile first.
const ALBUM_NOISE = /(演唱会|音乐会|现场|巡演|巡回|世界巡回|世界巡演|完整版|珍藏版|纪念版|live|concert|tour)/g
const normalizeAlbum = value => normalize(value).replace(ALBUM_NOISE, '')

// ---- 版本类型识别 ----
// 每个候选必须与目标拥有完全相同的版本类型集合：
// - 目标原版（所有标记都 false）只接受原版候选；
// - 目标 Live 只接受 Live 候选；
// - Live 候选不能带翻唱/伴奏/Remix/片段等额外标记。
const VARIANT_PATTERNS = {
	live: /(?:现场|現場|演唱会|演唱會|巡演|巡迴|巡回|音乐会|音樂會|歌友会|不插电|unplugged|concert|\btour\b|(?<![a-z])live(?![a-z]))/i,
	cover: /(?:翻唱|翻自|翻录|翻錄|改编|改編|(?<![a-z])cover(?![a-z])|(?<![a-z])remake(?![a-z]))/i,
	instrumental: /(?:伴奏|ktv|纯音乐|純音樂|器乐|樂器|演奏|钢琴|鋼琴|吉他|小提琴|大提琴|二胡|古筝|古箏|音乐盒|音樂盒|八音盒|消音|(?<![a-z])(?:inst|instrumental|piano|guitar|violin|cello)(?![a-z]))/i,
	remix: /(?:混音|电音|電音|(?<![a-z])dj(?:版)?(?![a-z])|(?<![a-z])remix(?![a-z])|加速|慢速|降速|变速|變速|升调|升調|降调|降調|speed\s*up|nightcore|3d(?:\s*audio)?|3d环绕|环绕|環繞|全景|空间版|空間版|single\s*version|radio\s*edit)/i,
	short: /(?:片段|试听|試聽|铃声|鈴聲|剪辑|剪輯|截取|高潮版|(?:15|30)秒|(?<![a-z])(?:demo|snippet|preview)(?![a-z]))/i,
	alt: /(?:(?:女声|女聲|男声|男聲|女生|男生|童声|童聲|抖音|网红|網紅|烟嗓|煙嗓|治愈|治癒|合唱|对唱|對唱|戏腔|戲腔)版|(?:粤语|粵語|国语|國語|英文|日语|日語|韩语|韓語|闽南语|閩南語|方言)(?:版|版本)?|[（(]\s*(?:国|粤|粵|英|日|韩|韓|闽)\s*[）)]|清唱|清唱版|阿卡贝拉|a\s*cappella|acapella|重生版|重录版|重錄版|新版)/i,
}
const VARIANT_KEYS = Object.keys(VARIANT_PATTERNS)
const VARIANT_LABELS = {
	live: '现场',
	cover: '翻唱',
	instrumental: '伴奏/纯音乐',
	remix: '混音/DJ',
	short: '片段/试听',
	alt: '其他版本',
}

const variantProfile = values => {
	const list = Array.isArray(values) ? values : [values]
	const text = list
		.map(value => String(value == null ? '' : value))
		.filter(Boolean)
		.join(' ')
		.toLowerCase()
	const profile = {}
	for (const key of VARIANT_KEYS) profile[key] = VARIANT_PATTERNS[key].test(text)
	return profile
}

const profileLabels = profile => {
	const labels = VARIANT_KEYS.filter(key => profile && profile[key]).map(key => VARIANT_LABELS[key])
	return labels.length ? labels.join('+') : '原版'
}

const targetProfileOf = info => variantProfile([
	info && info.name,
	info && info.album && info.album.name,
	singerOf(info || {}),
])
const itemProfileOf = item => variantProfile([
	item && item.name,
	item && item.albumName,
	item && item.singer,
])

const variantCompatible = (item, info) => {
	const target = targetProfileOf(info)
	const candidate = itemProfileOf(item)
	for (const key of VARIANT_KEYS) {
		if (Boolean(target[key]) !== Boolean(candidate[key])) {
			return {
				ok: false,
				target,
				candidate,
				reason: `版本类型不一致（目标：${profileLabels(target)}；候选：${profileLabels(candidate)}）`,
			}
		}
	}
	return { ok: true, target, candidate, reason: null }
}

// Backwards-compatible boolean helper.
const noiseVariant = (item, info) => !variantCompatible(item, info).ok

const targetNames = info => {
	const names = []
	const add = value => {
		const text = String(value == null ? '' : value).trim()
		if (text && !names.includes(text)) names.push(text)
	}
	add(info && info.name)
	const alias = info && info.alias
	if (Array.isArray(alias)) alias.forEach(add)
	else add(alias)
	return names
}

const bestNameScore = (item, info) => {
	const rawSource = normalize(item && item.name)
	if (!rawSource) return -1
	const sourceRaw = nameForms(item.name)[0] || rawSource
	const sourceStripped = normalize(stripQualifiers(item.name))
	const sources = Array.from(new Set([sourceRaw, sourceStripped].filter(Boolean)))
	let best = -1
	targetNames(info).forEach((targetName, index) => {
		const main = index === 0
		const rawTarget = normalize(targetName)
		if (!rawTarget) return
		if (rawTarget === rawSource) {
			best = Math.max(best, main ? 7 : 6)
			return
		}
		const strippedTarget = normalize(stripQualifiers(targetName))
		const targets = Array.from(new Set([rawTarget, strippedTarget].filter(Boolean)))
		for (const target of targets) {
			for (const source of sources) {
				if (!target || !source) continue
				if (target === source) best = Math.max(best, 5)
				else if (target.includes(source) || source.includes(target)) best = Math.max(best, 2)
			}
		}
	})
	return best
}

// Stage names like "G.E.M. 邓紫棋" vs "邓紫棋" are the same artist. Allow a
// containment only when the extra part is pure ASCII stage name/romanization;
// "周杰伦翻唱" / "周杰伦粉丝团" (extra Chinese) must not match "周杰伦".
const aliasContainment = (short, long) => {
	if (!short || !long || short.length < 2 || short.length >= long.length) return false
	if (!long.includes(short)) return false
	const rest = long.split(short).join('')
	return Boolean(rest) && /^[a-z0-9]+$/.test(rest)
}

const tokenMatches = (target, source) => {
	if (!target || !source) return false
	return target === source || aliasContainment(target, source) || aliasContainment(source, target)
}

// Candidate artists must stay within the target artist set. A duet/remake
// credit added to a solo target ("陈奕迅、新乐府民乐气氛组") is a different
// release; a subset like "邓紫棋" for "G.E.M. 邓紫棋" remains acceptable.
const artistCompatible = (item, info) => {
	const targets = singerTokens(singerOf(info || {}))
	const sources = singerTokens(item && item.singer)
	if (!targets.length || !sources.length) return false
	return sources.every(source => targets.some(target => tokenMatches(target, source)))
}

const bestSingerScore = (item, info) => {
	const targets = singerTokens(singerOf(info || {}))
	const sources = singerTokens(item && item.singer)
	if (!targets.length || !sources.length || !artistCompatible(item, info)) return 0
	if (targets.slice().sort().join('\u0000') === sources.slice().sort().join('\u0000')) return 5
	return 4
}

// Score a search result against the Netease metadata; higher is better.
// A negative title score means "different song" and is discarded outright.
const score = (item, info) => {
	const nameScore = bestNameScore(item, info)
	if (nameScore < 5) return -1
	const singerScore = bestSingerScore(item, info)
	const album = normalizeAlbum(info && info.album && info.album.name)
	const interval = (info && info.duration || 0) / 1000
	const itemAlbum = normalizeAlbum(item && item.albumName)

	let value = nameScore + singerScore
	if (album) {
		// Same name + same singer usually means different versions of the same song
		// (studio / live / concert). Album is then the deciding signal.
		if (itemAlbum && itemAlbum === album) value += 8
		else if (itemAlbum && (itemAlbum.includes(album) || album.includes(itemAlbum))) value += 5
		else if (itemAlbum) value -= 4
	}
	if (interval && item && item.interval) {
		const difference = Math.abs(interval - Number(item.interval))
		if (difference <= 3) value += 4
		else if (difference <= 8) value += 2
		else if (difference > 30) value -= 2
	}
	return value
}

// Search often returns the same song several times (different albums,
// remasters). Rank safe candidates so a single unavailable album does not drop
// the whole platform; version-incompatible candidates never reach this list.
const candidateKey = item => [
	normalize(item && item.name),
	normalize(item && item.singer),
	normalizeAlbum(item && item.albumName),
].join('|')

// A candidate whose length is far off from the requested track is a different
// recording: a snippet, a medley, a live cut or a cover. Studio platforms
// return rounded seconds, so allow a few seconds of drift but not 30s/20%.
const durationCheck = (item, info) => {
	const target = Number(info && info.duration) / 1000
	const value = Number(item && item.interval) || 0
	if (!Number.isFinite(target) || target <= 0) return { ok: true, diff: null, allowed: null, reason: null }
	if (!value) return { ok: false, diff: null, allowed: null, reason: '候选缺少时长' }
	const allowed = Math.max(4, Math.min(8, target * 0.05))
	const diff = Math.abs(target - value)
	return {
		ok: diff <= allowed,
		diff,
		allowed,
		reason: diff <= allowed ? null : `时长相差 ${Math.round(diff)} 秒（允许 ${Math.round(allowed)} 秒）`,
	}
}
const durationSane = (item, info) => durationCheck(item, info).ok

const evaluateCandidate = (item, info) => {
	if (!item || !item.name) return { ok: false, reason: '候选缺少歌名' }
	const variant = variantCompatible(item, info)
	if (!variant.ok) return { ok: false, reason: variant.reason }
	const nameScore = bestNameScore(item, info)
	if (nameScore < 5) return { ok: false, reason: '歌名不是同一首' }
	if (!artistCompatible(item, info)) return { ok: false, reason: '歌手不匹配' }
	const singerScore = bestSingerScore(item, info)
	const duration = durationCheck(item, info)
	if (!duration.ok) return { ok: false, reason: duration.reason }
	const value = score(item, info)
	if (value <= 0) return { ok: false, reason: '综合评分不足' }
	return { ok: true, reason: null, value, nameScore, singerScore, duration }
}

const pickCandidates = (list, info, limit = 3) => {
	if (!list || !list.length) return []
	const ranked = []
	list.forEach(item => {
		const evaluated = evaluateCandidate(item, info)
		if (!evaluated.ok) return
		ranked.push({ item, value: evaluated.value, nameScore: evaluated.nameScore })
	})
	ranked.sort((a, b) => {
		if (b.value !== a.value) return b.value - a.value
		// Prefer the version whose duration is closer when scores tie.
		const target = (info.duration || 0) / 1000
		const diffA = target ? Math.abs(target - Number(a.item.interval || 0)) : 0
		const diffB = target ? Math.abs(target - Number(b.item.interval || 0)) : 0
		return diffA - diffB
	})
	const seen = new Set()
	const result = []
	for (const entry of ranked) {
		const key = candidateKey(entry.item)
		if (seen.has(key)) continue
		seen.add(key)
		result.push(entry.item)
		if (result.length >= Math.max(1, limit)) break
	}
	return result
}

const pickItem = (list, info) => pickCandidates(list, info, 1)[0] || null

module.exports = {
	normalize,
	stripQualifiers,
	nameForms,
	singerOf,
	singerTokens,
	normalizeAlbum,
	bestNameScore,
	bestSingerScore,
	artistCompatible,
	score,
	candidateKey,
	variantProfile,
	targetProfileOf,
	itemProfileOf,
	profileLabels,
	variantCompatible,
	noiseVariant,
	durationCheck,
	durationSane,
	evaluateCandidate,
	pickCandidates,
	pickItem,
}