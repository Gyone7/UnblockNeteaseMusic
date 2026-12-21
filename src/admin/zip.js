// Minimal ZIP reader for GitHub release assets.
//
// GitHub only ships source packs as .zip, and the project deliberately keeps
// zero runtime dependencies, so this walks the central directory by hand.
// It supports the two methods every release uses (stored / deflate) and refuses
// zip64, encrypted entries and anything that would blow up memory.
const zlib = require('zlib')

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

const DEFAULT_LIMITS = Object.freeze({
	maxArchiveBytes: 128 * 1024 * 1024,
	maxEntries: 200,
	maxNameBytes: 1024,
	maxEntryBytes: 8 * 1024 * 1024,
	maxTotalBytes: 64 * 1024 * 1024,
})

const findEndOfCentralDirectory = buffer => {
	// EOCD is 22 bytes plus an optional comment of up to 64 KB.
	const floor = Math.max(0, buffer.length - 22 - 0xffff)
	for (let offset = buffer.length - 22; offset >= floor; offset -= 1) {
		if (buffer.readUInt32LE(offset) === EOCD_SIG) return offset
	}
	return -1
}

// Some older upstream bundles were packed on Windows without the UTF-8 flag
// and store Chinese directory names in GBK. Prefer UTF-8 when the bytes are
// valid UTF-8, otherwise fall back to GBK so entries like `优质/xxx.js` remain
// filterable instead of turning into replacement characters.
const decodeEntryName = (bytes, flags) => {
	const utf8 = bytes.toString('utf8')
	if (flags & 0x800) return utf8
	if (!utf8.includes('\uFFFD')) return utf8
	try { return new TextDecoder('gbk', { fatal: true }).decode(bytes) }
	catch (error) { return utf8 }
}

const readZip = (input, options = {}) => {
	const limits = Object.assign({}, DEFAULT_LIMITS, options)
	const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || '')
	if (buffer.length < 22) throw new Error('不是有效的 zip 文件')
	if (buffer.length > limits.maxArchiveBytes) throw new Error('zip 压缩包超过大小上限')

	const eocd = findEndOfCentralDirectory(buffer)
	if (eocd < 0) throw new Error('不是有效的 zip 文件（缺少中央目录尾部）')

	const entryCount = buffer.readUInt16LE(eocd + 10)
	const directorySize = buffer.readUInt32LE(eocd + 12)
	const directoryOffset = buffer.readUInt32LE(eocd + 16)
	if (entryCount === 0xffff || directoryOffset === 0xffffffff) throw new Error('暂不支持 zip64 压缩包')
	if (entryCount > limits.maxEntries) throw new Error(`zip 内文件过多（${entryCount}），最多 ${limits.maxEntries}`)
	if (directoryOffset + directorySize > eocd) throw new Error('zip 中央目录越界')

	const entries = []
	let total = 0
	let cursor = directoryOffset

	for (let index = 0; index < entryCount; index += 1) {
		if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIG) {
			throw new Error('zip 中央目录损坏')
		}
		const flags = buffer.readUInt16LE(cursor + 8)
		const method = buffer.readUInt16LE(cursor + 10)
		const compressedSize = buffer.readUInt32LE(cursor + 20)
		const uncompressedSize = buffer.readUInt32LE(cursor + 24)
		const nameLength = buffer.readUInt16LE(cursor + 28)
		const extraLength = buffer.readUInt16LE(cursor + 30)
		const commentLength = buffer.readUInt16LE(cursor + 32)
		const localOffset = buffer.readUInt32LE(cursor + 42)
		const nameBytes = buffer.slice(cursor + 46, cursor + 46 + nameLength)
		const rawName = decodeEntryName(nameBytes, flags)

		cursor += 46 + nameLength + extraLength + commentLength
		if (cursor > directoryOffset + directorySize || cursor > buffer.length) throw new Error('zip 中央目录越界')
		// Never hand an untrusted entry name to an extractor. Reject both POSIX
		// and Windows traversal syntax, drives, NUL/control bytes and duplicates.
		if (!nameLength || nameLength > limits.maxNameBytes || rawName.includes('\\') || rawName.includes('\u0000')
			|| /[\u0001-\u001f\u007f]/.test(rawName) || rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)
			|| rawName.split('/').some(part => part === '..' || part === '.')) {
			throw new Error('zip 包含不安全的文件路径')
		}
		if (entries.some(entry => entry.name === rawName)) throw new Error('zip 包含重复的文件路径')

		if (flags & 0x1) throw new Error('不支持加密的 zip 条目')
		if (uncompressedSize > limits.maxEntryBytes) throw new Error(`zip 内单文件超过 ${Math.round(limits.maxEntryBytes / 1024 / 1024)}MB`)
		if (localOffset + 30 > buffer.length) throw new Error('zip 本地文件头越界')

		const local = localOffset
		if (buffer.readUInt32LE(local) !== LOCAL_SIG) throw new Error('zip 本地文件头损坏')
		const localNameLength = buffer.readUInt16LE(local + 26)
		const localExtraLength = buffer.readUInt16LE(local + 28)
		const dataStart = local + 30 + localNameLength + localExtraLength
		const dataEnd = dataStart + compressedSize
		if (dataEnd > buffer.length || dataEnd > directoryOffset) throw new Error('zip 文件数据越界')
		const localFlags = buffer.readUInt16LE(local + 6)
		const localName = decodeEntryName(buffer.slice(local + 30, local + 30 + localNameLength), localFlags)
		if (localName !== rawName) throw new Error('zip 本地文件头与中央目录名称不一致')

		const raw = buffer.slice(dataStart, dataEnd)
		let data
		if (method === 0) data = Buffer.from(raw)
		else if (method === 8) {
			try { data = zlib.inflateRawSync(raw, { maxOutputLength: uncompressedSize + 1 }) }
			catch (error) { throw new Error('zip 解压失败或单文件超过大小上限') }
		}
		else throw new Error(`不支持的 zip 压缩方式 ${method}`)

		if (data.length !== uncompressedSize) throw new Error('zip 解压后大小与目录不一致')
		total += data.length
		if (total > limits.maxTotalBytes) throw new Error(`zip 解压后总大小超过 ${Math.round(limits.maxTotalBytes / 1024 / 1024)}MB`)

		entries.push({ name: rawName, size: data.length, data })
	}

	return entries
}

module.exports = { readZip, DEFAULT_LIMITS }
