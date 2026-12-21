#!/usr/bin/env node
'use strict'

// 汇总 scripts/simulate-client-quality.js 的结果：
// 用实测 FLAC 位深/采样率或 MP3 码率判定“真实交付档位”，
// 再与客户端请求档位比较，区分精确、偏高、滑档。
// 用法：node scripts/summarize-quality-sim.js docs/音质滑档模拟-20261206.json [--md docs/report.md]

const fs = require('fs')
const path = require('path')
const { qualityMeets } = require('../src/provider/lx/quality')

const args = process.argv.slice(2)
const positional = []
const extraInputs = []
let mdOut = null
for (let index = 0; index < args.length; index += 1) {
	if (args[index] === '--md') {
		mdOut = args[index + 1]
		index += 1
	}
	else if (args[index] === '--extra') {
		extraInputs.push(args[index + 1])
		index += 1
	}
	else if (!args[index].startsWith('--')) positional.push(args[index])
}
const input = positional[0] || path.join(__dirname, '..', 'docs', '音质滑档模拟-20261206.json')
if (!mdOut) mdOut = input.replace(/\.json$/, '.md')

const data = JSON.parse(fs.readFileSync(input, 'utf8'))
const rows = (data.results || []).map(row => Object.assign({}, row, { run: '切档' }))
extraInputs.forEach(file => {
	const extra = JSON.parse(fs.readFileSync(file, 'utf8'))
	;(extra.results || []).forEach(row => rows.push(Object.assign({}, row, { run: '冷启动' })))
})

const RANK = {
	'32k': 0, '64k': 1, '128k': 2, '192k': 3, '256k': 4, '320k': 5,
	flac: 6, flac24bit: 7, '24bit': 7,
	atmos: 8, atmos_plus: 8.1, sky: 8.2, vivid: 8.3, hires: 9, master: 10, jymaster: 10,
}
const LABEL = {
	'128k': '标准 128k', '320k': '极高 320k', flac: '无损 FLAC', flac24bit: '24bit FLAC',
	hires: 'Hi-Res', jymaster: '超清母带',
}

const specTierOf = spec => {
	if (!spec) return null
	if (spec.flac) {
		const bits = Number(spec.bitsPerSample) || 0
		const rate = Number(spec.sampleRate) || 0
		const channels = Number(spec.channels) || 0
		if (channels >= 6) return 'sky'
		if (bits >= 24 && rate >= 176400) return 'jymaster'
		if (bits >= 24 && rate >= 48000) return 'hires'
		if (bits >= 24) return 'flac24bit'
		return 'flac'
	}
	if (spec.mp3) {
		const kbps = Number(spec.bitrateKbps) || 0
		if (kbps >= 320) return '320k'
		if (kbps >= 192) return '192k'
		if (kbps >= 128) return '128k'
		return null
	}
	return null
}

const formatSpec = spec => {
	if (!spec) return '-'
	if (spec.flac) return `${spec.bitsPerSample}bit/${Math.round(spec.sampleRate / 100) / 10}kHz/${spec.channels}ch FLAC`
	if (spec.mp3) return `MP3 ${spec.bitrateKbps || '?'}kbps/${Math.round((spec.sampleRate || 0) / 100) / 10}kHz`
	return '-'
}

const judged = rows.map(row => {
	const spec = (row.probe && row.probe.spec) || row.systemSpec || null
	const actualTier = specTierOf(spec)
	const requestedTier = row.requestedQuality
	const actualRank = actualTier ? RANK[actualTier] : null
	const requestedRank = requestedTier ? RANK[requestedTier] : null
	let verdict = 'unknown'
	if (actualTier && requestedTier) {
		// 不能只比 rank：高解析契约必须按实测规格判定，24bit/48kHz 的
		// hires 不满足更高档契约，必须算明示滑档。
		if (!qualityMeets(actualTier, requestedTier)) verdict = 'downgrade'
		else if (actualRank > requestedRank) verdict = 'higher'
		else verdict = 'exact'
	}
	// 请求档位被回显但实测不足 → 静默滑档；响应 level 已经低于请求 → 明示滑档。
	const silent = verdict === 'downgrade' && row.responseLevel === row.requestedLevel
	return Object.assign({}, row, { actualTier, actualRank, requestedRank, verdict, silent, specLabel: formatSpec(spec) })
})

