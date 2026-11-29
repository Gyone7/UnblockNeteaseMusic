'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const zlib = require('node:zlib')
const { readZip } = require('../src/admin/zip')

const makeZip = entries => {
	const locals = []
	const centrals = []
	let offset = 0
	for (const { name, data, declaredSize = data.length, method = 0, localName = name } of entries) {
		const rawName = Buffer.from(name)
		const rawLocalName = Buffer.from(localName)
		const local = Buffer.alloc(30)
		local.writeUInt32LE(0x04034b50, 0)
		local.writeUInt16LE(method, 8)
		local.writeUInt16LE(rawLocalName.length, 26)
		locals.push(local, rawLocalName, data)
		const central = Buffer.alloc(46)
		central.writeUInt32LE(0x02014b50, 0)
		central.writeUInt16LE(method, 10)
		central.writeUInt16LE(rawName.length, 28)
		central.writeUInt32LE(data.length, 20)
		central.writeUInt32LE(declaredSize, 24)
		central.writeUInt32LE(offset, 42)
		centrals.push(central, rawName)
		offset += local.length + rawLocalName.length + data.length
	}
	const directory = Buffer.concat(centrals)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(entries.length, 8)
	end.writeUInt16LE(entries.length, 10)
	end.writeUInt32LE(directory.length, 12)
	end.writeUInt32LE(offset, 16)
	return Buffer.concat([...locals, directory, end])
}

test('ZIP 读取保留合法文件内容', () => {
	const entries = readZip(makeZip([{ name: 'repo-main/source.js', data: Buffer.from('globalThis.lx') }]))
	assert.equal(entries.length, 1)
	assert.equal(entries[0].name, 'repo-main/source.js')
	assert.equal(entries[0].data.toString(), 'globalThis.lx')
})

test('ZIP 拒绝 POSIX/Windows 路径穿越、绝对路径和重复名称', () => {
	for (const name of ['../escape.js', 'repo/../../escape.js', '..\\escape.js', '/absolute.js', 'C:/escape.js']) {
		assert.throws(() => readZip(makeZip([{ name, data: Buffer.from('x') }])), /不安全/)
	}
	const entry = { name: 'same.js', data: Buffer.from('x') }
	assert.throws(() => readZip(makeZip([entry, entry])), /重复/)
	assert.throws(() => readZip(makeZip([{ ...entry, localName: 'other.js' }])), /名称不一致/)
})

test('ZIP deflate 解压受声明大小约束，不能 zip bomb', () => {
	const data = zlib.deflateRawSync(Buffer.alloc(128 * 1024, 0x41))
	assert.throws(() => readZip(makeZip([{ name: 'bomb.js', data, declaredSize: 16, method: 8 }]), { maxEntryBytes: 1024 }), /超过|解压失败/)
})

test('ZIP 拒绝伪造的中央目录边界', () => {
	const zip = makeZip([{ name: 'source.js', data: Buffer.from('data') }])
	zip.writeUInt32LE(0xffffff00, zip.length - 6)
	assert.throws(() => readZip(zip), /越界/)
})
