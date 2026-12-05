const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')
const dns = require('dns')
const net = require('net')
const crypto = require('crypto')

const sources = require('./sources')
const sourceService = require('./source-service')
const scriptInfo = require('../provider/lx/script-info')

// LX Music sources carry a small comment header:
//   @name, @description, @version, @author, @homepage ...
// `@update_url` is a project extension used by this admin panel; official
// source updates are announced by the `updateAlert` runtime event.
// The update URL normally returns JSON: { version, updateUrl, description }.
// updateUrl may be a direct .js download (auto-updatable) or a document page
// (manual update; the UI opens it instead of pretending it can replace code).
const CHECK_TTL = 5 * 60 * 1000
const MAX_SOURCE_BYTES = 8 * 1024 * 1024
const metaCache = new Map()
const manifestCache = new Map()

const cleanValue = value => String(value || '').trim()

const parseHeader = content => {
	const parsed = scriptInfo.parseHeader(content)
	return Object.assign({}, parsed, {
		displayName: parsed.name || null,
	})
}

const metaOf = name => {
	const entry = sources.resolveEntry(name)
	if (!entry) return null
	const cached = metaCache.get(entry.name)
	if (cached && cached.mtime === entry.mtime) return cached.meta
	let content = ''
	try { content = fs.readFileSync(entry.path, 'utf8').slice(0, 8192) } catch (error) {}
	const meta = parseHeader(content)
	metaCache.set(entry.name, { mtime: entry.mtime, meta })
	return meta
}

const versionParts = version => {
	const text = cleanValue(version).replace(/^v/i, '')
	const numbers = text.match(/\d+/g)
	return numbers ? numbers.map(Number) : []
}

const compareVersions = (left, right) => {
	const a = versionParts(left)
	const b = versionParts(right)
	if (!a.length || !b.length) return 0
	const length = Math.max(a.length, b.length)
	for (let i = 0; i < length; i++) {
		const x = a[i] || 0
		const y = b[i] || 0
		if (x !== y) return x > y ? 1 : -1
	}
	return 0
}

const isHttpUrl = value => {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  }
  catch (error) {
    return false
  }
}

const isDirectSourceLink = value => {
	try {
		const parsed = new URL(value)
		return /\.js$/i.test(parsed.pathname) || /\.js$/i.test(parsed.pathname.replace(/\/+$/, ''))
	}
	catch (error) {
		return false
	}
}

const withTimeout = (promise, timeoutMs, message) => {
	let timer = null
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(message)), timeoutMs)
	})
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// Admin URLs are untrusted input, including every redirect target. Resolve all
// addresses, reject non-public ranges, and pin the validated address to the
// socket so a second DNS answer cannot turn the same request into SSRF.
const isPublicAddress = address => {
	if (net.isIP(address) === 4) {
		const [a, b] = address.split('.').map(Number)
		return !(a === 0 || a === 10 || a === 127 || a >= 224
			|| (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
			|| (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
			|| (a === 198 && (b === 18 || b === 19)))
	}
	if (net.isIP(address) === 6) {
		const lower = address.toLowerCase()
		if (lower.startsWith('::ffff:')) {
			const v4 = lower.slice(7)
			return v4.includes('.') ? isPublicAddress(v4) : false
		}
		return !(lower === '::' || lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd')
			|| /^fe[89ab]/.test(lower) || lower.startsWith('ff'))
	}
	return false
}

const assertPublicUrl = target => {
	const parsed = new URL(target)
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('仅支持 http/https 地址')
	if (parsed.username || parsed.password) throw new Error('导入/更新地址不能包含用户名或密码')
	return parsed
}

// Shared with update/download fetches. Node's default autoSelectFamily asks for
// every resolved address (`all: true`) and expects an array; answering with a
// single string makes net throw ERR_INVALID_IP_ADDRESS and breaks every
// import/update fetch. Honour whichever shape was requested.
const publicLookup = (hostname, options, callback) => {
	dns.lookup(hostname, { all: true }, (error, addresses) => {
		if (error) { callback(error); return }
		const list = addresses || []
		const safe = list.filter(item => isPublicAddress(item.address))
		if (!safe.length || safe.length !== list.length) {
			callback(new Error('导入/更新地址指向非公网地址，已拒绝'))
			return
		}
		if (options && options.all) {
			callback(null, safe.map(item => ({ address: item.address, family: item.family })))
			return
		}
		callback(null, safe[0].address, safe[0].family)
	})
}

const fetchPublicText = (target, { timeoutMs = 8000, maxBytes = 1024 * 1024, headers = {}, redirects = 3 } = {}) => new Promise((resolve, reject) => {
	let parsed
	try { parsed = assertPublicUrl(target) }
	catch (error) { reject(error); return }
	const transport = parsed.protocol === 'https:' ? https : http
	const req = transport.request({
		protocol: parsed.protocol,
		hostname: parsed.hostname,
		port: parsed.port,
		path: parsed.pathname + parsed.search,
		method: 'GET',
		headers,
		lookup: publicLookup,
	}, res => {
		if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
			res.resume()
			if (redirects <= 0) { reject(new Error('导入/更新地址重定向次数过多')); return }
			fetchPublicText(new URL(res.headers.location, parsed), { timeoutMs, maxBytes, headers, redirects: redirects - 1 })
				.then(resolve, reject)
			return
		}
		if (res.statusCode >= 400) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return }
		const chunks = []
		let size = 0
		res.on('data', chunk => {
			size += chunk.length
			if (size > maxBytes) {
				req.destroy(new Error(`响应超过 ${Math.round(maxBytes / 1024 / 1024 * 10) / 10}MB，已拒绝处理`))
				return
			}
			chunks.push(chunk)
		})
		res.on('end', () => resolve({
			text: Buffer.concat(chunks).toString('utf8'),
			headers: res.headers,
			statusCode: res.statusCode,
			body: async raw => raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8'),
		}))
		res.on('error', reject)
	})
	req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')))
	req.on('error', reject)
	req.end()
})

