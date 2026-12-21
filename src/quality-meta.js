'use strict'

// 音质元数据的唯一来源。
//
// 之前同一组常量散在四处：
//   - src/provider/lx/quality.js  QUALITY_RANK / QUALITY_LABELS
//   - src/vip.js                  LEVELS / LEVEL_BITRATE
//   - src/hook.js                 LEVEL_QUALITY / QUALITY_RANK / CLIENT_LEVELS
//   - scripts/simulate-client-quality.js
// 改一个档位必须同时改四处，漏一处就表现为“界面显示母带、实际给的是 320k”。
// 现在全部从这里取；其余模块只允许 re-export，不允许再写一份字面量。

// 客户端音质菜单的 10 个 level 名（桌面端 3.x 实际会发的字符串）。
// 「高清臻音」(jyeffect) 已于 2026-12-21 整体下线：菜单不再出现该入口。
const CLIENT_LEVELS = Object.freeze([
	'standard', 'higher', 'exhigh', 'lossless', 'hires',
	'dolby', 'atmos', 'sky', 'jymaster', 'vivid',
])

// 已下线 / 历史别名清单：jyeffect 与各种 spatial* 旧名在新旧版本客户端、旧缓存、
// 音源脚本声明、上游旧数据里仍可能出现。统一归一成 hires（Hi-Res），不再作为
// 独立档位存在；响应回显、日志、管理台矩阵列都不得再出现 jyeffect。
const RETIRED_CLIENT_LEVELS = Object.freeze([
	'jyeffect', 'spatial', 'spatial audio', 'spatial_audio',
	'spatialaudio', 'spatial_effect', 'spatial-audio',
])

// 客户端偶尔会发展示名 / 旧名 / 带空格的名字，统一归一成菜单 level。
const CLIENT_LEVEL_ALIASES = Object.freeze({
	master: 'jymaster',
	// 已下线的高清臻音 / 空间音频旧名，静默归到 hires。
	jyeffect: 'hires',
	spatial: 'hires',
	'spatial audio': 'hires',
	spatial_audio: 'hires',
	spatialaudio: 'hires',
	spatial_effect: 'hires',
	'spatial-audio': 'hires',
	surround: 'sky',
	'hi-res': 'hires',
	hi_res: 'hires',
	sq: 'lossless',
	hq: 'exhigh',
	audio_vivid: 'vivid',
	audiovivid: 'vivid',
})

// 客户端 level -> 内部标准档位；同时收纳音源实际会返回的档位名，
// 让 actualQualityOf() 能直接判断一首歌交付的是什么。
const LEVEL_QUALITY = Object.freeze({
	standard: '128k',
	higher: '192k',
	exhigh: '320k',
	hq: '320k',
	lossless: 'flac',
	hires: 'hires',
	// 已下线的臻音 / 空间音频旧名：归一为 hires，复用现有 hires 阶梯。
	jyeffect: 'hires',
	spatial: 'hires',
	'spatial audio': 'hires',
	spatial_audio: 'hires',
	spatialaudio: 'hires',
	spatial_effect: 'hires',
	'spatial-audio': 'hires',
	sky: 'sky',
	vivid: 'vivid',
	dolby: 'atmos',
	atmos: 'atmos',
	atmos_plus: 'atmos_plus',
	jymaster: 'jymaster',
	master: 'jymaster',
	surround: 'sky',
	audio_vivid: 'vivid',
	audiovivid: 'vivid',
	sq: 'flac',
	'hi-res': 'hires',
	hi_res: 'hires',
	'32k': '32k',
	'64k': '64k',
	'128k': '128k',
	'192k': '192k',
	'256k': '256k',
	'320k': '320k',
	flac: 'flac',
	flac24bit: 'flac24bit',
	'24bit': 'flac24bit',
})

// 取链阶梯排序。'24bit' 与 flac24bit 同档，保留两个键只为兼容历史输入。
const QUALITY_RANK = Object.freeze({
	'32k': 0,
	'64k': 1,
	'128k': 2,
	'192k': 3,
	'256k': 4,
	'320k': 5,
	flac: 6,
	flac24bit: 7,
	'24bit': 7,
	atmos: 8,
	atmos_plus: 8.1,
	sky: 8.2,
	vivid: 8.3,
	hires: 9,
	master: 10,
	jymaster: 10,
})

