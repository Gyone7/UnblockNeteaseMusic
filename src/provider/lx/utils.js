const crypto = require('crypto')

const md5 = value => crypto.createHash('md5').update(String(value)).digest('hex')

const namedEntities = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: '\u00a0',
	copy: '\u00a9',
	reg: '\u00ae',
	hellip: '\u2026',
	mdash: '\u2014',
	ndash: '\u2013',
	ldquo: '\u201c',
	rdquo: '\u201d',
	lsquo: '\u2018',
	rsquo: '\u2019',
	middot: '\u00b7',
}

// Decode the HTML entities that the music platforms embed in song / artist names.
const decodeName = value => {
	if (value == null) return ''
	return String(value)
		.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
			try { return String.fromCodePoint(parseInt(hex, 16)) } catch (error) { return _ }
		})
		.replace(/&#(\d+);/g, (_, dec) => {
			try { return String.fromCodePoint(parseInt(dec, 10)) } catch (error) { return _ }
		})
		.replace(/&([a-zA-Z]+);/g, (match, name) => (name in namedEntities ? namedEntities[name] : match))
}

const formatSingerName = (singers, nameKey = 'name', join = '、') => {
	if (Array.isArray(singers)) {
		return decodeName(singers.map(item => item && item[nameKey]).filter(Boolean).join(join))
	}
	return decodeName(String(singers == null ? '' : singers))
}

const formatSinger = raw => String(raw == null ? '' : raw).replace(/&/g, '、')

const toNumber = value => {
	const number = parseInt(String(value == null ? '' : value).replace(/[^\d.-]/g, ''), 10)
	return Number.isFinite(number) ? number : 0
}

module.exports = { md5, decodeName, formatSingerName, formatSinger, toNumber }
