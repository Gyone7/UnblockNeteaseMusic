// 平台显示名与请求配置：全部由环境变量驱动，供 provider 与测试器共用。
const appConfig = require('../../config')

const PLATFORM_NAMES = {
	kg: '酷狗音乐',
	kw: '酷我音乐',
	tx: 'QQ音乐',
	mg: '咪咕音乐',
	wy: '网易云音乐',
}

// 客户端请求的音质等级 -> LX 音源声明的音质。高音质档位保留客户端原名
// （jymaster/jyeffect/sky/vivid），由 quality.js 的偏好顺序精确优先；音源
// 不支持时仍会走 qualityLadder 自动降级。英文展示名只作为兼容别名。
const LEVEL_QUALITY = {
	standard: '128k',
	higher: '192k',
	exhigh: '320k',
	lossless: 'flac',
	hires: 'hires',
	jyeffect: 'jyeffect',
	sky: 'sky',
	vivid: 'vivid',
	dolby: 'atmos',
	atmos: 'atmos',
	atmos_plus: 'atmos_plus',
	jymaster: 'jymaster',
	master: 'jymaster',
	surround: 'sky',
	spatial: 'jyeffect',
	audio_vivid: 'vivid',
	audiovivid: 'vivid',
	sq: 'flac',
	'hi-res': 'hires',
	hi_res: 'hires',
}

const qualityOf = trace => {
	if (!trace) return null
	const level = String(trace.level || '').toLowerCase()
	if (LEVEL_QUALITY[level]) return LEVEL_QUALITY[level]
	const br = Number(trace.br) || 0
	if (br >= 1400000) return 'hires'
	if (br >= 999000) return 'flac'
	if (br >= 320000) return '320k'
	if (br >= 192000) return '192k'
	if (br >= 128000) return '128k'
	return null
}

const config = trace => {
	const platforms = appConfig.sources.platforms
	let quality = null
	// 客户端点名哪一档，就先走哪一列。immerseType=c51 只保留在日志里，
	// 不能覆盖 level；否则客户端要 Master，路由却从 Atmos 开始。
	if (appConfig.sources.followLevel) quality = qualityOf(trace)
	if (!quality) quality = appConfig.sources.quality
	if (!quality) quality = appConfig.sources.flac ? 'flac' : '320k'
	return { platforms, quality }
}

module.exports = { PLATFORM_NAMES, LEVEL_QUALITY, qualityOf, config }
