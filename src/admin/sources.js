const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const scriptInfo = require('../provider/lx/script-info')
const config = require('../config')

const MAX_SOURCE_BYTES = config.admin.maxImportBytes
const dir = () => config.sources.dir

const ensureDir = () => {
	const d = dir()
	fs.mkdirSync(d, { recursive: true })
	return d
}

// Every state file in this directory is read on the playback hot path. A
// half-written or zero-byte file used to make the whole routing table look
// empty after a restart, so writes always go to a unique temp file first and
// the previous good copy is kept as a fallback.
const writeJsonAtomic = (target, value, options = {}) => {
	const text = JSON.stringify(value)
	if (!text || text === 'null' || text === '{}') return false
	ensureDir()
	const backup = options.backup
	if (backup) {
		try {
			const current = fs.statSync(target)
			if (current.size > 2) fs.copyFileSync(target, backup)
		}
		catch (error) {}
	}
	const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
	try {
		fs.writeFileSync(temporary, text, 'utf8')
		fs.renameSync(temporary, target)
		return true
	}
	catch (error) {
		return false
	}
	finally {
		try { fs.unlinkSync(temporary) } catch (error) {}
	}
}

const readJsonObject = file => {
	try {
		const text = fs.readFileSync(file, 'utf8')
		if (!text || !text.trim()) return null
		const data = JSON.parse(text)
		return data && typeof data === 'object' && !Array.isArray(data) ? data : null
	}
	catch (error) {
		return null
	}
}

// Keep the file inside the sources directory and force a .js extension.
const sanitizeName = name => {
	// Split on both separators so a Windows-style path behaves the same on Linux
	// (path.basename only understands the host platform's separator).
	const base = String(name || '').trim().split(/[\\/]/).pop()
	if (!base || base === '.' || base === '..' || base.endsWith('.')) return null
	const clean = base.replace(/[\\/:*?"<>|]/g, '_').replace(/^[.\s]+/, '').replace(/[. ]+$/, '_')
	if (!clean) return null
	// Windows device names remain devices even with a .js suffix.
	if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean)) return null
	return clean.toLowerCase().endsWith('.js') ? clean : clean + '.js'
}

// 同一份脚本常被多个仓库/多个包重复收录：用内容哈希判断“是不是同一个音源”。
const hashBuffer = buffer => crypto.createHash('sha256').update(buffer).digest('hex')
const hashText = text => hashBuffer(Buffer.from(String(text || ''), 'utf8'))
const hashFile = file => hashBuffer(fs.readFileSync(file))

const findSameContent = content => {
	const hash = hashText(content)
	let entriesList = []
	try { entriesList = entries() } catch (error) { return null }
	for (const entry of entriesList) {
		try {
			if (hashFile(entry.path) === hash) return entry.name
		}
		catch (error) {}
	}
	return null
}

// 归一化脚本正文：去掉开头的官方元数据注释（@name / @version 等）和所有空白。
// 两份脚本只有头部版本号/描述不同、代码完全一致时，内容哈希不同但 bodyHash
// 相同——这类“换皮重复”社区里很常见。
const normalizeBody = text => {
	let body = String(text == null ? '' : text).replace(/^\uFEFF/, '').trim()
	for (let i = 0; i < 4; i += 1) {
		const before = body
		body = body.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, '')
		if (body === before) break
	}
	body = body.replace(/^(?:\s*\/\/[^\n]*(?:\n|$))+/, '')
	body = body.replace(/\s+/g, ' ').trim()
	return body
}

const bodyHashText = text => hashText(normalizeBody(text))
const bodyHashFile = file => bodyHashText(fs.readFileSync(file, 'utf8'))

// 返回重复组：同一份内容的多份文件，保留最早导入的那份。
// options.fuzzy=true 时按 bodyHash 分组，用来抓“只改了版本号/描述”的重复。
const duplicateGroups = (options = {}) => {
	const fuzzy = Boolean(options && options.fuzzy)
	const map = new Map()
	let entriesList = []
	try { entriesList = entries() } catch (error) { return [] }
	for (const entry of entriesList) {
		try {
			const hash = fuzzy ? bodyHashFile(entry.path) : hashFile(entry.path)
			if (!map.has(hash)) map.set(hash, [])
			map.get(hash).push(entry)
		}
		catch (error) {}
	}
	return Array.from(map.entries())
		.filter(pair => pair[1].length > 1)
		.map(pair => {
			const list = pair[1].slice()
			list.sort((a, b) => (a.mtime - b.mtime) || (a.name.length - b.name.length))
			return {
				hash: pair[0],
				keep: list[0].name,
				size: list[0].size,
				extras: list.slice(1).map(item => ({ name: item.name, size: item.size, mtime: item.mtime })),
			}
		})
}

