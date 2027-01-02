const find = require('./find')
const request = require('../request')
const quality = require('./lx/quality')

// 内部档位 -> 客户端 level 名。hook.js 的 actualQualityOf 会再映射回内部档位，
// 两边必须一一对应；24bit 没有客户端菜单入口，按无损显示。
const CLIENT_LEVEL_OF_QUALITY = {
	'32k': 'standard', '64k': 'standard', '128k': 'standard',
	'192k': 'higher', '256k': 'higher', '320k': 'exhigh',
	flac: 'lossless', flac24bit: 'lossless', '24bit': 'lossless',
	hires: 'hires', jyeffect: 'hires', jymaster: 'jymaster', master: 'jymaster',
	atmos: 'atmos', atmos_plus: 'atmos_plus', sky: 'sky', vivid: 'vivid',
}

// 音源已明确返回的容器/实测规格（FLAC 头、大小、声道的组合）足够完整时，
// 直接复用 LX 的探测结果组装响应，不再对同一个直链重复做一次 Range 探测。
const CANONICAL_BR = {
	'32k': 32000, '64k': 64000, '128k': 128000,
	'192k': 192000, '256k': 256000, '320k': 320000,
}
const hasDetailedAudio = result => {
	if (!result || !result.url) return false
	const size = Number(result.size) || 0
	if (!size) return false
	if (result.codec === 'flac') {
		return Boolean(Number(result.sampleRate) && Number(result.bitsPerSample) && Number(result.channels))
	}
	if (result.codec === 'mp3') {
		return Boolean(Number(result.br) || CANONICAL_BR[result.quality])
	}
	return false
}

const fromDetailed = (result, duration, trace) => {
	if (!hasDetailedAudio(result)) return null
	const song = {
		size: Number(result.size) || 0,
		br: Number(result.br) || null,
		url: result.url,
		md5: result.md5 || null,
		codec: result.codec,
		// 歌词回写需要知道这首歌实际由哪个平台、哪条条目供链；以前 fromDetailed
		// 只挑音频字段，会把 LX 结果的 platform/track 丢掉。
		platform: result.platform || null,
		quality: result.quality || null,
		track: result.track || null,
	}
	const seconds = duration > 0 ? (duration > 1000 ? duration / 1000 : duration) : 0
	if (result.codec === 'flac') {
		song.sampleRate = Number(result.sampleRate)
		song.bitsPerSample = Number(result.bitsPerSample)
		song.channels = Number(result.channels)
		if (!song.br && song.size && seconds) song.br = Math.round(song.size * 8 / seconds)
		const asked = quality.toStandardQuality(String((trace && trace.level) || '').toLowerCase())
		const delivered = quality.deliveredTier('flac', asked || 'flac', Object.assign({flac: true}, song))
		song.level = CLIENT_LEVEL_OF_QUALITY[delivered] || 'lossless'
		return song
	}
	const actualQuality = quality.toStandardQuality(String(result.actualQuality || result.quality || '').toLowerCase())
	const canonical = CANONICAL_BR[actualQuality]
	let kbps = song.br ? song.br / 1000 : (song.size && seconds ? song.size * 8 / seconds / 1000 : 0)
	if (canonical && (!kbps || Math.abs(kbps - canonical / 1000) <= canonical / 1000 * 0.3)) {
		song.br = canonical
		kbps = canonical / 1000
	}
	else if (!song.br && song.size && seconds) song.br = Math.round(song.size * 8 / seconds / 1000) * 1000
	if (kbps >= 320) song.level = '320k'
	else if (kbps >= 256) song.level = '256k'
	else if (kbps >= 192) song.level = '192k'
	else if (kbps >= 128) song.level = '128k'
	else if (kbps >= 64) song.level = '64k'
	else if (kbps > 0) song.level = '32k'
	return song
}

const provider = {
	netease: require('./netease'),
	qq: require('./qq'),
	xiami: require('./xiami'),
	baidu: require('./baidu'),
	kugou: require('./kugou'),
	kuwo: require('./kuwo'),
	migu: require('./migu'),
	joox: require('./joox'),
	youtube: require('./youtube'),
	lx: require('./lx')
}

const match = (id, source, trace) => {
	let meta = {}
	const candidate = (source || global.source || ['lx']).filter(name => name in provider)
	return find(id)
	.then(info => {
		meta = info
		return Promise.all(candidate.map(name => {
			const current = provider[name]
			if (typeof current.checkDetailed === 'function') return current.checkDetailed(info, trace).catch(() => {})
			return current.check(info, trace).catch(() => {})
		}))
	})
	.then(results => {
		results = results.filter(item => item)
		return Promise.all(results.map(item => {
			if (item && typeof item === 'object') {
				if (!item.url) return null
				const detailed = fromDetailed(item, meta.duration, trace)
				if (detailed) return detailed
				return check(item.url, meta.duration, trace)
			}
			return check(item, meta.duration, trace)
		}))
	})
	.then(songs => {
		songs = songs.filter(song => song.url)
		if (!songs.length) return Promise.reject()
		const winner = songs[0]
		// 供链成功时带出网易侧歌曲元数据：歌词绑定同平台条目/换源兜底选条都靠它。
		winner.meta = {
			id: meta.id,
			name: meta.name,
			singer: (Array.isArray(meta.artists) ? meta.artists : []).map(artist => artist && artist.name).filter(Boolean).join('、'),
			albumName: meta.album && meta.album.name ? meta.album.name : null,
			interval: meta.duration ? Math.round(meta.duration / 1000) : null,
		}
		console.log(`[${meta.id}] ${meta.name}\n${winner.url}`)
		return winner
	})
}

