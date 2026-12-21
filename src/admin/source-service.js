const { swallow } = require('../util/swallow')
const path = require('path')
const fs = require('fs')
const sources = require('./sources')
const runtimeHealth = require('../provider/lx/runtime-health')
const qualityHealth = require('../provider/lx/quality-health')
const urlCache = require('../provider/lx/url-cache')
const { forgetRuntime } = require('../provider/lx/source-runtime')
const routingConfig = require('../routing-config')
const testResults = require('./test-results')

const mutationLocks = new Map()
const withMutationLock = (key, action) => {
	const previous = mutationLocks.get(key) || Promise.resolve()
	const next = previous.catch(() => {}).then(action)
	mutationLocks.set(key, next)
	return next.finally(() => { if (mutationLocks.get(key) === next) mutationLocks.delete(key) })
}

const sourcePath = name => path.join(sources.dir(), name)

const invalidateRuntime = (name, options = {}) => {
	forgetRuntime(sourcePath(name))
	runtimeHealth.reset(name)
	qualityHealth.reset(name)
	// 更新脚本后旧能力表必须硬清掉：保留 “stale” 快照会让已删/已换源继续
	// 出现在取链页（幽灵单元格）。新脚本 inited 后由 auto-pipeline 重新写入。
	sources.removeCapabilities(name)
	// 同名重新导入/更新时，旧文件的 0/n 体检记录不能继续挂在新文件上。
	// 否则后台还没排到复测，页面就已经显示一个与当前脚本无关的“未通过”。
	try { sources.forgetHealth(name) } catch (error) { swallow('admin/source-service.js#1', error) }
	urlCache.clear()
}

// 同一个脚本反复被检索到时，旧版本会被命名成 `-2`、`-3` 留在目录里。
// 导入前把同 @name、同作者的旧版本移到 .disabled/superseded-*，只保留最新
// 一份参与路由；内容完全相同的文件会返回 duplicate，交给调用方按“已存在”跳过。
const supersedeFamily = (label, content) => {
	const scriptInfo = require('../provider/lx/script-info')
	const header = scriptInfo.parseHeader(content)
	const family = String(header.name || label || '').trim().replace(/\.js$/i, '')
	if (!family) return { moved: [] }
	const normAuthor = normAuthorOf
	const author = normAuthor(header.author)
	const newHash = sources.hashText(content)
	const victims = []
	for (const entry of entriesWithHeader()) {
		if (entry.family !== family) continue
		if (author && entry.author && entry.author !== author) continue
		if (entry.hash === newHash) return { moved: [], duplicate: entry.name }
		victims.push(entry.name)
	}
	if (!victims.length) return { moved: [] }
	const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
	const dest = path.join(sources.disabledDir(), `superseded-${stamp}`)
	const moved = []
	for (const name of victims) {
		try {
			fs.mkdirSync(dest, { recursive: true })
			fs.renameSync(path.join(sources.dir(), name), path.join(dest, name))
			sources.removeCapabilities(name)
			sources.forgetHealth(name)
			moved.push(name)
		}
		catch (error) { swallow('admin/source-service.js#2', error) }
	}
	return { moved }
}