const forgetHealth = name => {
	const data = readHealth()
	if (!data[name]) return
	delete data[name]
	try {
		writeJsonAtomic(healthFile(), data, { backup: healthFile() + '.bak' })
		healthCache.stamp = ''
	}
	catch (error) {}
}

// 一键去重：多余的同内容文件移到 .disabled/dedupe-<时间>/，不直接删。
const versionParts = value => {
	const text = String(value || '').replace(/^[^0-9]*/, '')
	const parts = text.split(/[^0-9]+/).filter(Boolean).slice(0, 4).map(part => Number(part) || 0)
	while (parts.length < 4) parts.push(0)
	return parts
}

const compareVersions = (a, b) => {
	const left = versionParts(a)
	const right = versionParts(b)
	for (let index = 0; index < 4; index += 1) {
		if (left[index] !== right[index]) return left[index] - right[index]
	}
	return 0
}

// 同一份脚本被反复检索时，不同仓库/不同时间点打包的版本会以 `-2`、`-3`
// 的名字排在目录里。它们的内容并不相同（版本号、接口修复都不一样），
// 所以按哈希查不出来；这里按脚本自己声明的 @name 归组，只留最新一份。
const familyGroups = () => {
	const map = new Map()
	for (const entry of entries()) {
		let header = {}
		try { header = scriptInfo.parseHeader(fs.readFileSync(entry.path, 'utf8').slice(0, 8192)) } catch (error) {}
		const display = String((header && header.name) || '').trim()
			|| entry.name.replace(/\.js$/i, '').replace(/-\d+$/, '')
		if (!display) continue
		if (!map.has(display)) map.set(display, [])
		map.get(display).push({
			name: entry.name,
			display,
			version: (header && header.version) || '',
			author: (header && header.author) || '',
			size: entry.size,
			mtime: entry.mtime,
		})
	}
	return Array.from(map.entries())
		.filter(pair => pair[1].length > 1)
		.map(pair => {
			const list = pair[1].slice()
			list.sort((a, b) => compareVersions(b.version, a.version) || (b.mtime - a.mtime) || (a.name.length - b.name.length))
			const keep = list[0]
			const extras = list.slice(1)
			const authors = new Set(list.map(item => item.author).filter(Boolean))
			return {
				key: pair[0],
				kind: 'name',
				keep,
				extras,
				mixedAuthors: authors.size > 1,
			}
		})
}

// 汇总两类重复：字节完全相同（exact）和同名多版本（name）。
const duplicateReport = () => {
	const exact = duplicateGroups()
	const named = familyGroups()
	const exactExtras = exact.reduce((total, group) => total + group.extras.length, 0)
	const namedExtras = named.reduce((total, group) => total + group.extras.length, 0)
	return {
		exact: { groups: exact, extras: exactExtras },
		named: { groups: named, extras: namedExtras },
		groups: exact.length + named.length,
		extras: exactExtras + namedExtras,
	}
}

const keepNameOf = group => (typeof group.keep === 'string' ? group.keep : (group.keep && group.keep.name) || '')

