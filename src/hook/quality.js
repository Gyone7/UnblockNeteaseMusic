'use strict'

// 音质判断：请求档位、实际档位、是否满足、是否需要换源。
// 从 hook.js 拆出来，纯函数，不依赖请求上下文，方便单测与复用。

const vip = require('../vip')
const qualityMeta = require('../quality-meta')

// 音质档位表、客户端 level 别名、码率表全部来自 quality-meta.js 单一来源；
// 这里只做引用，避免新增档位时四处漏改。
const LEVEL_QUALITY = qualityMeta.LEVEL_QUALITY
const QUALITY_RANK = qualityMeta.QUALITY_RANK
const qualityFromLevel = qualityMeta.qualityOfLevel

// 客户端回显的音质档位必须使用客户端自己的 level 名（jymaster/hires/...），
// 不能把音源内部的 master/flac 直接写回去：新版客户端只认这些字符串，不认识就
// 会继续显示切换前的档位。请求什么档位，就把响应里的 level 固定成什么档位。
const CLIENT_LEVEL_ALIASES = qualityMeta.CLIENT_LEVEL_ALIASES
const CLIENT_LEVELS = qualityMeta.CLIENT_LEVEL_SET
const clientLevelOf = param => {
	const value = String((param && param.level) || '').trim().toLowerCase()
	if (!value) return null
	if (CLIENT_LEVEL_ALIASES[value]) return CLIENT_LEVEL_ALIASES[value]
	return CLIENT_LEVELS.has(value) ? value : null
}

const SOURCE_LEVEL_ALIASES = qualityMeta.SOURCE_LEVEL_ALIASES
const responseLevelOf = (param, song, br) => {
	const requestedLevel = clientLevelOf(param)
	const requestedQuality = requestedQualityOf(param)
	const source = String((song && song.level) || '').trim().toLowerCase()
	const sourceLevel = SOURCE_LEVEL_ALIASES[source]
		|| (CLIENT_LEVELS.has(source) ? source : null)
		|| vip.audioLevel(br)
	// 只有实际交付档位满足请求档位时才回显请求档位。降级时返回实际档位，
	// 避免客户端把 128k MP3 / 16bit FLAC 标成 higher/hires 并写进自己的缓存。
	if (requestedLevel && requestedQuality && qualitySatisfies(actualQualityOf(song), requestedQuality))
		return requestedLevel
	return sourceLevel || requestedLevel
}
const actualQualityOf = item => {
	const declared = qualityFromLevel(item && item.level)
	if (declared) return declared
	const type = String((item && (item.type || item.encodeType)) || '').toLowerCase()
	if (/flac/.test(type)) return 'flac'
	const br = Number(item && item.br) || 0
	if (br >= 320000) return '320k'
	if (br >= 192000) return '192k'
	if (br >= 128000) return '128k'
	return null
}
const requestedQualityOf = param => {
	let requested = qualityFromLevel(param && param.level)
	if (!requested && param && param.br) {
		const br = Number(param.br) || 0
		if (br >= 1400000) requested = 'hires'
		else if (br >= 999000) requested = 'flac'
		else if (br >= 320000) requested = '320k'
	}
	return requested
}
// Spatial / immersive effects are separate deliverables, not a resolution
// tier.  A plain Hi-Res or 24-bit URL must not satisfy a spatial request just
// because its numeric resolution rank is higher; otherwise the client gets
// hires and never asks a source for the real spatial stream.
const QUALITY_FAMILY = {
	sky: 'spatial', vivid: 'spatial',
	atmos: 'atmos', atmos_plus: 'atmos',
}
const qualitySatisfies = (actual, requested) => {
	if (!actual || !requested) return false
	const want = LEVEL_QUALITY[requested] || requested
	const have = LEVEL_QUALITY[actual] || actual
	if (have === want) return true
	if (want === 'sky' || want === 'vivid') return false
	if (want === 'atmos' || want === 'atmos_plus')
		return QUALITY_FAMILY[have] === 'atmos'
	return QUALITY_RANK[have] >= QUALITY_RANK[want]
}
const isFlacUrl = url => /\.flac(?:[?#]|$)/i.test(String(url || ''))
	|| /[?&](?:q|quality|format)=flac(?:[&#]|$)/i.test(String(url || ''))

// 上游 200 + url:null（版权受限）或只给 30 秒试听，都必须去音源换；
// 原曲码率低于请求档位也要换，否则“切了母带还在放 320k”。
const needsSource = (item, requested) => {
	if (!item) return false
	if (item.code != 200 || item.freeTrialInfo || !String(item.url || '').trim()) return true
	if (!requested) return false
	const actual = actualQualityOf(item)
	if (!actual) return true
	return !qualitySatisfies(actual, requested)
}

// 换源失败时，如果上游只给了 30 秒试听，不能把这条响应原样交给客户端：
// 客户端会把它写进缓存，之后重启也继续只播 30 秒。清掉 url / 试听标记，
// 让客户端明确失败并重试，下一次请求就有机会拿到完整外部音源。
const blockTrial = item => {
	if (!item || !item.freeTrialInfo) return false
	item.url = ''
	item.code = 404
	item.freeTrialInfo = null
	item.freeTrialPrivilege = null
	item.freeTimeTrialPrivilege = null
	item.message = '音源未就绪，已阻止试听片段下发'
	return true
}

module.exports = {
	LEVEL_QUALITY,
	QUALITY_RANK,
	qualityFromLevel,
	clientLevelOf,
	responseLevelOf,
	actualQualityOf,
	requestedQualityOf,
	qualitySatisfies,
	isFlacUrl,
	needsSource,
	blockTrial,
}