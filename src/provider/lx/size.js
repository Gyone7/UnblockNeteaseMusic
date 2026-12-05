// 搜索结果里的文件大小格式化/解析。
// 参考 lx-lxwalnut-music-mobile 的 sizeFormate / parseSizeToMB：
// 展示串固定两位小数（"31.63 MB"），解析时只认 B/KB/MB/GB/TB。
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

const formatSize = size => {
	const bytes = Number(size)
	if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 B'
	const index = Math.min(UNITS.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
	return `${(bytes / Math.pow(1024, index)).toFixed(2)} ${UNITS[index]}`
}

const parseSizeToMB = size => {
	if (typeof size === 'number' && Number.isFinite(size)) {
		// 数值统一按字节处理；0 表示未知。
		return size > 0 ? size / 1024 / 1024 : 0
	}
	const match = String(size || '').trim().match(/^([\d.]+)\s*(B|KB|MB|GB|TB)?$/i)
	if (!match) return 0
	const value = parseFloat(match[1])
	if (!Number.isFinite(value)) return 0
	switch (String(match[2] || 'MB').toUpperCase()) {
		case 'B': return value / 1024 / 1024
		case 'KB': return value / 1024
		case 'GB': return value * 1024
		case 'TB': return value * 1024 * 1024
		default: return value
	}
}

// 统一构造 _types 条目：既保留参考项目使用的 size 字符串，也带上字节数，
// 测试模块可以直接用 mb 做精确比对，不必再反复解析字符串。
const typeEntry = bytes => {
	const value = Number(bytes) || 0
	if (!value) return null
	return { size: formatSize(value), bytes: value, mb: value / 1024 / 1024 }
}

module.exports = { formatSize, parseSizeToMB, typeEntry }