const dedupe = (options = {}) => {
	const requested = options.mode
	const mode = requested === 'name' || requested === 'exact' || requested === 'body'
		? requested
		: (options.fuzzy ? 'body' : 'all')
	const only = Array.isArray(options.names) && options.names.length ? new Set(options.names) : null
	const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
	const dest = path.join(disabledDir(), `dedupe-${stamp}`)
	const moved = []
	const failed = []
	let usedGroups = 0

	const moveGroup = group => {
		const kept = keepNameOf(group)
		let touched = false
		for (const extra of group.extras) {
			if (only && !only.has(extra.name)) continue
			touched = true
			const from = path.join(dir(), extra.name)
			try {
				fs.mkdirSync(dest, { recursive: true })
				fs.renameSync(from, path.join(dest, extra.name))
				removeCapabilities(extra.name)
				forgetHealth(extra.name)
				moved.push({ name: extra.name, kept })
			}
			catch (error) {
				failed.push({ name: extra.name, error: (error && error.message) || '移动失败' })
			}
		}
		if (touched) usedGroups += 1
	}

	if (mode === 'all' || mode === 'exact' || mode === 'body') {
		const exact = mode === 'body' ? duplicateGroups({ fuzzy: true }) : duplicateGroups()
		exact.forEach(moveGroup)
	}
	if (mode === 'all' || mode === 'name') {
		// exact 组已经移走一部分文件，重新扫一次目录，避免对同一文件重复处理。
		const named = familyGroups()
		named.forEach(moveGroup)
	}
	return { groups: usedGroups, moved, failed, dir: moved.length ? dest : null, mode }
}

const removeMany = names => {
	const removed = []
	const failed = []
	for (const name of names || []) {
		try {
			const clean = remove(name)
			forgetHealth(clean)
			removed.push(clean)
		}
		catch (error) {
			failed.push({ name, error: (error && error.message) || '删除失败' })
		}
	}
	return { removed, failed }
}

const entries = () => {
	const result = []
	const d = dir()
	if (fs.existsSync(d)) {
		fs.readdirSync(d)
			.filter(name => name.toLowerCase().endsWith('.js'))
			.forEach(name => {
				const stat = fs.statSync(path.join(d, name))
				result.push({ name, path: path.join(d, name), size: stat.size, mtime: stat.mtimeMs })
			})
	}

	// 已取消“启用/当前默认音源”的设定：目录里所有 .js 都参与路由。
	return result.sort((a, b) => b.mtime - a.mtime)
}

const resolveEntry = name => entries().find(item => item.name === name) || null

const displayNameCache = new Map()
// The admin UI and the test reports should talk about the source by its
// `@name` (the friendly name shown in "重命名"), never by the .js filename.
const displayNameOf = name => {
	const entry = typeof name === 'string' ? resolveEntry(name) : name
	if (!entry) return String(name || '')
	const cached = displayNameCache.get(entry.path)
	if (cached && cached.mtime === entry.mtime) return cached.name
	let friendly = null
	try {
		const header = scriptInfo.parseHeader(fs.readFileSync(entry.path, 'utf8').slice(0, 8192))
		friendly = header && header.name ? String(header.name).trim() : null
	}
	catch (error) {}
	const result = friendly || entry.name
	displayNameCache.set(entry.path, { mtime: entry.mtime, name: result })
	return result
}

// Lightweight health bookkeeping. It is written after a test run and read by the
// runtime failover logic, so a broken source quietly loses priority.
const healthFile = () => path.join(dir(), '.health.json')

// Same hot-path consideration as the capability table: statePayload asks for
// health once per source. Parse the small health file once per file change.
let healthCache = { stamp: '', data: null }

const readHealth = () => {
	const stamp = fileStamp(healthFile()) + '|' + fileStamp(healthFile() + '.bak')
	if (healthCache.data && healthCache.stamp === stamp) return healthCache.data
	let data
	try {
		const parsed = JSON.parse(fs.readFileSync(healthFile(), 'utf8'))
		data = parsed && typeof parsed === 'object' ? parsed : {}
	}
	catch (error) {
		data = {}
		// The primary health file can be missing on first boot; keep the last
		// complete copy usable instead of dropping every source's score.
		try {
			const backup = JSON.parse(fs.readFileSync(healthFile() + '.bak', 'utf8'))
			if (backup && typeof backup === 'object') data = backup
		}
		catch (error2) {}
	}
	healthCache = { stamp, data }
	return data
}

const recordHealth = (name, result) => {
	if (!name) return null
	const data = readHealth()
	const passed = Number(result && result.passed) || 0
	const degraded = Number(result && result.degraded) || 0
	const total = Number(result && result.total) || 0
	// A downgraded-but-playable result (e.g. 320k MP3 instead of FLAC) still
	// counts as usable, but is weighted lower than an exact quality match.
	const score = passed + degraded * 0.75
	data[name] = {
		passed,
		degraded,
		total,
		rate: total ? Math.round(score / total * 1000) / 1000 : 0,
		ok: passed > 0,
		keyword: (result && result.keyword) || null,
		at: Date.now(),
	}
	try {
		ensureDir()
		writeJsonAtomic(healthFile(), data, { backup: healthFile() + '.bak' })
		healthCache.stamp = ''
	}
	catch (error) {}
	return data[name]
}