const check = (url, duration, trace) => {
	const song = {size: 0, br: null, url: null, md5: null}
	const wantedLevel = trace && trace.level
	let responseType = ''
	let response = null
	let pending = null
	let timer = null
	return new Promise((resolve, reject) => {
		pending = request('GET', url, {'range': 'bytes=0-8191'})
		pending.then(resolve, reject)
		// 与 request 的全局预算取较短值；结束时必须清理，避免每次探测遗留 5s 定时器。
		timer = setTimeout(() => {
			const error = Object.assign(new Error('probe timeout'), {code: 'ETIMEDOUT'})
			if (response) response.destroy()
			if (typeof pending.cancel === 'function') pending.cancel(error)
			reject(error)
		}, 5000)
		if (typeof timer.unref === 'function') timer.unref()
	})
	.then(value => {
		response = value
		if (!response.statusCode.toString().startsWith('2')) return Promise.reject()
		const type = String(response.headers['content-type'] || '')
		responseType = type
		if (/json|html|xml|text\/plain/i.test(type)) return Promise.reject()
		// Keep the container known even when the ranged body cannot be decoded
		// (some CDNs answer the HEAD but not a usable 8KB range). Without this,
		// a FLAC served from a URL without a .flac suffix is mislabeled MP3 by
		// the response patcher, and the client refuses the Hi-Res switch.
		if (/flac/i.test(type)) song.codec = 'flac'
		// 部分 CDN 把 .flac 标成 audio/mpeg 或 octet-stream；URL 后缀仍是可靠信号，
		// 否则下面的 MP3 码率回填会把无损文件误标成 320k，进而让客户端显示错误档位。
		if (!song.codec && /\.flac(?:[?#]|$)/i.test(url)) song.codec = 'flac'
		if (url.includes('qq.com'))
			song.md5 = response.headers['server-md5']
		else if (url.includes('xiami.net') || url.includes('qianqian.com'))
			song.md5 = String(response.headers['etag'] || '').replace(/"/g, '').toLowerCase()
		song.size = parseInt((response.headers['content-range'] || '').split('/').pop() || response.headers['content-length']) || 0
		song.url = response.url.href
		// 30 秒试听经常伪装成正常 200：文件只有几十 KB，但 duration 仍是整首歌。
		// 用“文件大小 + 歌曲时长”反算实际码率，低于 24kbps 直接判为截断/试听，
		// 不能把它交给客户端当成一首完整歌曲。
		if (song.size && duration > 0) {
			const seconds = duration > 1000 ? duration / 1000 : duration
			const kbps = Math.round(song.size * 8 / seconds / 1000)
			if (kbps < 24) return Promise.reject(new Error(`疑似试听/截断：文件仅约 ${kbps} kbps`))
		}
		// 不能只看 content-length 字符串是否严格等于 '8192'：CDN 常用 chunked、
		// 压缩或返回更长的 range，一旦不等于就整段 decode 被跳过，song.br /
		// song.level 全部丢失，hook.js 会把它回退成 128000/standard，客户端
		// 永远显示"标准音质"并拒绝切换到用户所选档位。这里统一取 body 后
		// 由 decode 自己按魔数判断，取不到就用已知信息给出保守估计。
		return response.body(true, 256 * 1024).catch(() => null)
	})
	.then(data => {
		const decoded = data && decode(data)
		if (decoded) {
			song.codec = decoded.codec
			song.sampleRate = decoded.sampleRate
			song.bitsPerSample = decoded.bitsPerSample
			song.channels = decoded.channels
			song.br = decoded.bitrate || null
			// FLAC 的码率不是常量；用完整文件大小和歌曲时长估算，
			// 这样 24bit/192kHz 母带不会被一律标成 999kbps/lossless。
			if (song.codec === 'flac' && song.size && duration > 0) {
				const seconds = duration > 1000 ? duration / 1000 : duration
				song.br = Math.round(song.size * 8 / seconds)
			}
			if (song.codec === 'flac') {
				// 按 STREAMINFO 实测规格回显档位，并以“客户端点名档位”为上限：
				// 点无损拿到 24bit/192 仍回 lossless（不越级冒充母带）；点母带
				// 只拿到 16bit/44.1k 则回 lossless（明确降级）。绝不再按 wantedLevel
				// 直接写，避免 128k MP3 / 普通 FLAC 被标成 hires/master。
				const asked = quality.toStandardQuality(String(wantedLevel || '').toLowerCase())
				// decode() 返回的是 codec 字段，不是 flac:true；这里补齐标记，
				// 否则 deliveredTier 会把 FLAC 当成非 FLAC，母带实测被回显成 320k。
				const delivered = quality.deliveredTier('flac', asked || 'flac', Object.assign({flac: true}, song))
				song.level = CLIENT_LEVEL_OF_QUALITY[delivered] || 'lossless'
			}
		}
		if (!song.level && song.codec === 'flac') {
			// 响应声明/后缀是 FLAC 但 range 头不足以解析 STREAMINFO 时，按无损
			// 保守标记；不再回填请求档位，避免把普通 FLAC 标成 hires/master。
			song.level = 'lossless'
			if (!song.br && song.size && duration > 0) {
				const seconds = duration > 1000 ? duration / 1000 : duration
				song.br = Math.round(song.size * 8 / seconds)
			}
		}
		if (!song.level) {
			// MP3 的档位必须由实测码率决定。以前这里直接用 wantedLevel 兜底，
			// 会把 128k MP3 标成 higher，客户端和日志都误以为切到了 192k。
			if (song.codec === 'mp3' || /audio\/mpeg|octet-stream/i.test(responseType)) {
				const seconds = duration > 0 ? (duration > 1000 ? duration / 1000 : duration) : 0
				const kbps = song.br ? song.br / 1000 : (song.size && seconds ? Math.round(song.size * 8 / seconds / 1000) : 0)
				if (kbps >= 320) song.level = '320k'
				else if (kbps >= 256) song.level = '256k'
				else if (kbps >= 192) song.level = '192k'
				else if (kbps >= 128) song.level = '128k'
				else if (kbps >= 64) song.level = '64k'
				else if (kbps > 0) song.level = '32k'
			}
		}
	})
	.catch(() => {
		if (response && typeof response.destroy === 'function') response.destroy()
		// 探测失败不再用请求档位兜底：只按 URL 后缀给保守档位，宁可显示
		// 无损也不把未知文件标成 hires/master 造成假“切档成功”。
		if (!song.level && song.url) {
			if (/\.flac(?:[?#]|$)/i.test(song.url)) song.level = 'lossless'
			else if (song.size && duration > 0) {
				const seconds = duration > 1000 ? duration / 1000 : duration
				const kbps = Math.round(song.size * 8 / seconds / 1000)
				if (kbps >= 320) song.level = '320k'
				else if (kbps >= 192) song.level = '192k'
				else if (kbps > 0) song.level = '128k'
			}
		}
	})
	.then(() => {
		if (timer) clearTimeout(timer)
		if (!song.url && response && typeof response.destroy === 'function') response.destroy()
		return song
	})
}

const decode = buffer => {
	const map = {
		3: {
			3: ['free', 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 'bad'],
			2: ['free', 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 'bad'],
			1: ['free', 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 'bad']
		},
		2: {
			3: ['free', 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 'bad'],
			2: ['free', 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 'bad']
		}
	}
	map[2][1] = map[2][2]
	map[0] = map[2]

	let pointer = 0
	if (buffer.slice(0, 4).toString() === 'fLaC') {
		const sampleRate = buffer.length >= 42
			? (buffer[18] << 12) | (buffer[19] << 4) | ((buffer[20] & 0xF0) >> 4)
			: null
		const channels = buffer.length >= 42 ? ((buffer[20] & 0x0E) >> 1) + 1 : null
		const bitsPerSample = buffer.length >= 42
			? (((buffer[20] & 0x01) << 4) | ((buffer[21] & 0xF0) >> 4)) + 1
			: null
		return {codec: 'flac', sampleRate, channels, bitsPerSample}
	}
	if (buffer.slice(0, 3).toString() === 'ID3') {
		pointer = 6
		const size = buffer.slice(pointer, pointer + 4).reduce((summation, value, index) => summation + (value & 0x7f) << (7 * (3 - index)), 0)
		pointer = 10 + size
	}
	const header = buffer.slice(pointer, pointer + 4)

	// https://www.allegro.cc/forums/thread/591512/674023
	if (
		header.length === 4 &&
		header[0] === 0xff &&
		((header[1] >> 5) & 0x7) === 0x7 &&
		((header[1] >> 1) & 0x3) !== 0 &&
		((header[2] >> 4) & 0xf) !== 0xf &&
		((header[2] >> 2) & 0x3) !== 0x3
	) {
		const version = (header[1] >> 3) & 0x3
		const layer = (header[1] >> 1) & 0x3
		const bitrate = header[2] >> 4
		const value = map[version][layer][bitrate]
		return value && value !== 'free' && value !== 'bad'
			? {codec: 'mp3', bitrate: value * 1000}
			: {codec: 'mp3'}
	}
}

module.exports = match
module.exports.check = check
module.exports.fromDetailed = fromDetailed