// privilege 的 maxbr 用这些码率生成菜单；改档位时只改这里。
const LEVEL_BITRATE = Object.freeze({
	standard: 128000,
	higher: 192000,
	exhigh: 320000,
	lossless: 999000,
	hires: 1999000,
	dolby: 2999000,
	jymaster: 4999000,
	sky: 5999000,
	atmos: 6999000,
})

// 音源声明的档位 -> 客户端 level，用于把实际交付档位回显给客户端。
const SOURCE_LEVEL_ALIASES = Object.freeze({
	master: 'jymaster',
	flac: 'lossless',
	flac24bit: 'hires',
	'24bit': 'hires',
	'320k': 'exhigh',
	'256k': 'higher',
	'192k': 'higher',
	'128k': 'standard',
})

// 桌面客户端 3.1.43.205627 实际音质菜单（高 -> 低，逐项实测）：
// 超清母带 / 高解析度无损 / 无损 / 极高 / 标准（5 档；高清臻音已下线）。
// 这是界面的唯一顺序来源；不要再按 QUALITY_RANK 排。
const CLIENT_MENU_ORDER = Object.freeze([
	'jymaster', 'hires', 'flac', '320k', '128k',
])

// 客户端菜单真正能点的 5 档（升序）；管理台“取链顺序”与测试下拉共用。
const CLIENT_QUALITIES = Object.freeze(CLIENT_MENU_ORDER.slice().reverse())

// 客户端档位 -> 第一跳实际取链档位。
const CLIENT_STAGE = Object.freeze({
	'128k': '128k',
	'320k': '320k',
	flac: 'flac',
	hires: 'hires',
	jymaster: 'master',
})

const CLIENT_LEVEL_SET = new Set(CLIENT_LEVELS)

const normalizeClientLevel = value => {
	const input = String(value || '').trim().toLowerCase()
	if (!input) return null
	if (CLIENT_LEVEL_ALIASES[input]) return CLIENT_LEVEL_ALIASES[input]
	return CLIENT_LEVEL_SET.has(input) ? input : null
}

const qualityOfLevel = value => LEVEL_QUALITY[String(value || '').toLowerCase()] || null

// 把历史 / 已下线的档位名归一到现行档位：jyeffect 与 spatial* 旧名 -> hires；
// 其它值按小写、去多余空格返回。供持久化缓存读取、音源声明归一化复用。
const normalizeLegacyQuality = value => {
	const input = String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')
	if (!input) return ''
	if (CLIENT_LEVEL_ALIASES[input]) return CLIENT_LEVEL_ALIASES[input]
	return input
}

// 自由文本（旧日志/错误文案/旧报告）里可能夹带已下线档位名或展示名；读取展示前
// 统一替换成现行档位名，避免老缓存把退役档位再泄漏到接口/页面。
const RETIRED_TEXT_PAIRS = Object.freeze([
	['jyeffect', 'hires'],
	['spatial audio', 'hires'],
	['spatial_audio', 'hires'],
	['spatialaudio', 'hires'],
	['spatial_effect', 'hires'],
	['spatial-audio', 'hires'],
	['spatial', 'hires'],
	['高清臻音', '高解析度无损'],
])

const normalizeLegacyText = text => {
	if (text == null) return text
	let out = String(text)
	for (const [from, to] of RETIRED_TEXT_PAIRS) out = out.split(from).join(to)
	return out
}

// 仅剔除退役档位名（jyeffect / spatial*）：内部音源档位名（master / hires / ...）
// 不做别名改写，避免把内部 'master' 误映射成客户端 'jymaster'。
const RETIRED_SET = new Set(RETIRED_CLIENT_LEVELS)
const normalizeRetiredQuality = value => {
	const input = String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, ' ')
	if (!input) return value
	return RETIRED_SET.has(input) ? 'hires' : value
}

module.exports = {
	CLIENT_LEVELS,
	CLIENT_LEVEL_SET,
	CLIENT_LEVEL_ALIASES,
	LEVEL_QUALITY,
	QUALITY_RANK,
	LEVEL_BITRATE,
	SOURCE_LEVEL_ALIASES,
	CLIENT_MENU_ORDER,
	CLIENT_QUALITIES,
	CLIENT_STAGE,
	RETIRED_CLIENT_LEVELS,
	normalizeClientLevel,
	qualityOfLevel,
	normalizeLegacyQuality,
	normalizeLegacyText,
	normalizeRetiredQuality,
}