let textFetcher = fetchPublicText

const fetchText = async (target, timeoutMs = 8000, maxBytes = 0) => {
	const response = await withTimeout(textFetcher(target, { timeoutMs, maxBytes: maxBytes || 1024 * 1024 }), timeoutMs, '请求超时')
	if (response.statusCode && response.statusCode >= 400) throw new Error('HTTP ' + response.statusCode)
	const buffer = await response.body(true)
	const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ''))
	if (maxBytes > 0 && bytes.length > maxBytes) {
		throw new Error(`响应超过 ${Math.round(maxBytes / 1024 / 1024 * 10) / 10}MB，已拒绝处理`)
	}
	const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '')
	return { text, headers: response.headers || {}, status: response.statusCode || 0 }
}

const manifestOf = async (url, force) => {
	const cached = manifestCache.get(url)
	if (!force && cached && Date.now() - cached.at < CHECK_TTL) return cached.value
	const response = await fetchText(url, 8000, 1024 * 1024)
	let data
	try {
		data = JSON.parse(response.text.replace(/^\uFEFF/, '').trim())
	}
	catch (error) {
		throw new Error('更新清单不是合法 JSON')
	}
	if (!data || typeof data !== 'object') throw new Error('更新清单格式错误')
	let updateUrl = cleanValue(data.updateUrl || data.update_url || data.url || data.downloadUrl || data.download_url)
	if (updateUrl) {
		try {
			const parsed = new URL(updateUrl, url)
			updateUrl = /^https?:$/.test(parsed.protocol) ? parsed.href : ''
		}
		catch (error) { updateUrl = '' }
	}
	const value = {
		version: cleanValue(data.version || data.latestVersion || data.latest_version),
		updateUrl,
		description: cleanValue(data.description || data.desc || data.changelog || data.note),
		raw: data,
		at: Date.now(),
	}
	manifestCache.set(url, { at: Date.now(), value })
	return value
}

const checkOne = async (name, options) => {
	const meta = metaOf(name)
	if (!meta) return { name, status: 'missing', hasUpdate: false }
	const capabilities = sources.capabilitiesOf(name) || {}
	const officialAlert = (capabilities.updateAlerts || [])[0] || null
	const base = {
		name,
		localName: meta.name || name,
		version: meta.version || null,
		updateUrl: meta.updateUrl || (officialAlert && officialAlert.updateUrl) || null,
		homepage: meta.homepage || null,
		officialAlert,
	}
	if (!meta.updateUrl) {
		if (officialAlert) {
			return Object.assign(base, {
				status: 'official-alert',
				hasUpdate: true,
				canAuto: isHttpUrl(officialAlert.updateUrl),
				description: officialAlert.log || '',
				error: null,
				official: true,
				checkedAt: Date.now(),
			})
		}
		return Object.assign(base, { status: 'no-update-url', hasUpdate: false, canAuto: false, error: null })
	}
	try {
		const manifest = await manifestOf(meta.updateUrl, options && options.force)
		if (!manifest.version) throw new Error('更新清单缺少 version')
		const hasUpdate = compareVersions(manifest.version, meta.version) > 0
		const direct = isDirectSourceLink(manifest.updateUrl)
		return Object.assign(base, {
			status: hasUpdate ? 'update' : 'latest',
			hasUpdate,
			remoteVersion: manifest.version,
			updateUrl: manifest.updateUrl || meta.updateUrl,
			manifestUrl: meta.updateUrl,
			description: manifest.description || '',
			canAuto: direct,
			error: null,
			checkedAt: Date.now(),
		})
	}
	catch (error) {
		return Object.assign(base, {
			status: 'error',
			hasUpdate: false,
			canAuto: false,
			error: (error && error.message) || '检查更新失败',
			checkedAt: Date.now(),
		})
	}
}

