const path = require('path')
const sources = require('./sources')
const runtimeHealth = require('../provider/lx/runtime-health')
const platformHealth = require('../provider/lx/platform-health')
const cellHealth = require('../provider/lx/cell-health')
const urlCache = require('../provider/lx/url-cache')
const { forgetRuntime } = require('../provider/lx/source-runtime')
const routingConfig = require('../routing-config')

const mutationLocks = new Map()
const withMutationLock = (key, action) => {
	const previous = mutationLocks.get(key) || Promise.resolve()
	const next = previous.catch(() => {}).then(action)
	mutationLocks.set(key, next)
	return next.finally(() => { if (mutationLocks.get(key) === next) mutationLocks.delete(key) })
}

const sourcePath = name => path.join(sources.dir(), name)

const invalidateRuntime = name => {
	forgetRuntime(sourcePath(name))
	runtimeHealth.reset(name)
	platformHealth.removeSource(name)
	cellHealth.reset(name)
	sources.removeCapabilities(name)
	urlCache.clear()
}

const importSource = (name, content) => {
	const hadActive = Boolean(sources.activeEntry())
	const cleanName = sources.sanitizeName(name)
	const existed = Boolean(cleanName && sources.resolveEntry(cleanName))
	const saved = sources.save(name, content)
	if (!hadActive) sources.activate(saved)
	invalidateRuntime(saved)
	// Updating a source also invalidates cached delivery URLs, whether invoked
	// by the admin button or by a GitHub pull.
	if (existed) urlCache.clear()
	return {
		name: saved,
		created: !existed,
		updated: existed,
		autoActivated: !hadActive && sources.getActiveName() === saved,
	}
}

const renameSource = (name, nextName) => {
	const renamed = sources.rename(name, nextName)
	forgetRuntime(sourcePath(name))
	forgetRuntime(sourcePath(renamed))
	require('./github').renameOrigin(name, renamed)
	runtimeHealth.migrate(name, renamed)
	platformHealth.migrateSource(name, renamed)
	cellHealth.migrate(name, renamed)
	routingConfig.renameSource(name, renamed)
	urlCache.clear()
	return renamed
}

const removeSource = (name, options = {}) => {
	const removed = options.disabled ? sources.removeDisabled(name) : sources.remove(name)
	forgetRuntime(sourcePath(removed))
	sources.forgetHealth(removed)
	runtimeHealth.remove(removed)
	platformHealth.removeSource(removed)
	cellHealth.reset(removed)
	routingConfig.forgetSource(removed)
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
	const disabled = sources.disable(name)
	forgetRuntime(sourcePath(disabled))
	sources.forgetHealth(disabled)
	runtimeHealth.remove(disabled)
	platformHealth.removeSource(disabled)
	cellHealth.reset(disabled)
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

const dedupeSources = () => {
	const result = sources.dedupe()
	for (const item of result.moved) {
		forgetRuntime(sourcePath(item.name))
		sources.forgetHealth(item.name)
		runtimeHealth.remove(item.name)
		platformHealth.removeSource(item.name)
		cellHealth.reset(item.name)
		routingConfig.forgetSource(item.name)
	}
	if (result.moved.length) urlCache.clear()
	return result
}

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
}
