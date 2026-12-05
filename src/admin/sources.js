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
		const tmp = healthFile() + '.tmp'
		fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
		fs.renameSync(tmp, healthFile())
	}
	catch (error) {}
}

// 一键去重：多余的同内容文件移到 .disabled/dedupe-<时间>/，不直接删。
const dedupe = (options = {}) => {
	const groups = duplicateGroups(options)
	const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
	const dest = path.join(disabledDir(), `dedupe-${stamp}`)
	const moved = []
	const failed = []
	if (groups.length) {
		try { fs.mkdirSync(dest, { recursive: true }) }
		catch (error) {}
	}
	for (const group of groups) {
		for (const extra of group.extras) {
			const from = path.join(dir(), extra.name)
			try {
				fs.renameSync(from, path.join(dest, extra.name))
				removeCapabilities(extra.name)
				forgetHealth(extra.name)
				moved.push({ name: extra.name, kept: group.keep })
			}
			catch (error) {
				failed.push({ name: extra.name, error: (error && error.message) || '移动失败' })
			}
		}
	}
	return { groups: groups.length, moved, failed, dir: groups.length ? dest : null }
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

const readHealth = () => {
	try {
		const data = JSON.parse(fs.readFileSync(healthFile(), 'utf8'))
		return data && typeof data === 'object' ? data : {}
	}
	catch (error) {
		return {}
	}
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
		const tmp = healthFile() + '.tmp'
		fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
		fs.renameSync(tmp, healthFile())
	}
	catch (error) {}
	return data[name]
}

const healthOf = name => readHealth()[name] || null

// Runtime capabilities come from the source's official `inited` event. They
// are cached separately so the management page can explain which platforms and
// qualities a source actually declares without executing every script on load.
const capabilitiesFile = () => path.join(dir(), '.capabilities.json')

const readCapabilities = () => {
	try {
		const data = JSON.parse(fs.readFileSync(capabilitiesFile(), 'utf8'))
		return data && typeof data === 'object' ? data : {}
	}
	catch (error) {
		return {}
	}
}

const capabilitiesOf = name => readCapabilities()[name] || null

const recordCapabilities = (name, payload) => {
	if (!name) return null
	const data = readCapabilities()
	data[name] = Object.assign({}, payload, { at: Date.now() })
	try {
		ensureDir()
		const tmp = capabilitiesFile() + '.tmp'
		fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
		fs.renameSync(tmp, capabilitiesFile())
	}
	catch (error) {}
	return data[name]
}

const removeCapabilities = name => {
	const data = readCapabilities()
	if (!name || !data[name]) return
	delete data[name]
	try {
		const tmp = capabilitiesFile() + '.tmp'
		fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
		fs.renameSync(tmp, capabilitiesFile())
	}
	catch (error) {}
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
		try {
			const tmp = healthFile() + '.tmp'
			fs.writeFileSync(tmp, JSON.stringify(health), 'utf8')
			fs.renameSync(tmp, healthFile())
		}
		catch (error) {}
	}
	const capabilities = readCapabilities()
	if (capabilities[entry.name]) {
		capabilities[clean] = capabilities[entry.name]
		delete capabilities[entry.name]
		try {
			const tmp = capabilitiesFile() + '.tmp'
			fs.writeFileSync(tmp, JSON.stringify(capabilities), 'utf8')
			fs.renameSync(tmp, capabilitiesFile())
		}
		catch (error) {}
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
	removeCapabilities(entry.name)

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
	return clean
}

module.exports = {
	dir, ensureDir, sanitizeName, entries, sortedEntries, resolveEntry,
	displayNameOf,
	validateSourceContent, save, remove, removeDisabled, removeMany, rename, readHealth, recordHealth, healthOf, forgetHealth,
	readCapabilities, capabilitiesOf, recordCapabilities, removeCapabilities, disabledDir, listDisabled,
	disable, enable, duplicateGroups, dedupe, hashText, bodyHashText, suggestedName, uniqueName,
}
