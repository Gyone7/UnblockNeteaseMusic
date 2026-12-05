'use strict'

// 有界、逐档执行器：不同阶梯不并发；当前档全部失败/耗尽后才进入下一档。
// 每个候选有独立超时，所有迟到结果在 attemptOne 的 canceled 检查后被隔离。
const runRoute = async ({ stages, route, deadline, attemptOne, recordTimeout, trace = () => {} }) => {
	const state = { winner: null, attempts: 0, stopped: false, stopReason: null, stages: [] }
	const active = new Set()
	const sourceInflight = new Map()
	const cellInflight = new Map()
	const cellKey = candidate => `${candidate.source.file}|${candidate.platform}|${candidate.quality}`
	const remaining = () => Math.max(0, deadline - Date.now())
	const change = (map, key, delta) => {
		const value = (map.get(key) || 0) + delta
		if (value > 0) map.set(key, value)
		else map.delete(key)
	}
	const cancelAll = () => { for (const reservation of Array.from(active)) reservation.cancel() }
	const stop = reason => {
		if (state.stopped) return
		state.stopped = true
		state.stopReason = reason
		cancelAll()
	}
	const canLaunch = candidate => {
		const platformKey = `${candidate.platform}|${candidate.quality}`
		return !state.stopped && !state.winner && remaining() > 0
		&& state.attempts < route.maxAttempts
		&& candidate.source.attempts < route.sourceTries
		&& (candidate.source.platformTries.get(platformKey) || 0) < route.qualityTries
		&& (sourceInflight.get(candidate.source.file) || 0) < route.sourceInflight
		&& (cellInflight.get(cellKey(candidate)) || 0) < route.cellInflight
	}

	const execute = async (stage, candidate) => {
		let logicalDone = false
		let physicalDone = false
		let timedOut = false
		let wake
		const reservation = {
			promise: new Promise(resolve => { wake = resolve }),
			cancel: () => release(),
		}
		const sourceKey = candidate.source.file
		const cell = cellKey(candidate)
		const startedAt = Date.now()
		const releasePhysical = () => {
			if (physicalDone) return
			physicalDone = true
			change(sourceInflight, sourceKey, -1)
			change(cellInflight, cell, -1)
		}
		const release = () => {
			if (logicalDone) return
			logicalDone = true
			stage.inflight -= 1
			clearTimeout(reservation.timer)
			active.delete(reservation)
			wake()
		}
		reservation.cancel = () => release()
		stage.inflight += 1
		stage.attempts += 1
		state.attempts += 1
		change(sourceInflight, sourceKey, 1)
		change(cellInflight, cell, 1)
		active.add(reservation)
		const budget = Math.max(0, Math.min(route.candidateBudgetMs, remaining(), stage.deadline - Date.now()))
		reservation.timer = setTimeout(() => {
			if (logicalDone) return
			timedOut = true
			stage.failures += 1
			recordTimeout(candidate, Math.max(0, Date.now() - startedAt))
			release()
		}, budget)
		trace({ type: 'start', stage: stage.quality, candidate })
		try {
			const result = await attemptOne(candidate, () => logicalDone || state.stopped)
			if (logicalDone || state.stopped || state.winner) return
			if (result && result.url) {
				state.winner = result
				release()
				stop('matched')
			}
			else if (result && result.failed) {
				stage.failures += 1
				stage.failureReason = result.error || '取链失败'
			}
			else if (result && result.miss) stage.misses += 1
			else if (result && result.skipped) {
				state.attempts = Math.max(0, state.attempts - 1)
				stage.attempts = Math.max(0, stage.attempts - 1)
			}
		}
		catch (error) {
			if (!logicalDone && !state.stopped) {
				stage.failures += 1
				stage.failureReason = String((error && error.message) || error || '取链异常')
			}
		}
		finally {
			releasePhysical()
			release()
			trace({ type: 'end', stage: stage.quality, candidate, timedOut, canceled: logicalDone })
		}
	}

	const executeStage = async (descriptor, order) => {
		const stagesLeft = stages.slice(order).filter(item => item.candidates.length > 0).length || 1
		const fairShare = Math.max(1, Math.floor(remaining() / stagesLeft))
		const budget = route.rungBudgetMs > 0 ? Math.min(route.rungBudgetMs, fairShare) : fairShare
		const stage = {
			quality: descriptor.quality, cursor: 0, inflight: 0, attempts: 0,
			failures: 0, misses: 0, failureReason: null,
			deadline: Math.min(deadline, Date.now() + budget),
		}
		const report = { quality: stage.quality, attempts: 0, failures: 0, outcome: 'pending' }
		state.stages.push(report)
		const failureLimit = ['atmos', 'atmos_plus', 'sky', 'vivid', 'jyeffect'].includes(stage.quality)
			? Math.min(route.atmosTries, route.rungFailures) : route.rungFailures
		while (!state.stopped && !state.winner && remaining() > 0 && Date.now() < stage.deadline) {
			while (!state.stopped && !state.winner && stage.inflight < route.hedge && active.size < route.slots
				&& state.attempts < route.maxAttempts && stage.failures < failureLimit
				&& remaining() > 0 && Date.now() < stage.deadline) {
				let candidate = null
				while (stage.cursor < descriptor.candidates.length) {
					const next = descriptor.candidates[stage.cursor++]
					if (canLaunch(next)) { candidate = next; break }
				}
				if (!candidate) break
				execute(stage, candidate)
			}
			report.attempts = stage.attempts
			if (state.winner || state.stopped || !stage.inflight || stage.cursor >= descriptor.candidates.length && !stage.inflight) break
			if (!active.size) break
			await Promise.race(Array.from(active).map(item => item.promise))
		}
		// 不让当前档的迟到任务与下一档重叠。
		cancelAll()
		report.attempts = stage.attempts
		report.failures = stage.failures
		report.outcome = state.winner ? 'matched'
			: (Date.now() >= stage.deadline || remaining() <= 0 ? 'timeout'
			: (stage.failures >= failureLimit ? 'failure-limit' : 'exhausted'))
		return report
	}

	try {
		for (let order = 0; order < stages.length && !state.winner && !state.stopped && remaining() > 0; order += 1) {
			const result = await executeStage(stages[order], order)
			trace({ type: 'stage-end', stage: stages[order].quality, result })
			if (state.attempts >= route.maxAttempts && !state.winner) stop('max-attempts')
		}
		if (!state.winner && !state.stopped) stop(remaining() <= 0 ? 'deadline' : 'exhausted')
	}
	finally { cancelAll() }
	return state
}

module.exports = { runRoute }