const checkAll = async options => {
	const list = sources.entries()
	const items = await Promise.all(list.map(entry => checkOne(entry.name, options)))
	return {
		checkedAt: Date.now(),
		items,
		updates: items.filter(item => item.hasUpdate),
	}
}

const backupDir = () => path.join(sources.dir(), '.backups')

// Keep only the newest few backups so repeated updates cannot fill the disk.
const BACKUP_KEEP = 5
const pruneBackups = () => {
	let files
	try {
		files = fs.readdirSync(backupDir())
			.filter(name => name.endsWith('.bak'))
			.map(name => {
				const file = path.join(backupDir(), name)
				try { return { file, mtime: fs.statSync(file).mtimeMs } }
				catch (error) { return { file, mtime: 0 } }
			})
			.sort((a, b) => a.mtime - b.mtime)
	}
	catch (error) {
		return
	}
	for (let index = 0; index < files.length - BACKUP_KEEP; index++) {
		try { fs.unlinkSync(files[index].file) } catch (error) {}
	}
}

const timestamp = () => {
	const now = new Date()
	const pad = value => String(value).padStart(2, '0')
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

const applyUpdateUnlocked = async name => {
	const meta = metaOf(name)
	if (!meta) throw new Error('音源不存在')
	const initialEntry = sources.resolveEntry(name)
	const initialHash = crypto.createHash('sha256').update(fs.readFileSync(initialEntry.path)).digest('hex')
	const info = await checkOne(name, { force: true })
	if (info.status === 'error') throw new Error(info.error)
	if (!info.hasUpdate) throw new Error('已是最新版本' + (info.remoteVersion ? '：' + info.remoteVersion : ''))
	if (!info.canAuto) {
		return {
			ok: false,
			manual: true,
			name,
			version: info.version,
			remoteVersion: info.remoteVersion,
			updateUrl: info.updateUrl,
			message: '该更新地址不是 .js 直链，已打开更新页，需要手动下载替换',
		}
	}

	const response = await fetchText(info.updateUrl, 15000, MAX_SOURCE_BYTES)
	const text = response.text
	if (!text || text.length < 200) throw new Error('更新文件内容为空或过短')
	if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_BYTES) throw new Error('更新文件超过 8MB，已拒绝替换')
	const head = text.slice(0, 600)
	if (/^\s*<!doctype\s+html/i.test(head) || /<html[\s>]/i.test(head)) {
		throw new Error('更新地址返回的是网页，不是音源脚本')
	}
	if (!/globalThis\s*\.?\s*lx|globalThis\[['"]lx['"]\]|EVENT_NAMES|@name/u.test(head + text.slice(0, 4096))) {
		throw new Error('更新文件不像 LX 音源脚本，已拒绝替换')
	}

	// The file may have changed while the network requests were in flight.
	const entry = sources.resolveEntry(name)
	if (!entry) throw new Error('音源不存在')
	const currentMeta = metaOf(name)
	if (!initialEntry || entry.size !== initialEntry.size || entry.mtime !== initialEntry.mtime
		|| crypto.createHash('sha256').update(fs.readFileSync(entry.path)).digest('hex') !== initialHash
		|| !currentMeta || currentMeta.updateUrl !== meta.updateUrl || currentMeta.version !== meta.version) {
		throw new Error('音源在更新期间已变化，请重试')
	}
	const backupRoot = backupDir()
	fs.mkdirSync(backupRoot, { recursive: true })
	const backupName = `${timestamp()}-${path.basename(entry.path)}.bak`
	const backupPath = path.join(backupRoot, backupName)
	fs.copyFileSync(entry.path, backupPath)
	pruneBackups()

	const saved = sourceService.importSource(name, text).name
	const after = metaOf(saved)
	return {
		ok: true,
		name: saved,
		oldVersion: info.version,
		version: after && after.version ? after.version : info.remoteVersion,
		remoteVersion: info.remoteVersion,
		updateUrl: info.updateUrl,
		manifestUrl: info.manifestUrl,
		backup: path.relative(sources.dir(), backupPath),
	}
}

const applyUpdate = name => sourceService.withMutationLock(`source:${name}`, () => applyUpdateUnlocked(name))

module.exports = {
	fetchPublicText,
	__testing: { isPublicAddress, publicLookup, setFetcher: fn => { textFetcher = fn } },
	parseHeader,
	metaOf,
	compareVersions,
	isDirectSourceLink,
	checkOne,
	checkAll,
	applyUpdate,
}
