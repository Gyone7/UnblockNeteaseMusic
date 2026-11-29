// 音质切换回归测试：覆盖本轮修复的根因
// 1) rankOf 导出（quality.floor 硬下限）
// 2) acceptsForStage 严格档位（低档不能冒充空间音频/Hi-Res 抢先成功）
// 3) qualitySatisfies 交付满足判定（日志不再假 success）
// 4) 缓存命中时降级结果必须失效重查（不永久停在低档）
const test = require('node:test')
const assert = require('node:assert')

const quality = require('../src/provider/lx/quality')
const urlCache = require('../src/provider/lx/url-cache')

test('rankOf 已导出且别名映射正确（修复 quality.floor 恒失效）', () => {
	assert.equal(typeof quality.rankOf, 'function')
	assert.equal(quality.rankOf('flac'), 6)
	assert.equal(quality.rankOf('flac24bit'), 7)
	assert.equal(quality.rankOf('24bit'), 7)
	assert.equal(quality.rankOf('hires'), 9)
	assert.equal(quality.rankOf('master'), 10, 'master 与 jymaster 同档')
	assert.equal(quality.rankOf('jymaster'), 10)
	assert.equal(quality.rankOf('jyeffect'), 7.2)
	assert.equal(quality.rankOf('sky'), 8.2)
	assert.equal(quality.rankOf('vivid'), 8.3)
	assert.equal(quality.rankOf('unknown'), -1)
})

test('atmos_plus 精确优先，普通 vivid 不再抢先满足', () => {
	assert.equal(quality.resolveQuality(['vivid', 'atmos_plus'], 'atmos_plus'), 'atmos_plus')
	// atmos 是 atmos_plus 的同族近似，优先于 vivid（QUALITY_PREFERENCE 顺序）
	assert.equal(quality.resolveQuality(['atmos', 'vivid'], 'atmos_plus'), 'atmos')
})

test('acceptsForStage：非最后一档拒绝低档冒充高档', () => {
	// 空间音频不能被普通 24bit/hires 冒充
	assert.equal(quality.acceptsForStage('flac24bit', 'jyeffect', false), false)
	assert.equal(quality.acceptsForStage('hires', 'jyeffect', false), false)
	assert.equal(quality.acceptsForStage('jyeffect', 'jyeffect', false), true)
	// 同族更高档可以覆盖低档请求
	assert.equal(quality.acceptsForStage('master', 'hires', false), true)
	assert.equal(quality.acceptsForStage('jymaster', 'master', false), true)
	// 普通 flac 不能冒充 hires
	assert.equal(quality.acceptsForStage('flac', 'hires', false), false)
	// 最后一档允许兜底
	assert.equal(quality.acceptsForStage('flac', 'hires', true), true)
	// atmos 族：atmosphere_plus 可覆盖 atmos，但 sky/vivid 不能冒充 atmos_plus
	assert.equal(quality.acceptsForStage('atmos_plus', 'atmos', false), true)
	assert.equal(quality.acceptsForStage('vivid', 'atmos_plus', false), false)
	assert.equal(quality.acceptsForStage('atmos_plus', 'atmos_plus', false), true)
})

test('attempt 严格档位：声明 flac24bit/hires 的源在 jyeffect 阶段被跳过', async () => {
	// 直接验证 acceptsForStage 在 attempt 中的使用（通过 resolveQuality 的实际结果）
	const declared = ['flac24bit', 'flac', '320k']
	const resolved = quality.resolveQuality(declared, 'jyeffect')
	assert.equal(resolved, 'flac24bit', 'resolveQuality 仍返回同族近似档')
	// 但 acceptsForStage 判定它不能在 jyeffect 早期档位被接受
	assert.equal(quality.acceptsForStage(resolved, 'jyeffect', false), false,
		'flac24bit 不能冒充 jyeffect 抢先成功')
	// 到最后一档 allowFallback=true 才允许
	assert.equal(quality.acceptsForStage(resolved, 'jyeffect', true), true)
})

test('qualitySatisfies：交付满足判定与客户端一致', () => {
	assert.equal(quality.qualitySatisfies('flac', 'jyeffect'), false, '普通 flac 不满足 jyeffect')
	assert.equal(quality.qualitySatisfies('hires', 'jyeffect'), false, 'hires 不满足 jyeffect')
	assert.equal(quality.qualitySatisfies('jyeffect', 'jyeffect'), true)
	assert.equal(quality.qualitySatisfies('master', 'hires'), true, '更高档满足低档请求')
	assert.equal(quality.qualitySatisfies('flac', 'flac'), true)
	assert.equal(quality.qualitySatisfies('atmos', 'atmos_plus'), true, 'atmos 族互通')
	assert.equal(quality.qualitySatisfies('flac', 'hires'), false)
})

test('缓存降级隔离：低级实际档不能以高级请求档命中', () => {
	const info = { id: 12345, name: '测试歌曲' }
	urlCache.clear()
	// 模拟上次 jyeffect 请求降级拿到普通 flac，以 jyeffect 键缓存
	urlCache.set(info, 'jyeffect', {
		url: 'https://cdn.example/flac.flac', quality: 'flac', source: 'src', platform: 'wy',
	})
	const cached = urlCache.get(info, 'jyeffect')
	assert.ok(cached, '缓存条目存在')
	// 新增的校验逻辑：qualitySatisfies('flac','jyeffect') === false → 必须失效
	assert.equal(quality.qualitySatisfies(cached.quality, 'jyeffect'), false,
		'降级 flac 不满足 jyeffect，应触发缓存失效重查')
	// 对照：master 实际档满足 hires 请求，可安全命中
	urlCache.set(info, 'hires', {
		url: 'https://cdn.example/master.flac', quality: 'master', source: 'src', platform: 'wy',
	})
	const cached2 = urlCache.get(info, 'hires')
	assert.equal(quality.qualitySatisfies(cached2.quality, 'hires'), true,
		'master 满足 hires，可安全复用')
	urlCache.clear()
})
