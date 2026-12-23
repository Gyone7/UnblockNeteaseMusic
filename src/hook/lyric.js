'use strict'

// 歌词回写：客户端请求 /api/song/lyric/v1 时，按这首歌“实际供音频的平台”
// 去拿同一条目的歌词，替换 lrc/yrc/tlyric 后按原编码回包。
// 任何异常都回退为原样透传，不影响播放。
const crypto = require('../crypto')
const request = require('../request')
const logs = require('../admin/logs')
const lyrics = require('../provider/lyrics')

const LYRIC_PATHS = new Set(['/api/song/lyric', '/api/song/lyric/v1'])
const BODY_LIMIT = 4 * 1024 * 1024

const isLyricPath = path => LYRIC_PATHS.has(String(path || ''))

const readJson = buffer => {
	const patch = string => string.replace(/([^\\]"\s*:\s*)(\d{16,})(\s*[}|,])/g, '$1"$2"$3')
	try { return { json: JSON.parse(patch(buffer.toString())), encrypted: false } }
	catch (error) {
		const decrypted = crypto.eapi.decrypt(buffer).toString()
		return { json: JSON.parse(patch(decrypted)), encrypted: true }
	}
}

const rewrite = (json, lyric) => {
	const versionOf = value => (value && typeof value === 'object' && value.version) || 0
	const next = Object.assign({}, json)
	next.lrc = { version: versionOf(json.lrc) || 1, lyric: lyric.lrc }
	next.yrc = { version: versionOf(json.yrc) || 1, lyric: lyric.yrc || '' }
	next.tlyric = { version: versionOf(json.tlyric), lyric: lyric.tlyric || '' }
	if (json.romalrc) next.romalrc = { version: versionOf(json.romalrc), lyric: lyric.romalrc || '' }
	// 旧客户端的 klyric 用另一套时间轴，换词后必须清空，否则会和 lrc 打架。
	if (json.klyric) next.klyric = { version: versionOf(json.klyric), lyric: '' }
	return next
}

const handle = async ctx => {
	const { netease, proxyRes, log } = ctx
	if (!proxyRes || proxyRes.statusCode !== 200) return false
	if (!netease || !isLyricPath(netease.path)) return false
	const trackId = netease.param && netease.param.id
	if (!trackId) return false
	const buffer = await request.read(proxyRes, true, BODY_LIMIT)
	if (!buffer || !buffer.length) return false
	proxyRes.body = buffer
	let parsed = null
	try { parsed = readJson(buffer) }
	catch (error) { return false }
	const lyric = await lyrics.resolve(trackId)
	if (!lyric || !lyric.lrc) return false
	// 网易云本身就是客户端的歌词源，不需要再回写一次。
	if (lyric.platform === 'wy') return false
	const next = rewrite(parsed.json, lyric)
	const body = Buffer.from(JSON.stringify(next))
	proxyRes.body = parsed.encrypted ? crypto.eapi.encrypt(body) : body
	if (log && log.rid) {
		logs.update(log.rid, {
			lyricSource: lyric.platform,
			lyricLines: lyric.lrc.split('\n').filter(line => /\[\d{1,3}:\d{1,2}/.test(line)).length,
			responseContentType: 'application/json（歌词已回写）',
		})
	}
	return true
}

module.exports = { isLyricPath, handle, rewrite, readJson }