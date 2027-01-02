// 歌词兜底：移植 LX Music 的“换源找词”逻辑。
// 当前平台取不到（无歌词 / 无时间轴 / 请求失败）时，按 LX 的 matchMusic 规则
// 去其它平台搜同名同歌手同版本同长度的条目，再取那个条目的歌词；全程受总超时约束。
const config = require('../../config')
const searchers = require('../lx/searchers')
const { pickBest } = require('./match')
const { swallow } = require('../../util/swallow')

// 网易云音频不需要换源：客户端本来就是网易歌词。
const ORDER = ['kw', 'kg', 'tx', 'mg']

const withTimeout = (promise, ms, label) => {
	if (!Number.isFinite(ms) || ms <= 0) return promise
	let timer = null
	const timeout = new Promise((resolve, reject) => {
		timer = setTimeout(() => reject(new Error(label + ' 超时')), ms)
		if (typeof timer.unref === 'function') timer.unref()
	})
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const attempt = async (platform, track, fetcher) => {
	if (!fetcher || !track) return null
	try {
		const lyric = await fetcher.fetchLyric(track)
		return lyric ? { platform, track, lyric } : null
	}
	catch (error) {
		swallow('provider/lyrics/fallback.js#' + platform, error)
		return null
	}
}

const resolve = async (entry, fetchers) => {
	if (!entry || !entry.platform) return null
	const deadline = Date.now() + config.lyrics.timeoutMs
	const remaining = () => Math.max(0, deadline - Date.now())

	const primary = await attempt(entry.platform, entry.track, fetchers[entry.platform])
	if (primary) return primary

	const info = entry.song
	if (!info || !info.name) return null
	// 精确条目取词失败时，连主平台也允许按「歌名+歌手+时长」重新选一次条目；
	// 这样旧 URL 缓存里缺 hash/songmid 时仍能拿到同平台歌词。
	const tried = new Set(['wy'])
	for (const platform of [entry.platform, ...ORDER]) {
		if (tried.has(platform)) continue
		tried.add(platform)
		// 部分平台（如酷狗）对「歌名 + 歌手」的搜索会跑偏，与 LX 一致：先整串搜，
		// 没有再只用歌名搜一次，候选仍要过严格匹配。
		const queries = [`${info.name} ${info.singer || ''}`.trim(), String(info.name || '').trim()]
			.filter((query, index, list) => query && list.indexOf(query) === index)
		for (const query of queries) {
			if (remaining() < 500) break
			let list = []
			try {
				list = await withTimeout(
					Promise.resolve().then(() => searchers[platform](query, 1, 20)),
					Math.min(2000, remaining()),
					'歌词换源搜索'
				)
			}
			catch (error) {
				swallow('provider/lyrics/fallback.js#search-' + platform, error)
				continue
			}
			const best = pickBest(info, list)
			if (!best) continue
			if (remaining() < 300) break
			const lyric = await withTimeout(
				attempt(platform, best, fetchers[platform]),
				Math.min(2500, remaining()),
				'歌词换源抓取'
			).catch(() => null)
			if (lyric) return lyric
		}
	}
	return null
}

module.exports = { resolve, ORDER }