const path = require('path')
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
	// An update replaces the file, but the old capability table is still the
	// only routing knowledge until the new script reports `inited`. Keep it as
	// a stale snapshot instead of collapsing the 取链 table to zero columns.
	if (options.keepCapabilities === false) sources.removeCapabilities(name)
	else sources.markCapabilitiesStale(name)
	urlCache.clear()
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
	try { require('./auto-pipeline').enqueue([saved]) } catch (error) {}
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
	renameSource,
	removeSource,
	removeSources,
	disableSource,
	disableSources,
	enableSource,
	dedupeSources,
	reconcileTestResults,
}
