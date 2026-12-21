// 渐进式关键词回退，以及管理台“按关键词试音源”的宽松选择器。
const { normalize, stripQualifiers } = require('./match')

// Progressive keyword fallback. A decorated title or a co-artist list can hide
// the real search hit; trying the plain title, the stripped title and the
// Netease aliases widens the net without ever comparing an unrelated song.
// Alias variants are placed last so normal songs still finish on the first
// keyword and never pay an extra platform search request.
const queryVariants = info => {
	const variants = []
	const push = value => {
		const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
		if (text && !variants.includes(text)) variants.push(text)
	}
	const artists = (info.artists || []).map(artist => artist && artist.name).filter(Boolean)
	const mainArtist = artists[0]
	push(info.keyword)
	if (mainArtist) push(`${info.name || ''} ${mainArtist}`)
	push(info.name)
	const stripped = stripQualifiers(info.name)
	if (stripped && stripped !== info.name) {
		if (mainArtist) push(`${stripped} ${mainArtist}`)
		push(stripped)
	}
	const aliases = Array.isArray(info.alias) ? info.alias : (typeof info.alias === 'string' ? [info.alias] : [])
	aliases.slice(0, 2).forEach(raw => {
		const alias = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim()
		if (!alias) return
		if (mainArtist) push(`${alias} ${mainArtist}`)
		push(alias)
		const aliasStripped = stripQualifiers(alias)
		if (aliasStripped && aliasStripped !== alias) {
			if (mainArtist) push(`${aliasStripped} ${mainArtist}`)
			push(aliasStripped)
		}
	})
	return variants.slice(0, 8)
}

// Loose picker for the admin test: the keyword may be a song OR an artist name,
// so fall back to the best partial match instead of returning null.
const pickForKeyword = (list, keyword) => {
	if (!list || !list.length) return null
	const query = normalize(keyword)
	let best = list[0]
	let bestScore = -Infinity
	list.forEach(item => {
		const name = normalize(item.name)
		const singer = normalize(item.singer)
		let value = 0
		if (name && query) {
			if (name === query) value += 6
			else if (name.includes(query) || query.includes(name)) value += 3
		}
		if (singer && query) {
			if (singer === query) value += 5
			else if (singer.includes(query) || query.includes(singer)) value += 4
		}
		if (value > bestScore) {
			best = item
			bestScore = value
		}
	})
	// A source test must not silently test the first unrelated search hit.
	// Require at least a partial title or singer match.
	return bestScore >= 2 ? best : null
}

module.exports = { queryVariants, pickForKeyword }
