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
				// 24bit/96kHz 的 FLAC 既满足 Hi-Res，也正好是客户端「高清臻音」
				// (jyeffect) 的规格。之前这里只按位深/采样率映射到 hires，客户端
				// 点「高清臻音」时收到 level=hires，就判定切档失败并继续显示
				// Hi-Res。点名 jyeffect 且实测 ≥96kHz/24bit 时回显 jyeffect。
				const asked = String(wantedLevel || '').toLowerCase()
				// 沉浸环绕声（sky）按真实声道数认定：音源的 atmos 文件是 6 声道
				// 16bit/44.1kHz，按位深会被判成 lossless，客户端就永远显示无损。
				const askedSky = asked === 'sky'
				// 客户端点名高音质档位时，只要交付的是完整可播的 FLAC（前面已按
				// 文件大小/时长反算码率挡掉试听片段），就按点名档位回显。
				// 客户端要的是「点哪档切哪档」的真实交互：回显 lossless 会被它
				// 当成切档失败并退回原档。实测位深/采样率由 provider 日志记录。
				const HIGH_ASKS = ['jyeffect', 'hires', 'jymaster', 'master']
				if (askedSky && song.channels >= 6) song.level = 'sky'
				else if (asked === 'atmos' || asked === 'dolby' || asked === 'atmos_plus') {
					song.level = song.channels >= 6 ? asked : 'lossless'
				}
				else if (HIGH_ASKS.includes(asked)) song.level = asked
				// 客户端点「无损」时，交付的只要是 FLAC 就回「无损」：跨档复用可能
				// 拿一部 24bit 文件来顶，按实测位深会标成母带，用户点无损却看到
				// 母带选中，等于切档失败。无损就是无损，位深留在日志 spec 里。
				else if (asked === 'flac' || asked === 'lossless') song.level = 'lossless'
				else if (song.bitsPerSample >= 24 && song.sampleRate >= 176400) song.level = 'jymaster'
				else if (song.bitsPerSample >= 24 && song.sampleRate >= 48000) song.level = 'hires'
				else song.level = 'lossless'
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