#!/usr/bin/env node
'use strict'

// 模拟网易云客户端逐首播放 / 切档，核对“请求档位 -> 回显档位 -> 实际文件规格”。
// 用法：
//   node scripts/simulate-client-quality.js [--proxy http://127.0.0.1:8080]
//        [--admin http://127.0.0.1:8088] [--out docs/result.json]
// 默认针对本机代理；测试远端时显式传 --proxy / --admin。
//
// 只读取播放取链接口和日志，不修改任何服务配置。

const http = require('http')
const https = require('https')
const fs = require('fs')
const path = require('path')
const { URL } = require('url')

const args = process.argv.slice(2)
const argValue = (name, fallback) => {
	const index = args.indexOf(name)
	if (index >= 0 && args[index + 1]) return args[index + 1]
	const eq = args.find(item => item.startsWith(name + '='))
	return eq ? eq.slice(name.length + 1) : fallback
}

const PROXY = new URL(argValue('--proxy', process.env.SIM_PROXY || 'http://127.0.0.1:8080'))
const ADMIN = new URL(argValue('--admin', process.env.SIM_ADMIN || 'http://127.0.0.1:8088'))
const OUT = argValue('--out', path.join(__dirname, '..', 'docs', `音质滑档模拟-${dateStamp()}.json`))
const CLIENT_UA = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.43.205627'

function dateStamp() {
	const now = new Date()
	const pad = value => String(value).padStart(2, '0')
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
}

const SONGS = [
	{ id: 188429, name: '我真的受伤了', singer: '张学友' },
	{ id: 156915, name: '挪威的森林', singer: '伍佰' },
	{ id: 287071, name: '漩涡', singer: '孙燕姿' },
	{ id: 1303464858, name: '于是', singer: '郑润泽' },
	{ id: 25640791, name: '心的距离', singer: '陈奕迅' },
	{ id: 347230, name: '海阔天空', singer: 'Beyond' },
	{ id: 1330348068, name: '起风了', singer: '买辣椒也用券' },
]

// 从低到高切档，复现客户端在同一首歌上切换音质的路径（5 档：标准/极高/无损/Hi-Res/母带）。
const LEVELS = [
	{ level: 'standard', encodeType: 'mp3', quality: '128k' },
	{ level: 'exhigh', encodeType: 'mp3', quality: '320k' },
	{ level: 'lossless', encodeType: 'flac', quality: 'flac' },
	{ level: 'hires', encodeType: 'flac', quality: 'hires' },
	{ level: 'jymaster', encodeType: 'flac', quality: 'jymaster' },
]

const RANK = require('../src/quality-meta').QUALITY_RANK

// 与 src/provider/lx/quality.js 的 specTierOf 保持一致。
const specTierOf = spec => {
	if (!spec || !spec.flac) return null
	const bits = Number(spec.bitsPerSample) || 0
	const rate = Number(spec.sampleRate) || 0
	const channels = Number(spec.channels) || 0
	if (channels >= 6) return 'sky'
	if (bits >= 24 && rate >= 176400) return 'jymaster'
	if (bits >= 24 && rate >= 48000) return 'hires'
	if (bits >= 24) return 'flac24bit'
	return 'flac'
}

const normalizeQuality = value => {
	const text = String(value || '').toLowerCase()
	const aliases = { flac24bit: 'flac24bit', '24bit': 'flac24bit', master: 'jymaster', hi_res: 'hires', 'hi-res': 'hires', jyeffect: 'hires' }
	return aliases[text] || text
}

const meets = (actualSpecTier, requestedQuality) => {
	const have = normalizeQuality(actualSpecTier)
	const want = normalizeQuality(requestedQuality)
	if (!have || !want) return null
	if (want === 'jymaster') return have === 'jymaster'
	if (want === 'hires') return RANK[have] >= RANK.hires
	if (want === 'flac') return RANK[have] >= RANK.flac
	if (want === '320k') return RANK[have] >= RANK['320k']
	return RANK[have] >= (RANK[want] || 0)
}

