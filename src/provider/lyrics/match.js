// 跨平台选条：移植 LX Music `musicSdk.matchMusic` 的严格规则。
// 只接受三种可信匹配，其余一律返回 null（宁可没有歌词，也不写错歌词）：
//   1. 歌名完全一致 + 歌手互相包含
//   2. 歌手完全一致 + 歌名互相包含
//   3. 专辑一致 + 歌手互相包含 + 歌名互相包含
// 另外要求时长相差不超过 5 秒，且“伴奏/现场/翻唱/混音”等版本词必须两边一致。
const versionChars = [
	'instrumental', 'inst', 'karaoke', 'backing track', 'minus one', 'minus vocal', 'no vocal', 'off vocal', 'vocal removed',
	'伴奏', '伴唱', '卡拉ok', '纯音乐', '无人声', '去人声', '消音', 'オフボーカル', 'インスト', '반주', '노래방',
	'live', 'concert', 'tour', 'festival', 'stage', 'session', '现场', '演唱会', '巡演', '音乐会', 'ライブ', '공연', '라이브',
	'cover', 'tribute', 'rendition', 'remake', '翻唱', '致敬', '改编', 'カバー', '커버',
	'remix', 'mix', 'club', 'dance', 'extended', 'house', 'edm', 'dj', 'dub', 'trap', '混音', '重混', '电音', 'リミックス', '리믹스',
	'acoustic', 'unplugged', 'stripped', '原声', '不插电', 'アコースティック', '어쿠스틱',
	'demo', '小样', '试听', 'デモ', '데모',
	'slowed', 'slowed reverb', 'sped up', 'speed up', 'nightcore', '慢速', '加速', '变速', 'ナイトコア',
	'piano', 'guitar', 'orchestra', 'symphony', 'violin', '钢琴', '吉他', '管弦乐', '小提琴', 'ピアノ', 'ギター', '피아노', '기타',
]

const SINGER_SPLIT = /、|&|;|；|\/|,|，|\|/
const STRIP = /[\s'.,，&"、()（）`~\-<>|/[\]!！]/g

const filterStr = value => (typeof value === 'string' ? value.replace(STRIP, '') : String(value == null ? '' : value))
const sortSinger = singer => {
	const text = typeof singer === 'string' ? singer : ''
	if (!text) return ''
	return SINGER_SPLIT.test(text) ? text.split(SINGER_SPLIT).filter(Boolean).sort((a, b) => a.localeCompare(b)).join('、') : text
}

const toSeconds = value => {
	if (value == null || value === '') return 0
	if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : 0
	const parts = String(value).trim().split(':').map(part => parseInt(part, 10))
	if (parts.some(part => !Number.isFinite(part))) return 0
	let total = 0
	let unit = 1
	while (parts.length) {
		total += parts.pop() * unit
		unit *= 60
	}
	return total
}

const buildInfo = ({ name, singer, albumName, interval }) => {
	const musicName = filterStr(name).toLowerCase()
	const singerName = filterStr(sortSinger(singer)).toLowerCase()
	return {
		musicName,
		singer: singerName,
		albumName: filterStr(albumName).toLowerCase(),
		interval: toSeconds(interval),
	}
}

const versionMatches = (candidateName, musicName) => {
	for (const char of versionChars) {
		const version = filterStr(char)
		if (candidateName.includes(version) !== musicName.includes(version)) return false
	}
	return true
}

const includesName = (candidateName, musicName) => (musicName.includes(candidateName) || candidateName.includes(musicName)) && versionMatches(candidateName, musicName)
const includesSinger = (candidateSinger, singer) => (singer ? (singer.includes(candidateSinger) || candidateSinger.includes(singer)) : true)
const sameInterval = (candidateSeconds, seconds) => Math.abs((seconds || candidateSeconds) - (candidateSeconds || seconds)) <= 5

// 从单个平台的候选列表里挑出唯一可信条目；没有则返回 null。
const pickBest = (info, list) => {
	const base = buildInfo(info)
	if (!base.musicName) return null
	for (const raw of Array.isArray(list) ? list : []) {
		const candidateName = filterStr(raw && raw.name).toLowerCase()
		const candidateSinger = filterStr(sortSinger(raw && raw.singer)).toLowerCase()
		const candidateAlbum = filterStr(raw && raw.albumName).toLowerCase()
		if (!candidateName) continue
		if (!sameInterval(toSeconds(raw && raw.interval), base.interval)) continue
		if (candidateName === base.musicName && includesSinger(candidateSinger, base.singer)) return raw
	}
	for (const raw of Array.isArray(list) ? list : []) {
		const candidateName = filterStr(raw && raw.name).toLowerCase()
		const candidateSinger = filterStr(sortSinger(raw && raw.singer)).toLowerCase()
		if (!candidateName) continue
		if (!sameInterval(toSeconds(raw && raw.interval), base.interval)) continue
		if (base.singer && candidateSinger === base.singer && includesName(candidateName, base.musicName)) return raw
	}
	for (const raw of Array.isArray(list) ? list : []) {
		const candidateName = filterStr(raw && raw.name).toLowerCase()
		const candidateSinger = filterStr(sortSinger(raw && raw.singer)).toLowerCase()
		const candidateAlbum = filterStr(raw && raw.albumName).toLowerCase()
		if (!candidateName) continue
		if (!sameInterval(toSeconds(raw && raw.interval), base.interval)) continue
		if (base.albumName && candidateAlbum === base.albumName && includesSinger(candidateSinger, base.singer) && includesName(candidateName, base.musicName)) return raw
	}
	return null
}

module.exports = { pickBest, toSeconds, filterStr, sortSinger, versionChars }