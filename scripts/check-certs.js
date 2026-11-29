#!/usr/bin/env node
'use strict'

// Read-only certificate validation. It never creates, overwrites or rotates a
// certificate/CA.
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const dir = path.resolve(process.argv[2] || process.env.LX_CERT_DIR || path.join(root, 'certs'))

const read = name => {
	const file = path.join(dir, name)
	try {
		return fs.readFileSync(file)
	}
	catch (error) {
		throw new Error(`无法读取 ${file}: ${error.message}`)
	}
}

const parse = (name, value) => {
	try {
		return new crypto.X509Certificate(value)
	}
	catch (error) {
		throw new Error(`${name} 不是有效证书: ${error.message}`)
	}
}

const main = () => {
	const cert = parse('server.crt', read('server.crt'))
	const ca = parse('ca.crt', read('ca.crt'))
	const key = crypto.createPrivateKey(read('server.key'))

	const keyMatches = cert.checkPrivateKey(key)
	const caIssued = cert.checkIssued(ca)
	let verified = false
	try {
		verified = cert.verify(ca.publicKey)
	}
	catch (error) {}

	const now = new Date()
	const certValid = now >= new Date(cert.validFrom) && now <= new Date(cert.validTo)
	const caValid = now >= new Date(ca.validFrom) && now <= new Date(ca.validTo)
	const san = String(cert.subjectAltName || '')
	const result = {
		dir,
		serverSubject: cert.subject,
		serverIssuer: cert.issuer,
		serverValidFrom: cert.validFrom,
		serverValidTo: cert.validTo,
		caSubject: ca.subject,
		caValidFrom: ca.validFrom,
		caValidTo: ca.validTo,
		san,
		keyMatches,
		caIssued,
		verified,
		certValid,
		caValid,
		ok: Boolean(keyMatches && caIssued && verified && certValid && caValid),
	}
	console.log(JSON.stringify(result, null, 2))
	if (!result.ok) process.exitCode = 1
}

try {
	main()
}
catch (error) {
	console.error('cert check failed:', error.message)
	process.exitCode = 1
}