const httpRequest = (options, body = null) => new Promise((resolve, reject) => {
	const transport = options.protocol === 'https:' ? https : http
	const req = transport.request(options, res => {
		const chunks = []
		res.on('data', chunk => chunks.push(chunk))
		res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
	})
	req.setTimeout(Number(options.timeoutMs) || 180000, () => req.destroy(new Error('timeout')))
	req.on('error', reject)
	if (body) req.write(body)
	req.end()
})

const requestPlayback = async (song, level) => {
	const query = `ids=${encodeURIComponent(`[${song.id}]`)}&level=${encodeURIComponent(level.level)}&encodeType=${encodeURIComponent(level.encodeType)}`
	const options = {
		protocol: PROXY.protocol,
		hostname: PROXY.hostname,
		port: PROXY.port || 80,
		method: 'POST',
		path: `http://music.163.com/api/song/enhance/player/url/v1?${query}`,
		headers: {
			Host: 'music.163.com',
			'Content-Type': 'application/x-www-form-urlencoded',
			'Content-Length': 0,
			'User-Agent': CLIENT_UA,
		},
		timeoutMs: 180000,
	}
	const response = await httpRequest(options)
	let json = null
	try { json = JSON.parse(response.body.toString('utf8')) } catch (error) {}
	const item = json && Array.isArray(json.data) ? json.data[0] : null
	return { status: response.status, item, raw: response.body.toString('utf8').slice(0, 2000) }
}

const adminGet = async pathname => {
	const options = {
		protocol: ADMIN.protocol,
		hostname: ADMIN.hostname,
		port: ADMIN.port || 80,
		method: 'GET',
		path: pathname,
		headers: { 'User-Agent': CLIENT_UA },
		timeoutMs: 15000,
	}
	const response = await httpRequest(options)
	return JSON.parse(response.body.toString('utf8'))
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

const findLog = async (song, since) => {
	for (let attempt = 0; attempt < 12; attempt += 1) {
		try {
			const data = await adminGet('/api/logs?filter=playback&limit=80')
			const candidates = (data.items || []).filter(item =>
				Array.isArray(item.trackIds) && item.trackIds.map(String).includes(String(song.id))
				&& Number(item.at) >= since - 2000
			)
			if (candidates.length) {
				candidates.sort((a, b) => Number(a.at) - Number(b.at))
				return candidates[candidates.length - 1]
			}
		}
		catch (error) {}
		await wait(500)
	}
	return null
}

const fetchLogDetail = async rid => {
	if (!rid) return null
	try {
		const data = await adminGet(`/api/logs/detail?rid=${encodeURIComponent(rid)}`)
		return data && data.item ? data.item : null
	}
	catch (error) {
		return null
	}
}

// 读取文件头，解析 FLAC STREAMINFO；MP3 解析首帧码率。
const probeAudio = async (rawUrl, typeHint) => {
	if (!rawUrl) return { ok: false, error: 'no-url' }
	let url = new URL(rawUrl)
	for (let redirect = 0; redirect < 4; redirect += 1) {
		const options = {
			protocol: url.protocol,
			hostname: url.hostname,
			port: url.port || undefined,
			method: 'GET',
			path: url.pathname + url.search,
			headers: {
				'User-Agent': CLIENT_UA,
				Range: 'bytes=0-262143',
				Referer: 'https://music.163.com/',
			},
			timeoutMs: 20000,
		}
		try {
			const response = await new Promise((resolve, reject) => {
				const transport = url.protocol === 'https:' ? https : http
				const req = transport.request(options, res => {
					const chunks = []
					let captured = 0
					res.on('data', chunk => {
						chunks.push(chunk)
						captured += chunk.length
						if (captured >= 262144) {
							res.destroy()
							resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) })
						}
					})
					res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }))
					res.on('error', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }))
				})
				req.setTimeout(20000, () => req.destroy(new Error('probe-timeout')))
				req.on('error', reject)
				req.end()
			})
			if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
				url = new URL(response.headers.location, url)
				continue
			}
			const buffer = response.buffer
			const result = { ok: true, httpStatus: response.status, contentType: response.headers['content-type'] || null, bytes: buffer.length, spec: null, format: null, bitrateKbps: null }
			if (buffer.length >= 42 && buffer.slice(0, 4).toString('ascii') === 'fLaC') {
				const x = buffer.readBigUInt64BE(18)
				const sampleRate = Number((x >> 44n) & 0xfffffn)
				const channels = Number((x >> 41n) & 0x7n) + 1
				const bitsPerSample = Number((x >> 36n) & 0x1fn) + 1
				const totalSamples = x & 0xfffffffffn
				result.format = 'flac'
				result.spec = { flac: true, sampleRate, channels, bitsPerSample, totalSamples: Number(totalSamples) }
				result.specTier = specTierOf(result.spec)
			}
			else {
				const id3Size = buffer.length >= 10 && buffer.slice(0, 3).toString('ascii') === 'ID3'
					? ((buffer[6] & 0x7f) << 21 | (buffer[7] & 0x7f) << 14 | (buffer[8] & 0x7f) << 7 | (buffer[9] & 0x7f)) + 10
					: 0
				const offset = id3Size
				if (buffer.length >= offset + 4 && buffer[offset] === 0xff && (buffer[offset + 1] & 0xe0) === 0xe0) {
					const versionBits = (buffer[offset + 1] >> 3) & 0x3
					const layerBits = (buffer[offset + 1] >> 1) & 0x3
					const bitrateIndex = (buffer[offset + 2] >> 4) & 0xf
					const sampleRateIndex = (buffer[offset + 2] >> 2) & 0x3
					const bitrateTable = versionBits === 3
						? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
						: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
					const sampleRateTable = [44100, 48000, 32000, 0]
					result.format = 'mp3'
					result.bitrateKbps = bitrateTable[bitrateIndex] || null
					result.spec = {
						mp3: true,
						bitrateKbps: result.bitrateKbps,
						sampleRate: sampleRateTable[sampleRateIndex] || null,
						layer: layerBits ? 4 - layerBits : null,
					}
				}
				else result.format = typeHint || 'unknown'
			}
			return result
		}
		catch (error) {
			return { ok: false, error: error.message }
		}
	}
	return { ok: false, error: 'too-many-redirects' }
}

