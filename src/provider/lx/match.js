// 搜索结果与网易元数据的匹配打分：标题 / 歌手 / 专辑 / 时长 / 版本噪声。
// 纯函数，不依赖运行时或网络，便于单独测试。

const normalize = value =>
	String(value == null ? '' : value)
		.toLowerCase()
		.replace(/[\s'.,，&"、()（）`~\-<>|/\]\[!！:：·]/g, '')

// Search results decorate titles far more than Netease does
// ("Song (Live)" / "Song（电视剧主题曲）" / "Song【片段】"). Strip those qualifiers
// for a second comparison pass so a legitimately available version is still
// reachable, while the original title keeps deciding exact matches first.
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
// Compare each artist token so a missing co-artist does not cancel the hit.
const singerTokens = value => String(value == null ? '' : value)
	.split(/[、,，/&]|\bfeat\b|\bft\b|\bwith\b|&/i)
	.map(token => normalize(token))
	.filter(Boolean)

// Album names get decorated with the same generic words across versions
// ("The One 演唱会" / "周杰伦 2002 The One 演唱会" / "The One 世界巡回演唱会").
// Strip those words before comparing so live/concert variants can still match.
const ALBUM_NOISE = /(演唱会|音乐会|现场|巡演|巡回|世界巡回|世界巡演|完整版|珍藏版|纪念版|live|concert|tour)/g
const normalizeAlbum = value => normalize(value).replace(ALBUM_NOISE, '')

const bestNameScore = (item, info) => {
	const rawTarget = normalize(info.name)
	const rawSource = normalize(item.name)
	if (!rawTarget || !rawSource) return -1
	// An exact title beats a title that only matches after qualifiers are
	// stripped, so the studio version is preferred over a live/remaster one.
	if (rawTarget === rawSource) return 7
	const targets = nameForms(info.name)
	const sources = nameForms(item.name)
	let best = -1
	for (const target of targets) {
		for (const source of sources) {
			if (!target || !source) continue
			const value = target === source ? 5 : (target.includes(source) || source.includes(target) ? 2 : -1)
			if (value > best) best = value
		}
	}
	return best
}

const bestSingerScore = (item, info) => {
	const targets = singerTokens(singerOf(info))
	const sources = singerTokens(item.singer)
	if (!targets.length || !sources.length) return 0
	if (targets.join('') === sources.join('')) return 5
	let best = 0
	for (const target of targets) {
		for (const source of sources) {
			if (target === source) best = Math.max(best, 4)
			else if (target.includes(source) || source.includes(target)) best = Math.max(best, 3)
		}
	}
	return best
}

// Score a search result against the Netease metadata; higher is better.
// A negative title score means "different song" and is discarded outright.
const score = (item, info) => {
	const nameScore = bestNameScore(item, info)
	if (nameScore < 0) return -1
	const singerScore = bestSingerScore(item, info)
	const album = normalizeAlbum(info.album && info.album.name)
	const interval = (info.duration || 0) / 1000
	const itemAlbum = normalizeAlbum(item.albumName)

	let value = nameScore + singerScore
	if (album) {
		// Same name + same singer usually means different versions of the same song
		// (studio / live / concert). Album is then the deciding signal.
		if (itemAlbum && itemAlbum === album) value += 8
		else if (itemAlbum && (itemAlbum.includes(album) || album.includes(itemAlbum))) value += 5
		else if (itemAlbum) value -= 4
	}
	if (interval && item.interval) {
		const difference = Math.abs(interval - item.interval)
		if (difference <= 3) value += 4
		else if (difference <= 8) value += 2
		else if (difference > 30) value -= 2
	}
	return value
}

// Search often returns the same song several times (different albums,
// remasters, live versions). Rank them and keep a short candidate list so a
// single unavailable version does not drop the whole platform.
const candidateKey = item => [
	normalize(item && item.name),
	normalize(item && item.singer),
	normalizeAlbum(item && item.albumName),
].join('|')

// Accompaniments, covers, live recordings and radio edits are different audio,
// not another version of the track. Never use them as a fallback candidate
// unless the requested title itself asks for that variant — a live take must
// not silently replace the studio recording.
const VARIANT_NOISE = /(伴奏|ktv|纯音乐|翻唱|铃声|片段|试听|现场|演唱会|巡演|音乐会|歌友会|不插电|改编|混音|加速|慢速|钢琴|吉他|演奏|器乐|音乐盒|八音盒|小提琴|instrumental|\bcover\b|\blive\b|\bconcert\b|\btour\b|\bunplugged\b|\bremix\b|\bpiano\b|\bviolin\b|\bcello\b|\bdj版\b|\bdj\b)/gi
const noiseVariant = (item, info) => {
	const name = String((item && item.name) || '')
	const target = String((info && info.name) || '').toLowerCase()
	const hits = name.match(VARIANT_NOISE) || []
	if (!hits.length) return false
	// Allow the marker only when the requested title asks for that exact
	// variant ("Song (Live)" may use a live take; "Song (Unplugged)" may not).
	return !hits.some(hit => target.includes(hit.toLowerCase()))
}

// A candidate whose length is wildly off from the requested track is a
// different recording: a snippet, a medley, a piano reduction. Keep only
// versions whose duration is plausible for the same song.
const durationSane = (item, info) => {
	const target = Number(info && info.duration) / 1000
	const value = Number(item && item.interval) || 0
	if (!target || !value) return true
	return Math.abs(target - value) <= Math.max(30, target * 0.2)
}

const pickCandidates = (list, info, limit = 3) => {
	if (!list || !list.length) return []
	const ranked = []
	list.forEach(item => {
		if (!item || !item.name) return
		if (noiseVariant(item, info)) return
		if (!durationSane(item, info)) return
		// A same-titled cover by another artist is a different recording. Only
		// accept it when one side has no artist metadata to compare against.
		const targetTokens = singerTokens(singerOf(info))
		const itemTokens = singerTokens(item.singer)
		if (targetTokens.length && itemTokens.length && bestSingerScore(item, info) <= 0) return
		const value = score(item, info)
		if (value > 0) ranked.push({ item, value, nameScore: bestNameScore(item, info) })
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
		// Fallback versions must still carry the real title. A search hit whose
		// name merely contains the target ("晴天+安静+…" medley, a different
		// song sharing a word) is not a version of this track.
		if (result.length > 0 && entry.nameScore < 5) continue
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
	score,
	candidateKey,
	noiseVariant,
	durationSane,
	pickCandidates,
	pickItem,
}
