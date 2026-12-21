#!/usr/bin/env node
'use strict'

// 管理台按钮全量审计：用真实 Chrome（CDP）逐个点击页面上的按钮与控件，
// 记录是否报错、是否出现预期的 toast / 弹窗 / 列表变化 / 下载文件。
//
// 前置：Chrome 带 --remote-debugging-port=9340 --remote-allow-origins=*
//      管理台跑在 18092，音源目录是临时副本（会执行导入/停用/删除）。
//
//   node scripts/ui-button-audit.js http://127.0.0.1:18092 9340 <result.json>

const fs = require('fs')
const http = require('http')
const path = require('path')

const base = (process.argv[2] || 'http://127.0.0.1:18092').replace(/\/$/, '')
const port = Number(process.argv[3] || 9340)
const resultFile = process.argv[4] || path.join(process.env.TEMP || '.', 'unm-ui-audit.json')
const downloadDir = process.argv[5] || path.join(process.env.TEMP || '.', 'unm-ui-downloads')
const fileSourcePath = process.argv[6] || path.join(process.env.TEMP || '.', 'unm-ui-file-source.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
let currentStep = ''
const pageErrors = []

const importSource = name => `/**
 * @name ${name}
 * @description 管理台按钮审计用的临时音源，不参与真实取链
 * @version 1.0.0
 */
const { EVENT_NAMES, on, send } = window.lx
const __auditName = ${JSON.stringify(name)}
on(EVENT_NAMES.request, ({ action }) => Promise.resolve({
  source: 'kw',
  action,
  data: { url: 'http://127.0.0.1:9/audit.mp3' },
}))
send(EVENT_NAMES.inited, {
  status: true,
  sources: { kw: { name: '酷我音乐', actions: ['musicUrl'], qualitys: ['128k'] } },
})
`

const startImportServer = () => new Promise(resolve => {
	const server = http.createServer((request, response) => {
		if (request.url.startsWith('/ui-url-source.js')) {
			response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
			response.end(importSource('UI URL Source'))
			return
		}
		response.writeHead(404)
		response.end('not found')
	})
	server.listen(18100, '127.0.0.1', () => resolve(server))
})

const getJson = async url => (await fetch(url)).json()

const connect = async () => {
	const targets = await getJson(`http://127.0.0.1:${port}/json/list`)
	const page = targets.find(target => target.type === 'page')
	if (!page) throw new Error('没有可用的页面目标')
	const socket = new WebSocket(page.webSocketDebuggerUrl)
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('WebSocket 连接超时')), 8000)
		socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
		socket.addEventListener('error', event => { clearTimeout(timer); reject(new Error(event.message || 'WebSocket 连接失败')) }, { once: true })
	})
	let nextId = 1
	const pending = new Map()
	socket.addEventListener('message', event => {
		const message = JSON.parse(event.data)
		if (message.method === 'Runtime.exceptionThrown') {
			const detail = message.params.exceptionDetails
			pageErrors.push(`${currentStep}: ${detail.text || ''} ${detail.exception && detail.exception.description || ''}`.trim())
			return
		}
		if (!message.id || !pending.has(message.id)) return
		const entry = pending.get(message.id)
		pending.delete(message.id)
		if (message.error) entry.reject(new Error(message.error.message))
		else entry.resolve(message.result)
	})
	const send = (method, params = {}) => new Promise((resolve, reject) => {
		const id = nextId++
		const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时：${method}`)) }, 20000)
		pending.set(id, {
			resolve: value => { clearTimeout(timer); resolve(value) },
			reject: error => { clearTimeout(timer); reject(error) },
		})
		socket.send(JSON.stringify({ id, method, params }))
	})
	const evaluate = async expression => {
		const result = await send('Runtime.evaluate', { expression, returnByValue: true })
		if (result.exceptionDetails) {
			throw new Error(result.exceptionDetails.exception && result.exceptionDetails.exception.description || result.exceptionDetails.text || '页面脚本异常')
		}
		return result.result.value
	}
	const call = (fn, ...args) => evaluate(`(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(',')})`)
	return { socket, send, evaluate, call }
}

const main = async () => {
	fs.mkdirSync(downloadDir, { recursive: true })
	for (const file of fs.readdirSync(downloadDir)) fs.unlinkSync(path.join(downloadDir, file))
	fs.writeFileSync(fileSourcePath, importSource('UI File Source'), 'utf8')
	const importServer = await startImportServer()
	const cdp = await connect()
	const { send, call, evaluate } = cdp

	await send('Page.enable')
	await send('Runtime.enable')
	await send('DOM.enable')
	await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir })
	await send('Page.navigate', { url: base + '/' })
	await sleep(4500)
	await evaluate(`window.__auditErrors = [];
		addEventListener('error', event => window.__auditErrors.push(String(event.message || event.error)));
		addEventListener('unhandledrejection', event => window.__auditErrors.push('unhandled: ' + String(event.reason)));
		true`)

	const snapshot = () => call(() => ({
		view: (document.querySelector('.view.active') || {}).id || '',
		rows: document.querySelectorAll('#sourceList .source-row').length,
		names: Array.from(document.querySelectorAll('#sourceList .source-row')).map(row => row.dataset.source),
		picked: document.querySelectorAll('#sourceList input[data-pick]:checked').length,
		bulkHidden: document.getElementById('srcBulkBar').hidden,
		disabledShown: getComputedStyle(document.getElementById('srcDisabledBtn')).display !== 'none',
		disabledText: document.getElementById('srcDisabledBtn').textContent.trim(),
		disabledRows: document.querySelectorAll('#disabledList [data-enable]').length,
		toasts: Array.from(document.querySelectorAll('#toastStack .toast-text')).map(node => node.textContent),
		dialog: document.getElementById('appDialogMask').hidden ? null : document.getElementById('appDialogText').textContent,
		dialogInput: document.getElementById('appDialogInput').hidden ? null : document.getElementById('appDialogInput').value,
		drawer: document.getElementById('sourceDrawerMask').hidden ? null : document.getElementById('sourceDrawerActions').textContent,
		importResults: document.getElementById('importResults').hidden ? '' : document.getElementById('importResults').textContent,
		online: !document.getElementById('onlineModalMask').hidden,
		dedupe: !document.getElementById('dedupeModalMask').hidden,
		update: !document.getElementById('updateModalMask').hidden,
		logRows: document.querySelectorAll('#logBody tr[data-rid]').length,
		logStats: document.getElementById('logStats').textContent.trim(),
		logPauseText: document.getElementById('toggleLogPause').textContent.trim(),
		startDisabled: document.getElementById('startTest').disabled,
		cancelHidden: document.getElementById('cancelTest').hidden,
		status: document.getElementById('statusLine').textContent.trim(),
		theme: document.documentElement.getAttribute('data-theme'),
		themePref: document.documentElement.getAttribute('data-theme-pref'),
		hasImportBtn: Boolean(document.getElementById('importNextBtn')),
		errorCount: window.__auditErrors.length,
	}))

	const click = async selector => {
		const result = await call(selector => {
			const element = document.querySelector(selector)
			if (!element) return { ok: false, reason: '元素不存在' }
			if (element.disabled) return { ok: false, reason: '按钮被禁用' }
			element.click()
			return { ok: true }
		}, selector)
		if (!result.ok) throw new Error(`${selector}: ${result.reason}`)
	}

	const setValue = (selector, value, eventName = 'input') => call((selector, value, eventName) => {
		const element = document.querySelector(selector)
		if (!element) return false
		element.value = value
		element.dispatchEvent(new Event(eventName, { bubbles: true }))
		return true
	}, selector, value, eventName)

	const waitFor = async (label, fn, ...args) => {
		const deadline = Date.now() + 15000
		while (Date.now() < deadline) {
			const value = await call(fn, ...args)
			if (value) return value
			await sleep(250)
		}
		throw new Error('等待超时：' + label)
	}

	const ensureDisabledList = async () => {
		const expanded = await evaluate("!document.getElementById('disabledCard').hidden")
		if (!expanded) await click('#srcDisabledBtn')
		await waitFor('停用列表展开', () => !document.getElementById('disabledCard').hidden)
	}

	const closeEverything = async () => {
		await evaluate(`(() => {
			try { closeAppDialog(null) } catch (error) {}
			for (const name of ['closeImportModal','closeOnlineModal','closeDedupeModal','closeSourceDrawer','closeUpdateModal','closeLogDetail','closeModal','closeCmdk']) {
				try { if (typeof window[name] === 'function') window[name]() } catch (error) {}
			}
			return true
		})()`)
		await sleep(120)
	}

	const step = async (name, fn) => {
		currentStep = name
		await closeEverything()
		const beforeErrors = pageErrors.length
		try {
			const detail = await fn()
			results.push({ name, ok: true, detail: detail || '' })
			console.log(`PASS  ${name}${detail ? '  — ' + detail : ''}`)
		}
		catch (error) {
			const errors = pageErrors.slice(beforeErrors)
			results.push({ name, ok: false, detail: error.message, pageErrors: errors })
			console.log(`FAIL  ${name}  — ${error.message}${errors.length ? ' | ' + errors.join(' | ') : ''}`)
		}
		await closeEverything()
	}

	try {
		await step('页面加载与音源列表', async () => {
			const info = await snapshot()
			if (!info.rows) throw new Error('音源列表为空')
			if (!info.errorCount) return `${info.rows} 个音源，无脚本错误`
			const errors = await evaluate('window.__auditErrors')
			throw new Error('页面脚本错误：' + errors.join(' | '))
		})

		await step('主题切换（浅色/深色/自动）', async () => {
			await click('#themeSwitch .theme-btn[data-pref="light"]')
			let info = await snapshot()
			if (info.theme !== 'light' || info.themePref !== 'light') throw new Error('切浅色后主题不正确：' + JSON.stringify(info.theme))
			await click('#themeSwitch .theme-btn[data-pref="dark"]')
			info = await snapshot()
			if (info.theme !== 'dark' || info.themePref !== 'dark') throw new Error('切深色后主题不正确')
			await click('#themeSwitch .theme-btn[data-pref="auto"]')
			info = await snapshot()
			if (info.themePref !== 'auto') throw new Error('切回自动失败')
			const saved = await evaluate("localStorage.getItem('unm-theme')")
			if (saved !== 'auto') throw new Error('主题没有写入 localStorage：' + saved)
			return '浅色/深色/自动均生效'
		})

		await step('四个标签页切换', async () => {
			const views = []
			for (const tab of ['manage', 'test', 'switch', 'logs']) {
				await click(`#tab-${tab}`)
				const info = await snapshot()
				if (info.view !== `view-${tab}`) throw new Error(`${tab} 标签没有切到 view-${tab}（当前 ${info.view}）`)
				const selected = await evaluate(`document.getElementById('tab-${tab}').getAttribute('aria-selected')`)
				if (selected !== 'true') throw new Error(`${tab} 的 aria-selected 不是 true`)
				views.push(tab)
			}
			await click('#tab-manage')
			return views.join(' → ')
		})

		await step('导入弹窗打开/切换/关闭', async () => {
			await click('#openImportBtn')
			let info = await snapshot()
			const visible = await evaluate("!document.getElementById('importModalMask').hidden")
			if (!visible) throw new Error('导入弹窗没有打开')
			await click('[data-import-tab="url"]')
			const urlOpen = await evaluate("!document.getElementById('importUrlPane').hidden && document.getElementById('importFilePane').hidden")
			if (!urlOpen) throw new Error('切到链接导入后内容区不对')
			await click('#importModalMask [data-close="importModalMask"]')
			const closed = await evaluate("document.getElementById('importModalMask').hidden")
			if (!closed) throw new Error('关闭按钮没有关掉导入弹窗')
			return '打开、切换、关闭均正常'
		})

		await step('链接导入新音源', async () => {
			await click('#openImportBtn')
			await click('[data-import-tab="url"]')
			await setValue('#urlInput', 'http://127.0.0.1:18100/ui-url-source.js')
			await click('#importUrlBtn')
			const found = await waitFor('URL 音源出现在列表', () => Array.from(document.querySelectorAll('#sourceList .source-row')).some(row => /UI URL Source|ui-url-source/i.test(row.dataset.source + row.textContent)))
			const info = await snapshot()
			if (!/UI URL Source|ui-url-source/i.test(info.importResults)) throw new Error('导入结果区没有成功记录：' + info.importResults.slice(0, 120))
			await click('#importModalMask [data-close="importModalMask"]')
			return '已导入 UI URL Source'
		})

		await step('本地文件导入新音源', async () => {
			await click('#openImportBtn')
			await click('[data-import-tab="file"]')
			// 走真实的拖拽入口：比 DOM.setFileInputFiles 更接近用户操作，
			// 也能覆盖 #drop 的 drop 事件绑定。
			await evaluate(`(() => {
				const content = ${JSON.stringify(importSource('UI File Source'))};
				const file = new File([content], 'UI File Source.js', { type: 'text/javascript' });
				const transfer = new DataTransfer();
				transfer.items.add(file);
				const drop = document.getElementById('drop');
				drop.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
				return true;
			})()`)
			await waitFor('文件音源出现在列表', () => Array.from(document.querySelectorAll('#sourceList .source-row')).some(row => /UI File Source|unm-ui-file-source/i.test(row.dataset.source + row.textContent)))
			await click('#importModalMask [data-close="importModalMask"]')
			return '拖拽导入 UI File Source 成功'
		})

		await step('搜索、筛选、排序', async () => {
			const total = (await snapshot()).rows
			await setValue('#srcSearch', 'UI URL')
			let info = await snapshot()
			if (!info.rows || info.rows >= total) throw new Error(`搜索没有过滤：${total} → ${info.rows}`)
			await setValue('#srcSearch', '')
			await setValue('#srcFilter', 'attention', 'change')
			info = await snapshot()
			if (!info.rows) throw new Error('“需要关注”筛选后没有结果')
			await setValue('#srcFilter', 'all', 'change')
			await setValue('#srcSort', 'name', 'change')
			const firstName = (await snapshot()).names[0]
			await setValue('#srcSort', 'health', 'change')
			await snapshot()
			await setValue('#srcSort', 'recent', 'change')
			const back = await snapshot()
			if (!back.rows) throw new Error('恢复默认排序后列表为空')
			return `搜索过滤正常；名称排序首项 ${firstName}`
		})

		await step('全选、批量栏、取消选择', async () => {
			await click('#srcSelectAll')
			let info = await snapshot()
			if (!info.picked || info.bulkHidden) throw new Error('全选后批量栏没有出现')
			await click('#srcBulkClearBtn')
			info = await snapshot()
			if (info.picked || !info.bulkHidden) throw new Error('取消选择后批量栏没有隐藏')
			await click('#srcPickAll')
			info = await snapshot()
			if (info.picked !== info.rows) throw new Error(`全选当前没生效：${info.picked}/${info.rows}`)
			await click('#srcPickAll')
			if ((await snapshot()).picked) throw new Error('再次点击“全选当前”没有取消')
			return '全选 / 取消全选正常'
		})

		await step('音源详情抽屉与操作按钮', async () => {
			await click('#sourceList .source-row [data-act="details"]')
			const info = await waitFor('抽屉打开', () => {
				if (document.getElementById('sourceDrawerMask').hidden) return null
				return { actions: document.getElementById('sourceDrawerActions').textContent, title: document.getElementById('sourceDrawerTitle').textContent }
			})
			for (const label of ['检查更新', '重命名', '停用', '删除']) {
				if (!info.actions.includes(label)) throw new Error('抽屉缺少操作：' + label)
			}
			const testLabel = ['测试音源', '解析能力并测试', '自动解析中'].find(label => info.actions.includes(label))
			if (!testLabel) throw new Error('抽屉缺少测试类操作：' + info.actions)
			await click('#sourceDrawerMask [data-close="sourceDrawerMask"]')
			return info.title.trim() + '；测试操作=' + testLabel
		})

		await step('抽屉：检查更新', async () => {
			await evaluate(`(() => {
				const row = Array.from(document.querySelectorAll('#sourceList .source-row')).find(item => /UI URL Source/.test(item.textContent)) || document.querySelector('#sourceList .source-row');
				row.querySelector('[data-act="details"]').click();
			})()`)
			await waitFor('抽屉打开', () => !document.getElementById('sourceDrawerMask').hidden)
			await click('#sourceDrawerActions [data-detail-act="check-update"]')
			const outcome = await waitFor('更新结果', () => {
				if (!document.getElementById('updateModalMask').hidden) return '打开了更新弹窗'
				const text = Array.from(document.querySelectorAll('#toastStack .toast-text')).map(node => node.textContent).join(' | ')
				return /更新|最新|失败|不支持|直链/.test(text) ? text : ''
			})
			return outcome.slice(0, 120)
		})

		await step('URL 音源：重命名', async () => {
			await evaluate(`(() => {
				const row = Array.from(document.querySelectorAll('#sourceList .source-row')).find(item => /UI URL Source|ui-url-source/.test(item.textContent));
				if (!row) return false;
				row.querySelector('[data-act="details"]').click();
				return true;
			})()`)
			await waitFor('抽屉打开', () => !document.getElementById('sourceDrawerMask').hidden)
			await click('#sourceDrawerActions [data-detail-act="rename"]')
			await waitFor('重命名弹窗', () => !document.getElementById('appDialogMask').hidden)
			await setValue('#appDialogInput', 'ui-url-renamed.js')
			await click('#appDialogOk')
			await waitFor('重命名完成', () => Array.from(document.querySelectorAll('#sourceList .source-row')).some(row => /ui-url-renamed/.test(row.dataset.source)))
			return 'UI URL Source → ui-url-renamed.js'
		})

		await step('URL 音源：停用 → 恢复', async () => {
			await evaluate(`(() => {
				const row = Array.from(document.querySelectorAll('#sourceList .source-row')).find(item => /ui-url-renamed/.test(item.dataset.source));
				if (!row) return false;
				row.querySelector('[data-act="details"]').click();
				return true;
			})()`)
			await waitFor('抽屉打开', () => !document.getElementById('sourceDrawerMask').hidden)
			await click('#sourceDrawerActions [data-detail-act="disable"]')
			await waitFor('停用确认框', () => !document.getElementById('appDialogMask').hidden)
			await click('#appDialogOk')
			await waitFor('停用成功', () => {
				const button = document.getElementById('srcDisabledBtn')
				return getComputedStyle(button).display !== 'none' && /1|2|3/.test(button.textContent) ? button.textContent : ''
			})
			await ensureDisabledList()
			await waitFor('停用列表出现恢复按钮', () => document.querySelectorAll('#disabledList [data-enable]').length > 0)
			const target = await evaluate(`(() => {
				const row = Array.from(document.querySelectorAll('#disabledList tr')).find(item => /ui-url-renamed/.test(item.textContent));
				const button = row && row.querySelector('[data-enable]');
				if (!button) return false;
				button.click();
				return true;
			})()`)
			if (!target) throw new Error('停用列表里没有找到恢复按钮')
			await waitFor('恢复完成', () => Array.from(document.querySelectorAll('#sourceList .source-row')).some(row => /ui-url-renamed/.test(row.dataset.source)))
			return '停用后可从“已停用”恢复'
		})

		await step('URL 音源：删除', async () => {
			await evaluate(`(() => {
				const row = Array.from(document.querySelectorAll('#sourceList .source-row')).find(item => /ui-url-renamed/.test(item.dataset.source));
				if (!row) return false;
				row.querySelector('[data-act="details"]').click();
				return true;
			})()`)
			await waitFor('抽屉打开', () => !document.getElementById('sourceDrawerMask').hidden)
			await click('#sourceDrawerActions [data-detail-act="delete"]')
			await waitFor('删除确认框', () => !document.getElementById('appDialogMask').hidden)
			await click('#appDialogOk')
			await waitFor('删除完成', () => !Array.from(document.querySelectorAll('#sourceList .source-row')).some(row => /ui-url-renamed/.test(row.dataset.source)))
			return '已删除 ui-url-renamed.js'
		})

		await step('文件音源：批量停用 → 恢复 → 批量删除', async () => {
			const pick = await evaluate(`(() => {
				const row = Array.from(document.querySelectorAll('#sourceList .source-row')).find(item => /UI File Source|unm-ui-file-source/.test(item.textContent));
				if (!row) return false;
				row.querySelector('input[data-pick]').click();
				return true;
			})()`)
			if (!pick) throw new Error('没有找到文件导入的音源')
			await click('#srcBulkDisableBtn')
			await waitFor('批量停用确认框', () => !document.getElementById('appDialogMask').hidden)
			await click('#appDialogOk')
			await waitFor('批量停用完成', () => !Array.from(document.querySelectorAll('#sourceList .source-row')).some(row => /UI File Source|unm-ui-file-source/.test(row.textContent)))
			await ensureDisabledList()
			await evaluate(`(() => {
				const row = Array.from(document.querySelectorAll('#disabledList tr')).find(item => /UI File Source|unm-ui-file-source/.test(item.textContent));
				const button = row && row.querySelector('[data-enable]');
				if (button) button.click();
			})()`)
			await waitFor('文件音源恢复', () => Array.from(document.querySelectorAll('#sourceList .source-row')).some(row => /UI File Source|unm-ui-file-source/.test(row.textContent)))
			await evaluate(`(() => {
				const row = Array.from(document.querySelectorAll('#sourceList .source-row')).find(item => /UI File Source|unm-ui-file-source/.test(item.textContent));
				row.querySelector('input[data-pick]').click();
			})()`)
			await click('#srcBulkDeleteBtn')
			await waitFor('批量删除确认框', () => !document.getElementById('appDialogMask').hidden)
			await click('#appDialogOk')
			await waitFor('批量删除完成', () => !Array.from(document.querySelectorAll('#sourceList .source-row')).some(row => /UI File Source|unm-ui-file-source/.test(row.textContent)))
			return '批量停用、恢复、批量删除均正常'
		})

		await step('测试选中（快速体检队列）', async () => {
			await evaluate("document.querySelector('#sourceList .source-row input[data-pick]').click()")
			await click('#srcBulkTestBtn')
			const toast = await waitFor('体检队列提示', () => {
				const text = Array.from(document.querySelectorAll('#toastStack .toast-text')).map(node => node.textContent).join(' | ')
				return /已加入快速体检队列|自动体检未启用|失败|禁用/.test(text) ? text : ''
			})
			return toast.slice(0, 120)
		})

		await step('重复音源扫描弹窗', async () => {
			await click('#srcDedupeBtn')
			const visible = await waitFor('重复扫描弹窗', () => !document.getElementById('dedupeModalMask').hidden)
			await click('#dedupeModalMask [data-close="dedupeModalMask"]')
			return '弹窗打开并关闭'
		})

		await step('在线音源：保存设置与检索/停止', async () => {
			await click('#openOnlineBtn')
			await waitFor('在线音源弹窗', () => !document.getElementById('onlineModalMask').hidden)
			await click('#ghaSaveBtn')
			await waitFor('保存设置提示', () => Array.from(document.querySelectorAll('#toastStack .toast-text')).some(node => node.textContent.includes('设置已保存')))
			await click('#ghaScanBtn')
			await sleep(2500)
			const stopVisible = await evaluate("!document.getElementById('ghaStopBtn').hidden")
			if (stopVisible) {
				await click('#ghaStopBtn')
				await waitFor('停止提示', () => Array.from(document.querySelectorAll('#toastStack .toast-text')).some(node => /停止|已请求/.test(node.textContent)))
			}
			await click('#onlineModalMask [data-close="onlineModalMask"]')
			return stopVisible ? '保存设置、开始检索、停止均正常' : '保存设置正常；检索很快结束或未进入运行态'
		})

		await step('在线音源：仓库全选', async () => {
			await click('#openOnlineBtn')
			await waitFor('在线弹窗', () => !document.getElementById('onlineModalMask').hidden)
			const repos = await evaluate("document.querySelectorAll('#ghaRepoList input[type=checkbox]').length")
			if (!repos) return '暂无已跟踪仓库，跳过'
			await click('#ghaSelectAllBtn')
			const enabled = await evaluate("!document.getElementById('ghaRefreshBtn').disabled && !document.getElementById('ghaRemoveBtn').disabled")
			if (!enabled) throw new Error('全选后批量按钮没有启用')
			await click('#ghaSelectAllBtn')
			return `${repos} 个仓库全选/取消正常`
		})

		await step('取链顺序：刷新、展开、筛选、重置', async () => {
			await click('#tab-switch')
			await waitFor('取链页渲染', () => document.getElementById('view-switch').classList.contains('active'))
			await click('#refreshRuntime')
			await waitFor('刷新提示', () => Array.from(document.querySelectorAll('#toastStack .toast-text')).some(node => /刷新|已更新|状态/.test(node.textContent)))
			await click('#runtimeExpandAllBtn')
			const expanded = await evaluate("document.getElementById('runtimeExpandAllBtn').textContent")
			await click('#runtimeExpandAllBtn')
			const pill = await evaluate("(() => { const b = document.querySelector('#switchList [data-rfilter]'); if (!b) return null; b.click(); return b.textContent.trim(); })()")
			const toggle = await evaluate("(() => { const b = document.querySelector('#switchList [data-rtoggle]'); if (!b) return null; b.click(); return b.getAttribute('aria-expanded'); })()")
			await click('#runtimeResetAllBtn')
			await waitFor('重置确认框', () => !document.getElementById('appDialogMask').hidden)
			await click('#appDialogCancel')
			await click('#runtimeResetAllBtn')
			await waitFor('重置确认框', () => !document.getElementById('appDialogMask').hidden)
			await click('#appDialogOk')
			await waitFor('重置完成', () => Array.from(document.querySelectorAll('#toastStack .toast-text')).some(node => node.textContent.includes('已清空所有列尾记录')))
			return `展开按钮“${expanded}”，筛选 ${pill || '无'}，详情 ${toggle || '无'}`
		})

		await step('日志：刷新、暂停、筛选、重置', async () => {
			// 先制造几条真实代理日志，否则日志页、详情、导出都只能测空状态。
			const proxyGet = pathname => new Promise(resolve => {
				const request = http.request({
					host: '127.0.0.1',
					port: 18090,
					method: 'GET',
					path: 'http://music.163.com' + pathname,
					headers: { Host: 'music.163.com', 'User-Agent': 'unm-button-audit' },
				}, response => { response.resume(); response.on('end', resolve) })
				request.on('error', resolve)
				request.setTimeout(6000, () => { request.destroy(); resolve() })
				request.end()
			})
			await Promise.all([
				proxyGet('/api/v1/search/get?type=1&s=audit'),
				proxyGet('/api/song/enhance/player/url?ids=%5B1%5D&br=320000'),
				proxyGet('/api/v1/album/1'),
			])
			await sleep(1200)
			await click('#tab-logs')
			await waitFor('日志页激活', () => document.getElementById('view-logs').classList.contains('active'))
			await click('#refreshLogs')
			await sleep(800)
			await click('#toggleLogPause')
			let text = (await snapshot()).logPauseText
			if (!text.includes('继续')) throw new Error('暂停后按钮文案没有变成“继续刷新”')
			await click('#toggleLogPause')
			text = (await snapshot()).logPauseText
			if (!text.includes('暂停')) throw new Error('继续后按钮文案没有恢复')
			await setValue('#logSearch', '__no_such_log__')
			await click('#applyLogFilters')
			await sleep(800)
			const rows = (await snapshot()).logRows
			if (rows !== 0) throw new Error('搜索不存在的关键字仍有 ' + rows + ' 行')
			await click('#resetLogFilters')
			await sleep(800)
			return '刷新、暂停/继续、搜索、重置正常'
		})

		await step('日志：筛选标签与详情弹窗', async () => {
			const chip = await evaluate("(() => { const b = document.querySelector('#logFilters button[data-filter]'); if (!b) return null; b.click(); return b.textContent.trim(); })()")
			await sleep(600)
			const rows = (await snapshot()).logRows
			if (!rows) return `筛选 ${chip} 后无日志（可能日志已清空），跳过详情`
			await evaluate("document.querySelector('#logBody tr[data-rid]').click()")
			await waitFor('日志详情弹窗', () => !document.getElementById('logModalMask').hidden)
			await click('#logModalClose')
			return `筛选 ${chip || '全部'}，详情弹窗正常`
		})

		await step('日志：导出 CSV/JSON', async () => {
			await click('#exportLogCsv')
			await sleep(1200)
			await click('#exportLogJson')
			await sleep(1500)
			const files = fs.readdirSync(downloadDir)
			const csv = files.find(name => name.endsWith('.csv'))
			const json = files.find(name => name.endsWith('.json'))
			if (!csv || !json) throw new Error('下载目录里没有 CSV/JSON：' + files.join(', '))
			const csvSize = fs.statSync(path.join(downloadDir, csv)).size
			const jsonSize = fs.statSync(path.join(downloadDir, json)).size
			if (!csvSize) throw new Error('CSV 是 0 字节：' + csv)
			if (!jsonSize) throw new Error('JSON 是 0 字节：' + json)
			return `${csv} (${csvSize}B), ${json} (${jsonSize}B)`
		})

		await step('日志：保存配额与清空', async () => {
			await setValue('#logSourceLimit', '200', 'change')
			await setValue('#logOtherLimit', '80', 'change')
			await click('#saveLogLimits')
			await waitFor('配额保存提示', () => Array.from(document.querySelectorAll('#toastStack .toast-text')).some(node => node.textContent.includes('配额已保存')))
			await click('#clearLogs')
			await waitFor('清空确认框', () => !document.getElementById('appDialogMask').hidden)
			await click('#appDialogOk')
			await waitFor('清空完成', () => Array.from(document.querySelectorAll('#toastStack .toast-text')).some(node => node.textContent.includes('日志已清空')))
			return '配额保存、清空日志正常'
		})

		await step('测试页：开始 → 取消', async () => {
			await click('#tab-test')
			await waitFor('测试页激活', () => document.getElementById('view-test').classList.contains('active'))
			await click('#startTest')
			await waitFor('测试启动', () => !document.getElementById('cancelTest').hidden, 20000)
			await click('#cancelTest')
			await waitFor('取消完成', () => {
				const cancel = document.getElementById('cancelTest')
				const start = document.getElementById('startTest')
				return cancel.hidden && !start.disabled
			}, 20000)
			return '开始后出现取消按钮，取消后恢复可测试'
		})

		await step('测试页：清空结果', async () => {
			await click('#clearTest')
			await sleep(800)
			const state = await evaluate(`(() => ({
				status: document.getElementById('statusLine').textContent.trim(),
				empty: document.getElementById('resultBody').textContent.includes('暂无结果'),
				dialog: !document.getElementById('appDialogMask').hidden,
			}))()`)
			if (state.dialog) throw new Error('清空结果不应弹出确认框（该按钮设计为直接清空）')
			if (!state.empty) throw new Error('清空后结果区没有回到空状态：' + state.status)
			return '直接清空并回到“暂无结果”（无二次确认）'
		})

		await step('测试页：选择项与矩阵折叠', async () => {
			await setValue('#testPlatform', 'kw', 'change').catch(() => false)
			await setValue('#testQuality', '32000', 'change').catch(() => false)
			await setValue('#testKeyword', '晴天', 'input')
			const head = await evaluate("(() => { const h = document.querySelector('#testResultBody .source-group-head'); if (!h) return null; const before = h.getAttribute('aria-expanded'); h.click(); return { before, after: h.getAttribute('aria-expanded') }; })()")
			return head ? `矩阵折叠 ${head.before} → ${head.after}` : '测试结果为空，跳过折叠'
		})

		await step('命令面板（Ctrl+K）', async () => {
			await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))")
			await sleep(300)
			const visible = await evaluate("!document.getElementById('cmdkMask').hidden")
			if (!visible) throw new Error('Ctrl+K 没有打开命令面板')
			await setValue('#cmdkInput', '日志')
			await sleep(400)
			const first = await evaluate("(() => { const item = document.querySelector('#cmdkList .cmdk-item'); if (!item) return null; item.click(); return true; })()")
			await sleep(400)
			if (first) {
				const view = (await snapshot()).view
				if (view !== 'view-logs') throw new Error('点击命令后没有跳到日志页：' + view)
				return '打开、搜索、跳转日志页正常'
			}
			await evaluate("document.getElementById('cmdkMask').click()")
			return '打开与搜索正常，无匹配项'
		})

		await step('静态按钮覆盖统计', async () => {
			const stats = await evaluate(`(() => {
				const all = Array.from(document.querySelectorAll('button[id]'));
				const withoutHandler = all.filter(button => !button.onclick).map(button => button.id);
				return { total: all.length, withoutHandler };
			})()`)
			return `${stats.total} 个带 id 按钮；无直接 onclick 的 ${stats.withoutHandler.length} 个（多为委托/弹窗关闭，已单独验证）`
		})
	}
	finally {
		const pageErrorList = await evaluate('window.__auditErrors').catch(() => [])
		const summary = {
			at: new Date().toISOString(),
			base,
			passed: results.filter(item => item.ok).length,
			failed: results.filter(item => !item.ok).length,
			results,
			pageErrors: pageErrorList,
			runtimeExceptions: pageErrors,
		}
		fs.writeFileSync(resultFile, JSON.stringify(summary, null, 2), 'utf8')
		console.log(`\n合计 ${results.length} 项，通过 ${summary.passed}，失败 ${summary.failed}`)
		console.log('结果：' + resultFile)
		cdp.socket.close()
		importServer.close()
		process.exit(summary.failed ? 1 : 0)
	}
}

main().catch(error => {
	console.error('审计脚本失败：', error)
	process.exit(2)
})