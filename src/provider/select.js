const config = require('../config')

module.exports = list => list[0]

// 保持可读属性，但底层跟随统一配置（ENABLE_FLAC 可在运行时读取）。
Object.defineProperty(module.exports, 'ENABLE_FLAC', {
	enumerable: true,
	get: () => config.sources.flac,
})