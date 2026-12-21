const HEADER_LIMIT = 8192
const HEADER_LINES = 80

// Official LX source header fields. `@update_url` is a project extension used
// by this admin panel; it is not part of the official custom-source header.
const OFFICIAL_KEYS = new Set(['name', 'description', 'version', 'author', 'homepage'])
const EXTENSION_KEYS = new Set(['update_url', 'updateurl'])
const KNOWN_KEYS = new Set([...OFFICIAL_KEYS, ...EXTENSION_KEYS])

const normalizeKey = key => String(key || '').toLowerCase().replace(/-/g, '_')

const cleanValue = value => String(value == null ? '' : value)
	.replace(/\s*\*\/\s*$/, '')
	.replace(/\s*\/\/\s*$/, '')
	.trim()

const parseFields = rawScript => {
	const text = String(rawScript == null ? '' : rawScript).replace(/^\uFEFF/, '')
	const fields = {}
	text.slice(0, HEADER_LIMIT).split(/\r?\n/).slice(0, HEADER_LINES).forEach(line => {
		const match = line.match(/(?:^|[\s/*])@([A-Za-z0-9_-]+)\s+(.+?)\s*$/u)
		if (!match) return
		const key = normalizeKey(match[1])
		if (!KNOWN_KEYS.has(key)) return
		if (fields[key] == null) fields[key] = cleanValue(match[2])
	})

	const updateUrl = fields.update_url || fields.updateurl || null
	return {
		name: fields.name || null,
		description: fields.description || null,
		version: fields.version || null,
		author: fields.author || null,
		homepage: fields.homepage || null,
		updateUrl,
	}
}

const httpUrl = value => {
	try {
		const parsed = new URL(String(value || '').trim())
		return parsed.protocol === 'http:' || parsed.protocol === 'https:'
	}
	catch (error) {
		return false
	}
}

// 兼容早期/第三方 LX 源：有的脚本没有 @name，但会通过
// `window.lx` 或 `globalThis.lx` 注册自己。洛雪官方对缺失 @name 的脚本
// 也会用文件名兜底导入，这里不再一刀切拒绝。
const LX_RUNTIME_RE = /(?:globalThis|window)\s*(?:\.\s*lx|\[\s*['"]lx['"]\s*\])|EVENT_NAMES\s*[:=]|lx\.request\s*=|lx\.on\s*\(/u

const parseHeader = rawScript => {
	const fields = parseFields(rawScript)
	const warnings = []
	if (!fields.name) warnings.push('缺少 @name，将使用文件名或链接名兜底')
	else if (Array.from(fields.name).length > 24) warnings.push('@name 超过官方建议的 24 个字符')
	if (fields.description && Array.from(fields.description).length > 36) warnings.push('@description 超过官方建议的 36 个字符')
	if (fields.homepage && !httpUrl(fields.homepage)) warnings.push('@homepage 不是有效的 HTTP 地址')
	if (fields.updateUrl && !httpUrl(fields.updateUrl)) warnings.push('@update_url 不是有效的 HTTP 地址')
	const legacyRuntime = LX_RUNTIME_RE.test(String(rawScript || ''))
	return Object.assign({}, fields, {
		valid: Boolean(fields.name) || legacyRuntime,
		legacyRuntime,
		warnings,
	})
}

const parseScriptInfo = (rawScript, filePath) => {
	const fields = parseHeader(rawScript)
	return Object.assign({}, fields, {
		rawScript: String(rawScript == null ? '' : rawScript),
		path: filePath,
	})
}

const readScriptInfo = filePath => {
	const fs = require('fs')
	try {
		return parseScriptInfo(fs.readFileSync(filePath, 'utf8'), filePath)
	}
	catch (error) {
		return Object.assign(parseScriptInfo('', filePath), { readError: error })
	}
}

module.exports = {
	HEADER_LIMIT,
	OFFICIAL_KEYS,
	EXTENSION_KEYS,
	parseHeader,
	parseScriptInfo,
	readScriptInfo,
}
