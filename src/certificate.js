// MITM 证书的定位与读取。
//
// 之前 server.js 把路径写死成项目根目录的 server.key / server.crt，导致
// 入口脚本和生成脚本必须把证书从持久化的 certs/ 再复制一份到根目录，
// “生成、存储、读取”三处各写一套路径。这里统一成一次解析：
//
//   1. LX_TLS_KEY / LX_TLS_CERT   直接指定文件（优先级最高，便于挂载 secret）
//   2. LX_CERT_DIR/server.key|crt 指定目录，默认 <项目>/certs
//   3. <项目>/server.key|crt      兼容旧部署（证书曾被复制到根目录）
//
// 只负责读文件，不做生成、不做复制，生成仍交给 scripts/generate-certs.sh。
const fs = require('fs')
const path = require('path')
const tls = require('tls')
const {X509Certificate} = require('crypto')
const config = require('./config')

const ROOT = path.join(__dirname, '..')
const NAMES = { key: 'server.key', cert: 'server.crt' }

const candidates = kind => {
	const name = NAMES[kind]
	const override = kind === 'key' ? config.certs.key : config.certs.cert
	const list = []
	// 显式 secret 路径必须 fail closed；拼错/挂载失败时不能悄悄使用另一套证书。
	if (override) list.push(path.resolve(override))
	else {
		list.push(path.join(config.certs.dir, name))
		list.push(path.join(ROOT, name))
	}
	return [...new Set(list)]
}

const isFile = file => {
	try { return fs.statSync(file).isFile() } catch (error) { return false }
}

const resolve = kind => {
	const list = candidates(kind)
	const found = list.find(isFile)
	if (found) return found
	const error = new Error(
		`MITM 证书缺失：找不到 ${NAMES[kind]}。已查找：${list.join(' | ')}。`
		+ '请先运行 scripts/generate-certs.sh，或用 LX_CERT_DIR / LX_TLS_KEY / LX_TLS_CERT 指定位置。'
	)
	error.code = 'CERT_NOT_FOUND'
	error.candidates = list
	throw error
}

const validate = (key, cert) => {
	try {
		const leaf = new X509Certificate(cert)
		const now = Date.now()
		if (Date.parse(leaf.validFrom) > now || Date.parse(leaf.validTo) < now) {
			throw Object.assign(new Error('MITM 证书不在有效期内'), {code: 'CERT_EXPIRED'})
		}
		// 在 listen 前验证密钥解析与公私钥匹配，避免每次 TLS 握手才失败。
		tls.createSecureContext({key, cert})
	}
	catch (error) {
		if (error && (error.code === 'CERT_EXPIRED' || error.code === 'CERT_INVALID')) throw error
		throw Object.assign(new Error('MITM 证书或私钥无效：' + error.message, {cause: error}), {code: 'CERT_INVALID'})
	}
}

const load = () => {
	const keyPath = resolve('key')
	const certPath = resolve('cert')
	const key = fs.readFileSync(keyPath)
	const cert = fs.readFileSync(certPath)
	validate(key, cert)
	return {key, cert, keyPath, certPath}
}

module.exports = { load, resolve, candidates, validate, ROOT }
