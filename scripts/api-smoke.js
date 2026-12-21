#!/usr/bin/env node
'use strict'

// 管理台接口冒烟脚本：检查关键接口的可用性，并核对“源码里的路由”是否都写进了
// docs/接口文档.md，避免文档随代码漂移。
//
// 用法：
//   node scripts/api-smoke.js [baseUrl] [--with-github] [--verbose]
// 默认 baseUrl = http://127.0.0.1:8088

const fs = require('fs')
const path = require('path')

const args = process.argv.slice(2)
const base = (args.find(arg => /^https?:\/\//.test(arg)) || 'http://127.0.0.1:8088').replace(/\/$/, '')
const withGithub = args.includes('--with-github')
const verbose = args.includes('--verbose')

const root = path.resolve(__dirname, '..')
const results = []

const record = (name, ok, detail) => {
	results.push({ name, ok, detail })
	const mark = ok ? 'PASS' : 'FAIL'
	console.log(`${mark}  ${name}${detail ? '  — ' + detail : ''}`)
}

const request = async (pathname, options = {}) => {
	if (options.sse) {
		// SSE 不会自己结束：拿到响应头就 abort，避免脚本挂住。
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), 600)
		try {
			const response = await fetch(base + pathname, { signal: controller.signal })
			return { status: response.status, headers: response.headers, text: '', json: null }
		}
		finally {
			clearTimeout(timer)
			controller.abort()
		}
	}
	const response = await fetch(base + pathname, Object.assign({ redirect: 'manual' }, options))
	const text = await response.text()
	let json = null
	try { json = JSON.parse(text) } catch (error) { /* 非 JSON 响应 */ }
	return { status: response.status, headers: response.headers, text, json }
}

const expect = async (name, pathname, check, options) => {
	try {
		const res = await request(pathname, options)
		if (verbose) console.log(`  → ${res.status} ${pathname}`)
		const problem = check(res)
		if (problem) record(name, false, problem)
		else record(name, true, `${res.status}`)
	}
	catch (error) {
		record(name, false, error.message)
	}
}

const run = async () => {
	await expect('健康检查', '/health', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (!res.json || res.json.ok !== true) return 'ok 不为 true'
		if (typeof res.json.sourceCount !== 'number') return '缺少 sourceCount'
		return null
	})

	await expect('Prometheus 指标', '/metrics', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (!/^#|process_/m.test(res.text)) return '响应不像 Prometheus 文本'
		return null
	})

	await expect('主状态', '/api/state', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (!Array.isArray(res.json.sources)) return '缺少 sources 数组'
		if (!res.json.qualityMeta || !res.json.qualityMeta.rank) return '缺少 qualityMeta'
		return null
	})

	await expect('日志分页', '/api/logs?pageSize=5&filter=all', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (!Array.isArray(res.json.items)) return '缺少 items'
		if (!res.json.stats) return '缺少 stats'
		return null
	})

	await expect('日志配置', '/api/logs/config', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (!res.json.limits || !res.json.bounds) return '缺少 limits/bounds'
		return null
	})

	await expect('日志详情 404', '/api/logs/detail?rid=__missing__', res => {
		if (res.status !== 404) return `期望 404，实际 ${res.status}`
		return null
	})

	await expect('测试结果快照', '/api/test/results', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (!('running' in res.json)) return '缺少 running'
		return null
	})

	await expect('重复音源扫描', '/api/sources/duplicates', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (res.json.ok !== true) return 'ok 不为 true'
		return null
	})

	await expect('路由配置导出', '/api/routing/config/export', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (!res.json.config) return '缺少 config'
		return null
	})

	await expect('禁用单元快照', '/api/quality-bans', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (res.json.ok !== true) return 'ok 不为 true'
		return null
	})

	await expect('缺参数校验', '/api/sources/rename', res => {
		if (res.status !== 400) return `期望 400，实际 ${res.status}`
		return null
	}, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })

	await expect('未知路由 404', '/api/__not_found__', res => {
		if (res.status !== 404) return `期望 404，实际 ${res.status}`
		return null
	})

	await expect('SSE 日志流', '/api/logs/stream', res => {
		if (res.status !== 200) return `status ${res.status}`
		if (!String(res.headers.get('content-type') || '').includes('text/event-stream')) return 'Content-Type 不是 SSE'
		return null
	}, { sse: true })

	if (withGithub) {
		await expect('GitHub 状态', '/api/github/status', res => {
			if (res.status !== 200) return `status ${res.status}`
			if (res.json.ok !== true) return 'ok 不为 true'
			return null
		})
		await expect('自动检索状态', '/api/github/auto/state', res => {
			if (res.status !== 200) return `status ${res.status}`
			if (res.json.ok !== true) return 'ok 不为 true'
			return null
		})
	}
}

// ---- 文档与源码一致性 ----
const checkDocs = () => {
	const sourceFile = path.join(root, 'src', 'admin', 'index.js')
	const docFile = path.join(root, 'docs', '接口文档.md')
	if (!fs.existsSync(sourceFile)) {
		record('文档一致性', false, '缺少源码 src/admin/index.js')
		return
	}
	// docs/ 是内部文档目录，被 .gitignore 忽略、不随公开仓库发布，缺省时跳过而不是报错。
	if (!fs.existsSync(docFile)) {
		record('文档一致性', true, '未找到 docs/接口文档.md（内部文档不入库），跳过')
		return
	}
	const source = fs.readFileSync(sourceFile, 'utf8')
	const doc = fs.readFileSync(docFile, 'utf8')
	const routes = []
	for (const match of source.matchAll(/on\('([A-Z]+)',\s*'([^']+)'/g)) {
		routes.push({ method: match[1], path: match[2] })
	}
	const missing = routes.filter(route => !doc.includes(route.path))
	if (missing.length) {
		record('文档一致性', false, `未写入文档：${missing.map(r => `${r.method} ${r.path}`).join(', ')}`)
	}
	else record('文档一致性', true, `${routes.length} 条路由均已记录`)
}

const main = async () => {
	console.log(`\n接口冒烟：${base}\n`)
	await run()
	checkDocs()
	const failed = results.filter(item => !item.ok)
	console.log(`\n合计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`)
	if (failed.length) {
		for (const item of failed) console.log(`  FAIL ${item.name}: ${item.detail}`)
		process.exitCode = 1
	}
}

main().catch(error => {
	console.error('冒烟脚本异常：', error)
	process.exitCode = 1
})