const healthOf = name => readHealth()[name] || null

// Runtime capabilities come from the source's official `inited` event. They
// are cached separately so the management page can explain which platforms and
// qualities a source actually declares without executing every script on load.
//
// The capability table is the routing map. Losing it (zero-byte file, interrupted
// container, source update that clears entries before re-inspection) makes every
// quality column look empty after a restart. Keep a verified backup and never
// replace a good table with an empty one.
const capabilitiesFile = () => path.join(dir(), '.capabilities.json')
const capabilitiesBackupFile = () => path.join(dir(), '.capabilities.backup.json')
// A third, never-truncated generation. The primary file is rewritten on every
// inspect; if the container dies mid-write (or a source update empties the
// table), this snapshot still lets the 取链 page render every column instead of
// showing "还没有音源能力数据".
const capabilitiesLastGoodFile = () => path.join(dir(), '.capabilities.last-good.json')

const readCapabilitiesFile = file => readJsonObject(file) || {}

// Older imports (notably the GitHub probe) stored a platform as a bare quality
// array: `{ kg: ['320k', 'flac'] }`. The router and the 取链 table both read
// `platform.qualitys`, so those rows silently produced zero cells even though
// the source worked. Normalize every shape at the boundary and migrate the
// file in place the first time an array is seen.
const normalizePlatforms = raw => {
	const platforms = {}
	for (const [code, info] of Object.entries(raw || {})) {
		if (!code || code === 'local') continue
		if (Array.isArray(info)) {
			const qualitys = Array.from(new Set(info.filter(item => typeof item === 'string' && item)))
			platforms[code] = { qualitys }
			continue
		}
		if (!info || typeof info !== 'object') continue
		const copy = Object.assign({}, info)
		copy.qualitys = Array.isArray(copy.qualitys)
			? Array.from(new Set(copy.qualitys.filter(item => typeof item === 'string' && item)))
			: []
		platforms[code] = copy
	}
	return platforms
}

const normalizeCapability = capability => {
	if (!capability || typeof capability !== 'object') return capability
	const platforms = normalizePlatforms(capability.platforms)
	if (JSON.stringify(platforms) === JSON.stringify(capability.platforms || {})) return capability
	return Object.assign({}, capability, { platforms })
}

const fileStamp = file => {
	try {
		const stat = fs.statSync(file)
		return `${stat.size}:${Math.round(stat.mtimeMs)}`
	}
	catch (error) {
		return '0'
	}
}
const capabilitiesStamp = () => [
	capabilitiesFile(), capabilitiesBackupFile(), capabilitiesLastGoodFile(),
].map(fileStamp).join('|')

// Re-parse the three generation files on every `capabilitiesOf` call was a
// hidden hot-path cost: /api/state reads one entry per source (44 sources),
// turning a 30 KB JSON into 1.3 MB of parsing on every refresh. Cache by file
// stat so all callers share one parse until a file actually changes.
let capabilitiesCache = { stamp: '', data: null, origin: 'none', restored: false }

const mergeCapabilityLayers = layers => {
	const merged = {}
	for (const layer of layers) {
		for (const [name, capability] of Object.entries(layer.data || {})) {
			if (!name || !capability || typeof capability !== 'object') continue
			const current = merged[name]
			const at = Number(capability.at) || 0
			const currentAt = current ? Number(current.at) || 0 : -1
			// The newest inspect wins. A retired/disabled marker from any newer
			// generation must survive even when it has no fresh `at`.
			const marker = Boolean(capability.retiredAt || capability.disabledAt)
			const currentMarker = Boolean(current && (current.retiredAt || current.disabledAt))
			if (!current || at > currentAt || (at === currentAt && layer.priority >= (current.snapshotPriority || 0))
				|| (marker && !currentMarker)) {
				merged[name] = Object.assign({}, normalizeCapability(capability), {
					snapshotOrigin: layer.origin,
					snapshotPriority: layer.priority,
				})
			}
		}
	}
	return merged
}