const normAuthorOf = value => String(value || '').trim().split(/[\s/(（:：]/)[0].toLowerCase()

const entriesWithHeader = () => {
	const scriptInfo = require('../provider/lx/script-info')
	return sources.entries().map(entry => {
		let header = {}
		let hash = ''
		try {
			const text = fs.readFileSync(entry.path, 'utf8')
			header = scriptInfo.parseHeader(text.slice(0, 8192))
			hash = sources.hashText(text)
		}
		catch (error) { swallow('admin/source-service.js#3', error) }
		const family = String((header && header.name) || '').trim().replace(/\.js$/i, '')
			|| entry.name.replace(/\.js$/i, '').replace(/-\d+$/, '')
		return {
			name: entry.name,
			family,
			author: normAuthorOf(header && header.author),
			version: (header && header.version) || '',
			hash,
		}
	})
}

const importSource = (name, content) => {
	const cleanName = sources.sanitizeName(name)
	const existed = Boolean(cleanName && sources.resolveEntry(cleanName))
	const saved = sources.save(name, content)
	invalidateRuntime(saved, {keepCapabilities: existed})
	testResults.removeSource(saved, sources.displayNameOf(saved))
	// Updating a source also invalidates cached delivery URLs, whether invoked
	// by the admin button or by a GitHub pull.
	if (existed) urlCache.clear()
	// 所有落盘路径（本地上传、链接导入、GitHub 手动/自动导入、定时拉取）都从
	// 这里走，统一入队自动解析与体检；lazy require 避免和 auto-pipeline 循环依赖。
	try { require('./auto-pipeline').enqueue([saved]) } catch (error) { swallow('admin/source-service.js#4', error) }
	return {
		name: saved,
		created: !existed,
		updated: existed,
	}
}

const renameSource = (name, nextName) => {
	const renamed = sources.rename(name, nextName)
	forgetRuntime(sourcePath(name))
	forgetRuntime(sourcePath(renamed))
	require('./github').renameOrigin(name, renamed)
	runtimeHealth.migrate(name, renamed)
	qualityHealth.migrate(name, renamed)
	routingConfig.renameSource(name, renamed)
	testResults.renameSource(name, renamed, sources.displayNameOf(renamed))
	urlCache.clear()
	return renamed
}

const removeSource = (name, options = {}) => {
	const displayName = sources.displayNameOf(name)
	const removed = options.disabled ? sources.removeDisabled(name) : sources.remove(name)
	forgetRuntime(sourcePath(removed))
	sources.forgetHealth(removed)
	sources.removeCapabilities(removed)
	runtimeHealth.remove(removed)
	qualityHealth.reset(removed)
	routingConfig.forgetSource(removed)
	testResults.removeSource(removed, displayName)
	urlCache.clear()
	return removed
}

const removeSources = (names, options) => {
	const removed = []
	const failed = []
	for (const name of names || []) {
		try { removed.push(removeSource(name, options)) }
		catch (error) { failed.push({ name, error: (error && error.message) || '删除失败' }) }
	}
	return { removed, failed }
}

const disableSource = name => {
	const displayName = sources.displayNameOf(name)
	const disabled = sources.disable(name)
	forgetRuntime(sourcePath(disabled))
	sources.forgetHealth(disabled)
	sources.removeCapabilities(disabled)
	runtimeHealth.remove(disabled)
	qualityHealth.reset(disabled)
	testResults.removeSource(disabled, displayName)
	urlCache.clear()
	return disabled
}

const disableSources = names => {
	const disabled = []
	const failed = []
	for (const name of names || []) {
		try { disabled.push(disableSource(name)) }
		catch (error) { failed.push({ name, error: (error && error.message) || '停用失败' }) }
	}
	return { disabled, failed }
}

const enableSource = name => {
	const enabled = sources.enable(name)
	urlCache.clear()
	return enabled
}

const dedupeSources = (options = {}) => {
	const result = sources.dedupe(options)
	for (const item of result.moved) {
		forgetRuntime(sourcePath(item.name))
		sources.forgetHealth(item.name)
		sources.removeCapabilities(item.name)
		runtimeHealth.remove(item.name)
		qualityHealth.reset(item.name)
		routingConfig.forgetSource(item.name)
		testResults.removeSource(item.name)
	}
	if (result.moved.length) urlCache.clear()
	return result
}

const reconcileTestResults = () =>
	testResults.reconcile(sources.entries().map(entry => ({
		name: entry.name,
		display: sources.displayNameOf(entry),
	})))

module.exports = {
	withMutationLock,
	importSource,
	supersedeFamily,
	renameSource,
	removeSource,
	removeSources,
	disableSource,
	disableSources,
	enableSource,
	dedupeSources,
	reconcileTestResults,
}
