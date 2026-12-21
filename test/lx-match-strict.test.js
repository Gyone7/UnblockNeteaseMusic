'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const match = require('../src/provider/lx/match')
const { queryVariants } = require('../src/provider/lx/query')

const info = overrides => Object.assign({
	id: 186016,
	name: '晴天',
	duration: 240000,
	album: { name: '叶惠美' },
	artists: [{ name: '周杰伦' }],
	keyword: '晴天 - 周杰伦',
	alias: [],
}, overrides)

const candidate = overrides => Object.assign({
	name: '晴天',
	singer: '周杰伦',
	albumName: '叶惠美',
	interval: 240,
}, overrides)

const reasonOf = (item, target) => {
	const evaluated = match.evaluateCandidate(item, target)
	return evaluated.ok ? null : evaluated.reason
}

test('原版目标拒绝现场、翻唱、伴奏、Remix、片段和无标记翻唱账号', () => {
	const target = info()
	const rejected = [
		['歌名 Live', candidate({ name: '晴天 (Live)' })],
		['歌名 现场版', candidate({ name: '晴天 - 现场版' })],
		['专辑是演唱会', candidate({ albumName: '2004无与伦比演唱会' })],
		['专辑是 Live', candidate({ albumName: 'Live in Taipei' })],
		['歌手是翻唱账号', candidate({ singer: '周杰伦翻唱' })],
		['歌名翻唱版', candidate({ name: '晴天 (翻唱版)' })],
		['伴奏', candidate({ name: '晴天 (伴奏)' })],
		['Remix', candidate({ name: '晴天 (DJ Remix)' })],
		['片段', candidate({ name: '晴天 (30秒试听)' })],
		['歌手粉丝团', candidate({ singer: '周杰伦粉丝团' })],
		['合作/民俗版本加入额外歌手', candidate({ singer: '周杰伦、新乐府民乐气氛组' })],
		['3D 环绕版', candidate({ name: '晴天 (3D环绕版)' })],
		['3D Audio', candidate({ name: '晴天 (国)（3D Audio）' })],
		['Inst. 伴奏', candidate({ name: '晴天 (Inst.)' })],
		['清唱版', candidate({ name: '晴天 (清唱版)' })],
		['粤语版', candidate({ name: '晴天 (粤语)' })],
		['单曲版/剪辑', candidate({ name: '晴天 (Single Version)' })],
		['重生版', candidate({ name: '晴天 (重生版)' })],
		['网友改编', candidate({ name: '晴天 (网友改编)' })],
	]
	for (const [label, item] of rejected) {
		assert.equal(match.pickCandidates([item], target).length, 0, `${label} 不应作为原版候选`)
		assert.equal(match.evaluateCandidate(item, target).ok, false, `${label} 应被拒绝`)
	}
})

test('原版目标接受准确原版，并拒绝歌名近似/不同歌手/时长偏差大的候选', () => {
	const target = info()
	const accepted = candidate({ interval: 243 })
	assert.equal(match.pickCandidates([accepted], target).length, 1, '2-3 秒时长差应允许')
	const differentStudioAlbum = candidate({ albumName: '叶惠美 (经典重制版)' })
	assert.equal(match.pickCandidates([differentStudioAlbum], target).length, 1, '同歌手的重制专辑仍可作原版候选')

	const wrongTitle = candidate({ name: '晴天娃娃' })
	assert.equal(match.pickCandidates([wrongTitle], target).length, 0)
	assert.match(reasonOf(wrongTitle, target), /歌名/)
	const wrongSinger = candidate({ singer: '张三' })
	assert.equal(match.pickCandidates([wrongSinger], target).length, 0)
	assert.match(reasonOf(wrongSinger, target), /歌手/)
	const wrongDuration = candidate({ interval: 262 })
	assert.equal(match.pickCandidates([wrongDuration], target).length, 0)
	assert.match(reasonOf(wrongDuration, target), /时长/)
})

test('Live 目标只接受同类现场版，中英文标记与专辑标记互通', () => {
	const target = info({
		name: '千千阙歌 (Live)',
		duration: 278000,
		album: { name: 'ELEMENTS -现场歌曲' },
		artists: [{ name: '张国荣' }],
		keyword: '千千阙歌 (Live) - 张国荣',
	})
	const live = candidate({
		name: '千千阙歌 (Live)', singer: '张国荣', albumName: 'ELEMENTS -现场歌曲', interval: 278,
	})
	assert.equal(match.pickCandidates([live], target).length, 1, '目标 Live 应能命中 Live')
	const liveByAlbum = candidate({
		name: '千千阙歌', singer: '张国荣', albumName: 'ELEMENTS -现场歌曲', interval: 278,
	})
	assert.equal(match.pickCandidates([liveByAlbum], target).length, 1, '专辑带现场标记也是 Live')
	const studio = candidate({
		name: '千千阙歌', singer: '张国荣', albumName: '宠爱', interval: 240,
	})
	assert.equal(match.pickCandidates([studio], target).length, 0, 'Live 目标不能被录音室版替代')
	assert.match(reasonOf(studio, target), /版本类型不一致/)

	const liveAlbumTarget = info({
		name: '今天等我来',
		duration: 332000,
		album: { name: 'DUO 陈奕迅2010演唱会' },
		artists: [{ name: '陈奕迅' }],
		keyword: '今天等我来 - 陈奕迅',
	})
	const liveAlbumCandidate = candidate({
		name: '今天等我来', singer: '陈奕迅', albumName: 'DUO 陈奕迅2010演唱会', interval: 332,
	})
	assert.equal(match.pickCandidates([liveAlbumCandidate], liveAlbumTarget).length, 1)
})

test('网易云别名参与搜索变体，可找回平台上的准确原版', () => {
	const target = info({
		name: '夜色',
		alias: ['Night Color'],
		artists: [{ name: '测试歌手' }],
		keyword: '夜色 - 测试歌手',
		duration: 200000,
		album: { name: '测试专辑' },
	})
	const variants = queryVariants(target)
	assert.equal(variants[0], '夜色 - 测试歌手')
	assert.ok(variants.includes('Night Color 测试歌手'))
	assert.ok(variants.includes('Night Color'))
	assert.ok(variants.length <= 8)

	const aliasItem = candidate({
		name: 'Night Color', singer: '测试歌手', albumName: '测试专辑', interval: 200,
	})
	assert.equal(match.pickCandidates([aliasItem], target).length, 1)
})

test('歌手英文/中文组合别名可匹配，但中文后缀账号不能冒充', () => {
	const gem = info({ artists: [{ name: 'G.E.M. 邓紫棋' }], name: '泡沫', duration: 260000, album: { name: 'Xposed' } })
	const gemCandidate = candidate({ name: '泡沫', singer: '邓紫棋', albumName: 'Xposed', interval: 260 })
	assert.equal(match.pickCandidates([gemCandidate], gem).length, 1)

	const target = info()
	const fan = candidate({ singer: '周杰伦粉丝团' })
	assert.equal(match.pickCandidates([fan], target).length, 0)
})