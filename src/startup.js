// 启动保护：服务刚启动、LX 音源还没完成 inited 时，播放取链请求先快速失败。
// 目的不是提升可用性，而是避免客户端在空窗期拿到 30 秒试听并写入本地缓存。
const PLAYBACK_PATH = /\/song\/enhance\/(player|download)\/url/i

const isPlaybackPath = value => PLAYBACK_PATH.test(String(value || ''))

const shouldGuard = (ready, path) => !ready && isPlaybackPath(path)

const parsePorts = value => {
	const parts = String(value == null ? '' : value).split(':')
	if (!parts.length || parts.length > 2 || parts.some(part => !/^\d+$/.test(part))) return null
	const ports = parts.map(Number)
	return ports.every(port => Number.isInteger(port) && port >= 1 && port <= 65535) ? ports : null
}

module.exports = { isPlaybackPath, shouldGuard, parsePorts }
