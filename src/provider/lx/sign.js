const crypto = require('crypto')
const { md5 } = require('./utils')

// QQ Music "zzc" signature, ported from lx-music-desktop tx/utils/crypto.js
const PART_1_INDEXES = [23, 14, 6, 36, 16, 40, 7, 19]
const PART_2_INDEXES = [16, 1, 32, 12, 19, 27, 8, 5]
const SCRAMBLE_VALUES = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179]

const zzcSign = text => {
	const hash = crypto.createHash('sha1').update(String(text)).digest('hex')
	const part1 = PART_1_INDEXES.map(index => hash[index]).join('')
	const part2 = PART_2_INDEXES.map(index => hash[index]).join('')
	const part3 = SCRAMBLE_VALUES.map((value, index) => value ^ parseInt(hash.slice(index * 2, index * 2 + 2), 16))
	const base64 = Buffer.from(part3).toString('base64').replace(/[\\/+=]/g, '')
	return `zzc${part1}${base64}${part2}`.toLowerCase()
}

// Migu search signature, ported from lx-music-desktop mg/musicSearch.js
const MIGU_DEVICE_ID = '963B7AA0D21511ED807EE5846EC87D20'
const MIGU_SIGN_MD5 = '6cdc72a439cef99a3418d2a78aa28c73'
const miguSign = (time, text) => md5(`${text}${MIGU_SIGN_MD5}yyapp2d16148780a1dcc7408e06336b98cfd50${MIGU_DEVICE_ID}${time}`)

module.exports = { zzcSign, miguSign, MIGU_DEVICE_ID }