const readCapabilities = () => {
	const stamp = capabilitiesStamp()
	if (capabilitiesCache.data && capabilitiesCache.stamp === stamp) return capabilitiesCache.data
	const primary = readCapabilitiesFile(capabilitiesFile())
	const backup = readCapabilitiesFile(capabilitiesBackupFile())
	const lastGood = readCapabilitiesFile(capabilitiesLastGoodFile())
	const data = mergeCapabilityLayers([
		{ origin: 'last-good', priority: 1, data: lastGood },
		{ origin: 'backup', priority: 2, data: backup },
		{ origin: 'primary', priority: 3, data: primary },
	])
	const origin = Object.keys(primary).length ? 'primary'
		: Object.keys(backup).length ? 'backup'
			: Object.keys(lastGood).length ? 'last-good' : 'none'
	// A table that only exists in the backup/last-good generation means the
	// primary write was interrupted. Repair it once so the next restart starts
	// from a healthy snapshot instead of paying the probe cost again.
	const restored = Object.keys(primary).length < Object.keys(data).length
	capabilitiesCache = {
		stamp,
		data,
		origin,
		restored,
	}
	if (restored && Object.keys(data).length) {
		try {
			// Never let the backup inherit the *smaller* primary we just read.
			// Copy the merged table to both generations first, then publish it.
			writeJsonAtomic(capabilitiesLastGoodFile(), data)
			writeJsonAtomic(capabilitiesBackupFile(), data)
			writeJsonAtomic(capabilitiesFile(), data)
			capabilitiesCache.stamp = capabilitiesStamp()
		}
		catch (error) {}
	}
	else if (!Object.keys(lastGood).length && Object.keys(data).length) {
		// First boot after upgrading: seed the third generation so the next
		// interrupted write still has a full table to fall back to.
		try { writeJsonAtomic(capabilitiesLastGoodFile(), data) } catch (error) {}
	}
	return data
}

const capabilityStatus = () => {
	const data = readCapabilities()
	let cells = 0
	for (const capability of Object.values(data)) {
		if (!capability || capability.retiredAt) continue
		for (const platform of Object.values(capability.platforms || {})) {
			cells += Array.isArray(platform && platform.qualitys) ? platform.qualitys.length : 0
		}
	}
	return {
		sources: Object.keys(data).length,
		cells,
		origin: capabilitiesCache.origin || 'none',
		restored: Boolean(capabilitiesCache.restored),
	}
}

const capabilitiesOf = name => readCapabilities()[name] || null

const writeCapabilities = data => {
	try {
		ensureDir()
		// Keep one generation that is never truncated by a partial inspect.
		let refreshLastGood = false
		try {
			refreshLastGood = Date.now() - fs.statSync(capabilitiesLastGoodFile()).mtimeMs > 10 * 60 * 1000
		}
		catch (error) {
			refreshLastGood = true
		}
		if (refreshLastGood && Object.keys(data).length) {
			writeJsonAtomic(capabilitiesLastGoodFile(), data)
		}
		writeJsonAtomic(capabilitiesFile(), data, { backup: capabilitiesBackupFile() })
		// The files just changed; force the next reader to re-parse them.
		capabilitiesCache.stamp = capabilitiesStamp()
		return true
	}
	catch (error) {
		return false
	}
}

const recordCapabilities = (name, payload) => {
	if (!name || !payload) return null
	const data = readCapabilities()
	data[name] = Object.assign({}, payload, {
		platforms: normalizePlatforms(payload.platforms),
		at: Date.now(),
		staleAt: null,
	})
	writeCapabilities(data)
	return data[name]
}

// Updates replace the script file before the new `inited` snapshot is known.
// Keep the last known cells (marked stale) so the 取链 table does not collapse
// to zero columns while the background inspector catches up.
const markCapabilitiesStale = name => {
	const data = readCapabilities()
	if (!name || !data[name]) return null
	data[name].staleAt = Date.now()
	writeCapabilities(data)
	return data[name]
}