const formatSpec = spec => {
	if (!spec) return null
	if (spec.flac) return `${spec.bitsPerSample}bit/${Math.round(spec.sampleRate / 100) / 10}kHz/${spec.channels}ch`
	if (spec.mp3) return `MP3 ${spec.bitrateKbps || '?'}kbps/${Math.round((spec.sampleRate || 0) / 100) / 10}kHz`
	return null
}

const main = async () => {
	const startedAt = Date.now()
	const results = []
	const songFilter = argValue('--songs', '').split(',').map(value => value.trim()).filter(Boolean)
	const levelFilter = argValue('--levels', '').split(',').map(value => value.trim()).filter(Boolean)
	const songs = songFilter.length ? SONGS.filter(song => songFilter.includes(String(song.id))) : SONGS
	const levels = levelFilter.length ? LEVELS.filter(level => levelFilter.includes(level.level)) : LEVELS
	console.log(`proxy=${PROXY.href} admin=${ADMIN.href}`)
	console.log(`songs=${songs.length} levels=${levels.map(level => level.level).join(',')}`)
	let index = 0
	for (const song of songs) {
		for (const level of levels) {
			index += 1
			const label = `[${index}/${songs.length * levels.length}] ${song.name}(${song.id}) ${level.level}`
			const since = Date.now()
			let playback = null
			let error = null
			try {
				playback = await requestPlayback(song, level)
			}
			catch (err) {
				error = err.message
			}
			const item = playback && playback.item
			let log = null
			let detail = null
			if (item) {
				log = await findLog(song, since)
				if (log && log.rid) detail = await fetchLogDetail(log.rid)
			}
			const probe = item && item.url ? await probeAudio(item.url, item.type) : null
			const sysSpecMatch = detail && Array.isArray(detail.matches)
				? detail.matches.map(match => match && match.spec).filter(Boolean)[0] || null
				: null
			const spec = (probe && probe.spec) || sysSpecMatch || null
			const actualSpecTier = specTierOf(spec)
			const respondedLevel = item && item.level || null
			const responseMeets = meets(actualSpecTier, level.quality)
			const row = {
				at: Date.now(),
				song: song.name,
				songId: song.id,
				singer: song.singer,
				requestedLevel: level.level,
				requestedQuality: level.quality,
				httpStatus: playback && playback.status,
				code: item && item.code,
				responseLevel: respondedLevel,
				responseBr: item && item.br,
				responseSize: item && item.size,
				responseType: item && item.type,
				freeTrial: Boolean(item && item.freeTrialInfo),
				urlHost: item && item.url ? new URL(item.url).hostname : null,
				probe: probe && {
					ok: probe.ok,
					format: probe.format,
					httpStatus: probe.httpStatus,
					contentType: probe.contentType,
					spec: probe.spec || null,
					specTier: probe.specTier || null,
					specLabel: formatSpec(probe.spec || sysSpecMatch),
					bitrateKbps: probe.bitrateKbps || null,
					error: probe.error || null,
				},
				systemSpec: sysSpecMatch,
				actualSpecTier,
				actualSpecLabel: formatSpec(spec),
				responseLabelMatchesSpec: responseMeets,
				log: log && {
					rid: log.rid,
					at: log.at,
					cached: log.cached,
					source: log.source,
					platform: log.platform,
					quality: log.quality,
					requestedQuality: log.requestedQuality,
					requestedLevel: log.requestedLevel,
					degraded: log.degraded,
					delivery: log.delivery,
					attempts: log.attempts,
					durationMs: log.durationMs,
					tried: log.tried,
				},
				detailMatches: detail && Array.isArray(detail.matches) ? detail.matches.map(match => ({
					source: match.source,
					platform: match.platform,
					quality: match.quality,
					requestedQuality: match.requestedQuality,
					spec: match.spec || null,
					cached: Boolean(match.cached),
					fallback: match.fallback || null,
					ok: Boolean(match.ok),
				})) : [],
				error,
			}
			results.push(row)
			const parts = [
				label,
				error ? `ERR ${error}` : `http=${row.httpStatus} code=${row.code}`,
				`resp=${row.responseLevel || '-'}`,
				`spec=${row.actualSpecLabel || '-'}(${row.actualSpecTier || '?'})`,
				`match=${row.responseLabelMatchesSpec === null ? '?' : row.responseLabelMatchesSpec}`,
				`cached=${row.log ? row.log.cached : '?'}`,
				`src=${row.log && row.log.source ? row.log.source : '-'}/${row.log && row.log.platform || '-'}`,
				`ms=${row.log && row.log.durationMs != null ? row.log.durationMs : '-'}`,
			]
			console.log(parts.join(' | '))
			await wait(400)
		}
	}
	const summary = {
		startedAt,
		finishedAt: Date.now(),
		proxy: PROXY.href,
		admin: ADMIN.href,
		total: results.length,
		ok: results.filter(row => row.code === 200 && row.responseLevel).length,
		failed: results.filter(row => !row.code || row.code !== 200).length,
		labelMatchesSpec: results.filter(row => row.responseLabelMatchesSpec === true).length,
		labelAboveSpec: results.filter(row => row.responseLabelMatchesSpec === false).length,
		unknownSpec: results.filter(row => row.responseLabelMatchesSpec === null).length,
		responseLevelCounts: results.reduce((map, row) => {
			const key = row.responseLevel || 'none'
			map[key] = (map[key] || 0) + 1
			return map
		}, {}),
		requestLevelCounts: results.reduce((map, row) => {
			map[row.requestedLevel] = (map[row.requestedLevel] || 0) + 1
			return map
		}, {}),
	}
	fs.mkdirSync(path.dirname(OUT), { recursive: true })
	fs.writeFileSync(OUT, JSON.stringify({ summary, results }, null, 2))
	console.log('---SUMMARY---')
	console.log(JSON.stringify(summary, null, 2))
	console.log(`saved: ${OUT}`)
}

main().catch(error => {
	console.error(error)
	process.exit(1)
})