const counts = judged.reduce((map, row) => {
	map[row.verdict] = (map[row.verdict] || 0) + 1
	return map
}, {})
const runCounts = judged.reduce((map, row) => {
	map[row.run] = (map[row.run] || 0) + 1
	return map
}, {})
const byLevel = {}
judged.forEach(row => {
	const key = row.requestedLevel
	byLevel[key] = byLevel[key] || { total: 0, exact: 0, higher: 0, downgrade: 0, unknown: 0 }
	byLevel[key].total += 1
	byLevel[key][row.verdict] += 1
})

const shortSource = name => String(name || '-').replace(/\.js$/, '')
const tableRows = judged.map(row => {
	const verdictText = {
		exact: '精确',
		higher: '不低于请求',
		downgrade: row.silent ? '静默滑档' : '明示滑档',
		unknown: '无法判定',
	}[row.verdict]
	const note = row.verdict === 'downgrade'
		? (row.silent ? `回显 ${row.responseLevel}，实测仅 ${row.actualTier || '?'}` : `回退 ${row.responseLevel}（${row.actualTier || '?'}）`)
		: row.verdict === 'higher'
			? `实测 ${row.actualTier}，不低于请求`
			: ''
	return `| ${row.run || '-'} | ${row.song} | ${row.requestedLevel} | ${row.responseLevel || '-'} | ${row.specLabel} | ${verdictText} | ${shortSource(row.log && row.log.source)} / ${row.log && row.log.platform || '-'} | ${row.log && row.log.cached ? '是' : '否'} | ${note} |`
})

const md = []
md.push('# 客户端模拟听歌音质滑档报告')
md.push('')
md.push(`- 时间：${new Date(data.summary.startedAt).toLocaleString('zh-CN')} ~ ${new Date(data.summary.finishedAt).toLocaleString('zh-CN')}`)
md.push(`- 代理：${data.summary.proxy}`)
md.push(`- 样本：${rows.length} 次播放请求（${Object.entries(runCounts).map(([run, count]) => `${run} ${count} 次`).join('，')}；覆盖 ${[...new Set(rows.map(row => row.song))].length} 首歌）`)
md.push(`- 结论：精确 ${counts.exact || 0} 次，不低于请求 ${counts.higher || 0} 次，滑档 ${counts.downgrade || 0} 次（其中静默滑档 ${judged.filter(row => row.silent).length} 次），无法判定 ${counts.unknown || 0} 次。`)
md.push('')
md.push('## 按请求档位')
md.push('')
md.push('| 请求档位 | 次数 | 精确 | 不低于请求 | 滑档 | 无法判定 |')
md.push('| --- | ---: | ---: | ---: | ---: | ---: |')
Object.keys(byLevel).forEach(level => {
	const item = byLevel[level]
	md.push(`| ${level} | ${item.total} | ${item.exact} | ${item.higher} | ${item.downgrade} | ${item.unknown} |`)
})
md.push('')
md.push('## 明细')
md.push('')
md.push('| 场景 | 歌曲 | 请求 | 响应 level | 实测规格 | 判定 | 来源 / 平台 | 缓存 | 说明 |')
md.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
md.push(...tableRows)
md.push('')
md.push('> 实测规格来自直链文件头：FLAC 解析 STREAMINFO 的位深/采样率，MP3 解析首帧码率；缓存命中时仍按实际文件测量。')
md.push('> “静默滑档”指响应 level 仍回显请求档位（客户端会显示切换成功），但文件规格低于该档位；“明示滑档”指响应已回退到更低档位。')
md.push('')

fs.mkdirSync(path.dirname(mdOut), { recursive: true })
fs.writeFileSync(mdOut, md.join('\n'))
console.log(md.join('\n'))
console.log(`saved: ${mdOut}`)

