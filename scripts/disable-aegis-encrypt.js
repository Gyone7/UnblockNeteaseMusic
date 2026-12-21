#!/usr/bin/env node
'use strict'

// 网易云 PC 客户端（3.1.4x）的音质切换依赖 eapi，而客户端一旦启用 Aegis 加密
// 就会把接口整体切到 /xeapi/ 信封，代理解不开该信封，level 参数丢失，
// 表现就是“无损 / Hi-Res 点不动、始终停在极高”。
//
// 客户端是否启用加密由配置中心下发项 network#aegisEncryptEnabled 决定，
// 本地缓存在 webdata/file/configCenter。把该项改成 false 后，客户端整个进程
// 都走 eapi，音质切换恢复正常（本机实测：true → xeapi、切档无效；false → eapi、切档生效）。
//
// 用法：
//   node scripts/disable-aegis-encrypt.js --status
//   node scripts/disable-aegis-encrypt.js --apply [--restart]
//   node scripts/disable-aegis-encrypt.js --watch 30 [--restart]

const fs = require('fs')
const path = require('path')
const {execFileSync} = require('child_process')

const FLAG = '"network#aegisEncryptEnabled"'
const DEFAULT_FILE = path.join(process.env.LOCALAPPDATA || '', 'NetEase', 'CloudMusic', 'webdata', 'file', 'configCenter')
const DEFAULT_EXE = 'D:\\software\\CloudMusic\\cloudmusic.exe'

const parseFlag = text => {
	const index = text.indexOf(FLAG)
	if (index < 0) return null
	const tail = text.slice(index + FLAG.length, index + FLAG.length + 16)
	const match = /^\s*:\s*(true|false)/.exec(tail)
	return match ? match[1] === 'true' : null
}

// 只改这一个键，其余内容保持字节级不变；已经是 false 时返回 null 表示无需改动。
const patch = text => {
	const current = parseFlag(text)
	if (current === null) return null
	if (current === false) return null
	return text.replace(`${FLAG}:true`, `${FLAG}:false`)
}

const readConfig = file => {
	if (!fs.existsSync(file)) throw new Error(`找不到配置文件：${file}`)
	return fs.readFileSync(file, 'utf8')
}

const status = file => {
	const text = readConfig(file)
	const enabled = parseFlag(text)
	const stat = fs.statSync(file)
	return {file, enabled, bytes: stat.size, updatedAt: stat.mtime.toISOString()}
}

const apply = file => {
	const text = readConfig(file)
	const next = patch(text)
	if (next == null) return {changed: false, enabled: parseFlag(text)}
	const backup = `${file}.aegis-off.bak`
	if (!fs.existsSync(backup)) fs.copyFileSync(file, backup)
	fs.writeFileSync(file, next)
	return {changed: true, enabled: parseFlag(next), backup}
}

const killClient = () => {
	try {
		execFileSync('taskkill', ['/IM', 'cloudmusic.exe', '/F'], {stdio: 'ignore'})
	} catch (error) {}
}

const startClient = exe => {
	const child = require('child_process').spawn(exe, [], {detached: true, stdio: 'ignore'})
	child.unref()
}

const main = () => {
	const args = process.argv.slice(2)
	const get = (name, fallback) => {
		const index = args.indexOf(name)
		return index >= 0 && args[index + 1] ? args[index + 1] : fallback
	}
	const file = get('--file', DEFAULT_FILE)
	const exe = get('--exe', DEFAULT_EXE)

	if (args.includes('--status')) {
		console.log(JSON.stringify(status(file), null, 2))
		return
	}

	if (args.includes('--watch')) {
		const interval = Number(get('--watch', '30')) || 30
		const tick = () => {
			try {
				const result = apply(file)
				if (result.changed) console.log(`[${new Date().toISOString()}] 已把 aegisEncryptEnabled 改回 false`)
			} catch (error) {
				console.error(`[${new Date().toISOString()}] ${error.message}`)
			}
		}
		tick()
		setInterval(tick, interval * 1000)
		return
	}

	if (args.includes('--apply')) {
		const result = apply(file)
		console.log(result.changed ? `已关闭 Aegis 加密（备份：${result.backup}）` : 'Aegis 加密已是关闭状态，无需改动')
		if (args.includes('--restart')) {
			killClient()
			setTimeout(() => startClient(exe), 2000)
			console.log('客户端已重启')
		}
		return
	}

	console.log(`用法：
  node scripts/disable-aegis-encrypt.js --status
  node scripts/disable-aegis-encrypt.js --apply [--restart]
  node scripts/disable-aegis-encrypt.js --watch 30`)
}

if (require.main === module) main()

module.exports = {FLAG, parseFlag, patch, status, apply}