const removeCapabilities = name => {
	const data = readCapabilities()
	if (!name || !data[name]) return
	// Soft retire: keep the cells for diagnostics/re-enable. Routing filters by
	// the active source file list, so retired entries never create phantom routes.
	data[name].retiredAt = Date.now()
	writeCapabilities(data)
}

// Health first, then freshness. Untested sources go last so a pile of freshly
// imported scripts does not push known-good ones down.
const sortedEntries = () => {
	const health = readHealth()
	const rate = entry => {
		const record = health[entry.name]
		return record && record.total ? record.rate : -1
	}
	return entries().sort((a, b) => rate(b) - rate(a) || b.mtime - a.mtime)
}

// Reject files that cannot be a desktop LX custom source. The official format
// requires a comment header with at least `@name`, and a source must expose the
// `globalThis.lx` host object. Importing an HTML page or an unrelated script as
// a `.js` file only fails later in the runtime, so validate at the boundary.
const validateSourceContent = content => {
	const text = String(content == null ? '' : content)
	if (!text.trim()) throw new Error('音源内容为空')
	if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_BYTES) throw new Error('音源文件超过 8MB，已拒绝导入')
	if (text.includes('\uFFFD')) throw new Error('音源不是有效的 UTF-8 文本')
	const head = text.slice(0, 2048)
	if (/^\s*<!doctype\s+html/i.test(head) || /<html[\s>]/i.test(head) || /<body[\s>]/i.test(head)) {
		throw new Error('导入内容是网页，不是 LX 音源脚本')
	}
	const meta = scriptInfo.parseHeader(text)
	if (!meta.valid) throw new Error('不是有效 LX 音源：文件头缺少官方要求的 @name')
	if (!/globalThis\s*\.?\s*lx|globalThis\[['"]lx['"]\]|EVENT_NAMES|lx\s*\.\s*request/u.test(text)) {
		throw new Error('不是有效 LX 音源：未找到 globalThis.lx / EVENT_NAMES')
	}
	return { meta, warnings: meta.warnings || [] }
}

const save = (name, content) => {
	const clean = sanitizeName(name)
	if (!clean) throw new Error('invalid filename')
	validateSourceContent(content)
	const same = findSameContent(content)
	if (same) {
		const error = new Error(`已存在相同内容的音源：${same}，跳过重复导入`)
		error.status = 409
		throw error
	}
	ensureDir()
	const target = path.join(dir(), clean)
	const temporary = path.join(dir(), `.${clean}.${process.pid}.${Date.now()}.tmp`)
	try {
		fs.writeFileSync(temporary, String(content), 'utf8')
		fs.renameSync(temporary, target)
	}
	finally {
		try { fs.unlinkSync(temporary) } catch (error) {}
	}
	return clean
}

// URL-imported scripts often share a generic basename (`/api/script/lx?...`),
// so prefer the script's own official @name and, when a different script already
// occupies that filename, pick a free suffix instead of silently overwriting it.
const suggestedName = content => {
	const meta = scriptInfo.parseHeader(content)
	if (!meta.name) return null
	return sanitizeName(meta.name)
}

const uniqueName = (name, content) => {
	const clean = sanitizeName(name)
	if (!clean) return null
	const entry = resolveEntry(clean)
	if (!entry) return clean
	// Same bytes mean the same source: keep the name so the duplicate check can
	// report it by name instead of creating another copy.
	try {
		if (hashFile(entry.path) === hashText(content)) return clean
	}
	catch (error) {
		return clean
	}
	const base = clean.replace(/\.js$/i, '')
	for (let index = 2; index < 100; index += 1) {
		const candidate = `${base}-${index}.js`
		if (!resolveEntry(candidate)) return candidate
	}
	return clean
}

const remove = name => {
	const entry = resolveEntry(name)
	if (!entry) throw new Error('source not found')
	fs.unlinkSync(entry.path)
	removeCapabilities(entry.name)
	forgetHealth(entry.name)
	return entry.name
}

const removeDisabled = name => {
	const clean = sanitizeName(name)
	if (!clean) throw new Error('invalid filename')
	const target = path.join(disabledDir(), clean)
	if (!fs.existsSync(target)) throw new Error('停用列表中没有这个音源: ' + clean)
	fs.unlinkSync(target)
	return clean
}

// Rename the script file while keeping health/capability state attached. All
// sources participate in routing, so there is no active marker to migrate.
const rename = (name, nextName) => {
	const entry = resolveEntry(name)
	if (!entry) throw new Error('source not found')
	const clean = sanitizeName(nextName)
	if (!clean) throw new Error('invalid filename')
	if (clean === entry.name) return entry.name
	const target = path.join(dir(), clean)
	if (fs.existsSync(target)) throw new Error('同名音源已存在: ' + clean)

	fs.renameSync(entry.path, target)

	const health = readHealth()
	if (health[entry.name]) {
		health[clean] = health[entry.name]
		delete health[entry.name]
		try { writeJsonAtomic(healthFile(), health, { backup: healthFile() + '.bak' }) }
		catch (error) {}
	}
	const capabilities = readCapabilities()
	if (capabilities[entry.name]) {
		capabilities[clean] = capabilities[entry.name]
		delete capabilities[entry.name]
		writeCapabilities(capabilities)
	}
	return clean
}

// 停用而不是删除：测试不通过的音源移到 .disabled/，随时可以恢复。
const disabledDir = () => path.join(dir(), '.disabled')

const listDisabled = () => {
	const d = disabledDir()
	if (!fs.existsSync(d)) return []
	return fs.readdirSync(d)
		.filter(name => name.toLowerCase().endsWith('.js'))
		.map(name => {
			const stat = fs.statSync(path.join(d, name))
			return { name, size: stat.size, mtime: stat.mtimeMs }
		})
		.sort((a, b) => b.mtime - a.mtime)
}

const disable = name => {
	const entry = resolveEntry(name)
	if (!entry) throw new Error('source not found')
	const target = path.join(disabledDir(), entry.name)
	fs.mkdirSync(disabledDir(), { recursive: true })
	if (fs.existsSync(target)) throw new Error('停用目录已有同名文件: ' + entry.name)

	fs.renameSync(entry.path, target)
	const stale = markCapabilitiesStale(entry.name)
	if (stale) {
		stale.disabledAt = Date.now()
		const data = readCapabilities()
		data[entry.name] = stale
		writeCapabilities(data)
	}

	return entry.name
}

const enable = name => {
	const clean = sanitizeName(name)
	if (!clean) throw new Error('invalid filename')
	const source = path.join(disabledDir(), clean)
	if (!fs.existsSync(source)) throw new Error('停用列表中没有这个音源: ' + clean)
	const target = path.join(dir(), clean)
	if (fs.existsSync(target)) throw new Error('已有同名音源，无法恢复: ' + clean)
	ensureDir()
	fs.renameSync(source, target)
	const data = readCapabilities()
	if (data[clean]) {
		data[clean].disabledAt = null
		data[clean].staleAt = Date.now()
		writeCapabilities(data)
	}
	return clean
}

// Compact snapshot used by the admin UI and diagnostics: one row per declared
// source×platform×quality cell. Built from the same table the router reads, so
// the page can explain exactly why a quality column has (or has not) cells.
const capabilityCells = () => {
	const data = readCapabilities()
	// Only existing source files create real cells. Retired entries stay in the
	// snapshot for diagnostics, but must not inflate the column count (or make
	// the UI think a removed source still routes).
	const active = new Set(entries().map(entry => entry.name))
	const cells = []
	for (const [source, capability] of Object.entries(data)) {
		if (!capability || capability.retiredAt || capability.disabledAt) continue
		if (!active.has(source)) continue
		const platforms = capability.platforms || {}
		for (const [platform, info] of Object.entries(platforms)) {
			const qualities = (info && info.qualitys) || []
			for (const quality of qualities) cells.push({ source, platform, quality })
		}
	}
	return cells
}

module.exports = {
	dir, ensureDir, sanitizeName, entries, sortedEntries, resolveEntry,
	displayNameOf,
	validateSourceContent, save, remove, removeDisabled, removeMany, rename, readHealth, recordHealth, healthOf, forgetHealth,
	readCapabilities, capabilitiesOf, recordCapabilities, removeCapabilities, markCapabilitiesStale, capabilityCells, capabilityStatus, disabledDir, listDisabled,
	disable, enable, duplicateGroups, duplicateReport, familyGroups, dedupe, hashText, bodyHashText, suggestedName, uniqueName,
}
