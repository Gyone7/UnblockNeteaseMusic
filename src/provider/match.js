const find = require('./find')
const request = require('../request')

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
		return Promise.all(candidate.map(name => provider[name].check(info, trace).catch(() => {})))
	})
	.then(urls => {
		urls = urls.filter(url => url)
		return Promise.all(urls.map(url => check(url, meta.duration, trace)))
	})
	.then(songs => {
		songs = songs.filter(song => song.url)
		if (!songs.length) return Promise.reject()
		console.log(`[${meta.id}] ${meta.name}\n${songs[0].url}`)
		return songs[0]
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
		if (url.includes('qq.com'))
			song.md5 = response.headers['server-md5']
		else if (url.includes('xiami.net') || url.includes('qianqian.com'))
			song.md5 = String(response.headers['etag'] || '').replace(/"/g, '').toLowerCase()
		song.size = parseInt((response.headers['content-range'] || '').split('/').pop() || response.headers['content-length']) || 0
		song.url = response.url.href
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
			song.br = decoded.bitrate || null
			// FLAC 的码率不是常量；用完整文件大小和歌曲时长估算，
			// 这样 24bit/192kHz 母带不会被一律标成 999kbps/lossless。
			if (song.codec === 'flac' && song.size && duration > 0) {
				const seconds = duration > 1000 ? duration / 1000 : duration
				song.br = Math.round(song.size * 8 / seconds)
			}
			if (song.codec === 'flac') {
				if (song.bitsPerSample >= 24 && song.sampleRate >= 176400) song.level = 'jymaster'
				else if (song.bitsPerSample >= 24 && song.sampleRate >= 48000) song.level = 'hires'
				else song.level = 'lossless'
			}
		}
		if (!song.level && /flac/i.test(responseType)) {
			// 响应声明是 FLAC 但 range 头不足以解析 STREAMINFO 时，至少按
			// 无损标记，避免客户端拿到 standard/128k 的错误档位。
			song.codec = song.codec || 'flac'
			song.level = song.level || wantedLevel || 'lossless'
			if (!song.br && song.size && duration > 0) {
				const seconds = duration > 1000 ? duration / 1000 : duration
				song.br = Math.round(song.size * 8 / seconds)
			}
		}
		if (!song.level && wantedLevel) song.level = wantedLevel
	})
	.catch(() => {
		if (response && typeof response.destroy === 'function') response.destroy()
		// 取链失败也把请求档位作为兜底 level 留下，避免 hook 回退成 standard
		if (!song.level && wantedLevel) song.level = wantedLevel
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