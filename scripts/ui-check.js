#!/usr/bin/env node
'use strict'

// 管理台 UI 冒烟：通过 Chrome DevTools Protocol 打开真实页面，检查
//   1. 音源列表是否渲染
//   2. toast 是否堆叠（不再互相顶掉）
//   3. confirmDialog / promptDialog 是否可用且返回正确
//   4. 测试页“取消测试”按钮初始隐藏
// 并输出一张带 toast + 弹窗的截图。
//
// 启动浏览器（必须带 remote-allow-origins，否则 Chrome 会拒绝 WebSocket）：
//   chrome --headless --disable-gpu --remote-debugging-port=9333 \
//          --remote-allow-origins=* --user-data-dir=<tmp> about:blank
// 然后：
//   node scripts/ui-check.js http://127.0.0.1:8088 9333 ui-check.png

const fs = require('fs')

const base = (process.argv[2] || 'http://127.0.0.1:8088').replace(/\/$/, '')
const port = Number(process.argv[3] || 9333)
const outFile = process.argv[4] || 'ui-check.png'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const getJson = async url => {
	const response = await fetch(url)
	return response.json()
}

const main = async () => {
	const targets = await getJson(`http://127.0.0.1:${port}/json/list`)
	const page = targets.find(target => target.type === 'page')
	if (!page) throw new Error('没有可用的页面目标')

	const socket = new WebSocket(page.webSocketDebuggerUrl)
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('WebSocket 连接超时')), 8000)
		socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
		socket.addEventListener('error', event => {
			clearTimeout(timer)
			reject(new Error(event.message || 'WebSocket 连接失败'))
		}, { once: true })
	})

	let nextId = 1
	const pending = new Map()
	socket.addEventListener('message', event => {
		const message = JSON.parse(event.data)
		if (!message.id || !pending.has(message.id)) return
		const entry = pending.get(message.id)
		pending.delete(message.id)
		if (message.error) entry.reject(new Error(message.error.message))
		else entry.resolve(message.result)
	})
	const send = (method, params = {}) => new Promise((resolve, reject) => {
		const id = nextId++
		const timer = setTimeout(() => {
			pending.delete(id)
			reject(new Error(`CDP 超时：${method}`))
		}, 15000)
		pending.set(id, {
			resolve: value => { clearTimeout(timer); resolve(value) },
			reject: error => { clearTimeout(timer); reject(error) },
		})
		socket.send(JSON.stringify({ id, method, params }))
	})
	const evaluate = async expression => {
		const result = await send('Runtime.evaluate', {
			expression,
			returnByValue: true,
		})
		if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || '页面脚本异常')
		return result.result.value
	}

	await send('Page.enable')
	await send('Runtime.enable')
	await send('Page.navigate', { url: base + '/' })
	await sleep(5000)

	const report = {}
	report.title = await evaluate('document.title')
	report.sourceRows = await evaluate("document.querySelectorAll('#sourceList .source-row').length")

	// toast 队列：连续两条应同时存在
	report.toastCount = await evaluate(`(() => {
		toast('第一条提示');
		toast('第二条错误提示', true);
		return document.querySelectorAll('#toastStack .toast').length;
	})()`)

	// 确认框：先挂起，再点确定，读取 Promise 结果
	await evaluate(`window.__confirmResult = 'pending'; confirmDialog('删除这个音源？', {title:'删除音源', danger:true}).then(v => { window.__confirmResult = v; });`)
	await sleep(300)
	report.confirmVisible = await evaluate("!document.getElementById('appDialogMask').hidden")
	await evaluate("document.getElementById('appDialogOk').click()")
	await sleep(200)
	report.confirmResult = await evaluate('window.__confirmResult')

	// 输入框：填入新名字后确定
	await evaluate(`window.__promptResult = null; promptDialog('重命名音源', 'old.js', {title:'重命名'}).then(v => { window.__promptResult = v; });`)
	await sleep(300)
	report.promptVisible = await evaluate("!document.getElementById('appDialogMask').hidden")
	await evaluate("document.getElementById('appDialogInput').value = 'new-name.js'")
	await evaluate("document.getElementById('appDialogOk').click()")
	await sleep(200)
	report.promptResult = await evaluate('window.__promptResult')

	// 取消按钮初始隐藏
	await evaluate("document.getElementById('tab-test').click()")
	await sleep(300)
	report.cancelHidden = await evaluate("document.getElementById('cancelTest').hidden")

	// 留一条 toast 和一个确认框用于截图
	await evaluate(`(() => {
		toast('已导入 2 个音源，1 个失败', false);
		confirmDialog('停用「示例音源」？文件会移到 .disabled/，可随时恢复。', {title:'停用音源', okText:'停用'});
		return 'ok';
	})()`)
	await sleep(400)
	const shot = await send('Page.captureScreenshot', { format: 'png' })
	fs.writeFileSync(outFile, Buffer.from(shot.data, 'base64'))

	const checks = [
		['页面标题', report.title.includes('UnblockNeteaseMusic')],
		['音源列表渲染', report.sourceRows > 0],
		['toast 堆叠', report.toastCount >= 2],
		['确认框可见', report.confirmVisible === true],
		['确认框返回 true', report.confirmResult === true],
		['输入框返回新名字', report.promptResult === 'new-name.js'],
		['取消按钮初始隐藏', report.cancelHidden === true],
	]
	let failed = 0
	for (const [name, ok] of checks) {
		console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
		if (!ok) failed++
	}
	console.log('截图：' + outFile)
	console.log(`合计 ${checks.length} 项，失败 ${failed}`)
	try { socket.close() } catch (error) { /* ignore */ }
	// undici 的 WebSocket 可能让事件循环悬挂，这里显式退出。
	process.exit(failed ? 1 : 0)
}

main().catch(error => {
	console.error('UI 冒烟失败：', error.message)
	process.exit(1)
})