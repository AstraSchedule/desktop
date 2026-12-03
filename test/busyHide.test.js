'use strict'

// 「忙时隐藏」回归：上课中、以及上课前 2 分钟内判定为忙；彩蛋页面只把内容
// display:none，绝不隐藏/关闭窗口——窗口一旦 hide/show，置底层级就回不去了。
// 运行：node --test

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const {createClock, createStorage, createIpcStub, loadRendererScripts} = require('./support/vmEnv')

const ROOT = path.join(__dirname, '..')

// 2026-09-15 是星期二；作息：第 2 节 10:00-10:40，第 3 节 10:50-11:30
function baseConfig() {
    const dailyClass = {}
    for (let day = 0; day < 7; day++) {
        dailyClass[day] = {classList: ['语文', '数学', '英语'], timetable: '常日'}
    }
    return {
        daily_class: dailyClass,
        timetable: {'常日': {'10:00-10:40': 1, '10:50-11:30': 2}},
        divider: {'常日': []},
        subject_name: {'语文': '语文', '数学': '数学', '英语': '英语'},
        week_display: false
    }
}

// 在给定时刻求 isBusyNow(getScheduleStatus())：两个函数都来自仓库的 js/index.js
function busyAt(hour, minute, second = 0, config = baseConfig()) {
    const clock = createClock(new Date(2026, 8, 15, hour, minute, second, 0))
    const {context} = loadRendererScripts({
        clock,
        storage: createStorage(),
        config,
        ipc: createIpcStub(),
    })
    return vm.runInContext('isBusyNow(getScheduleStatus())', context)
}

// 前一日（周一）末节上到 23:59，归一化下课时刻是 24:00；周二只有文本时段、没有课。
// 这是唯一会让下课窗口落进「今天」之外的配置。
// 注意不能把次日 timetable 指向不存在的键：getScheduleData 会在加载时直接崩溃，
// 那不是这条判定该覆盖的输入。
function crossMidnightConfig() {
    const config = baseConfig()
    config.timetable = {
        '常日': {'10:00-10:40': 1, '10:50-11:30': 2},
        '夜': {'23:20-23:59': 1},
        '无课': {'00:00-23:59': '放学'},
    }
    config.daily_class[1] = {classList: ['语文'], timetable: '夜'}
    config.daily_class[2] = {classList: ['语文'], timetable: '无课'}
    return config
}

test('上课中判定为忙', () => {
    assert.strictEqual(busyAt(10, 20), true)
})

test('距上课超过 2 分钟不算忙', () => {
    assert.strictEqual(busyAt(10, 45), false, '距 10:50 上课还有 5 分钟')
    assert.strictEqual(busyAt(10, 47, 59), false, '还有 2 分 1 秒，不该提前隐藏')
})

test('上课前 2 分钟内判定为忙（含边界）', () => {
    assert.strictEqual(busyAt(10, 48), true, '正好 2 分钟，按「上课前两分钟」应隐藏')
    assert.strictEqual(busyAt(10, 49, 30), true)
})

test('下课后 2 分钟内判定为忙（含边界）', () => {
    // 第 2 节 10:00-10:40，按 +1 分钟惯例 10:41 才是真实下课时刻
    assert.strictEqual(busyAt(10, 40, 30), true, '还在上课')
    assert.strictEqual(busyAt(10, 41), true, '刚下课，secondsAgo=0')
    assert.strictEqual(busyAt(10, 42, 59), true, '下课 1 分 59 秒仍算忙')
    assert.strictEqual(busyAt(10, 43), true, '正好 2 分钟，含边界')
    assert.strictEqual(busyAt(10, 43, 1), false, '超过 2 分钟即恢复显示')
    assert.strictEqual(busyAt(10, 45), false, '离下一节还有 5 分钟，不算忙')
})

test('当天课程结束、以及原生日程无课时都不算忙', () => {
    assert.strictEqual(busyAt(12, 0), false, 'nextChange 为空时不得因兜底误判')
})

test('前一日末节跨到零点时，下课后两分钟窗口延续到次日凌晨', () => {
    const config = crossMidnightConfig()
    assert.strictEqual(busyAt(0, 0, 0, config), true, '24:00 下课，窗口刚开始')
    assert.strictEqual(busyAt(0, 1, 59, config), true, '凌晨仍在两分钟内')
    assert.strictEqual(busyAt(0, 2, 0, config), true, '正好两分钟，含边界')
    assert.strictEqual(busyAt(0, 2, 1, config), false, '超过两分钟即恢复显示')
    assert.strictEqual(busyAt(10, 0, 0, config), false, '正常时段不因跨午夜回看误判')
})

test('前一日有课但正常时段下课的，不会被当成跨午夜窗口', () => {
    // 周一、周二都用 '常日'：周一 11:31 下课，换算到今天是几千秒前
    assert.strictEqual(busyAt(0, 1, 0, baseConfig()), false, '昨天 11:31 下课，凌晨早已超窗')
})

test('彩蛋页面收到忙状态后用 display:none 隐藏内容，恢复时还原', () => {
    const source = fs.readFileSync(path.join(ROOT, 'js', 'unfreeze.js'), 'utf8')
    const handlers = new Map()
    const listeners = new Map()
    const body = {style: {display: ''}}
    const container = {style: {}, addEventListener(n, f) { listeners.set(n, f) }}
    const audio = {volume: 0, currentTime: 0, loop: false, pause() {}, play() {}}
    let domReady = null
    const ctx = vm.createContext({
        console: {log() {}, warn() {}, error() {}},
        window: {astraIPC: {send() {}, on: (c, fn) => handlers.set(c, fn)}},
        document: {
            body,
            getElementById: (id) => (id === 'startLayer' ? {style: {clipPath: ''}} : null),
            querySelector: (sel) => (sel === '.container' ? container : null),
            addEventListener() {}
        },
        Audio: function () { return audio },
        requestAnimationFrame: () => 0,
        cancelAnimationFrame() {},
        Date: class extends Date { constructor(...a) { if (a.length === 0) super('2026-12-30T12:00:00'); else super(...a) } },
        addEventListener(event, fn) { if (event === 'DOMContentLoaded') domReady = fn },
    })
    ctx.globalThis = ctx
    new vm.Script(source, {filename: 'js/unfreeze.js'}).runInContext(ctx) // NOSONAR: 仓库内源码
    if (domReady) domReady()

    const onStatus = handlers.get('class-status-changed')
    const onBusyHide = handlers.get('unfreeze-busy-hide')
    assert.ok(onStatus && onBusyHide, '两个 channel 都应注册')

    // 开关关闭时，忙也不隐藏
    onStatus(null, {type: 'current', fullName: '语文', busy: true})
    assert.strictEqual(body.style.display, '', '开关未开启不得隐藏')

    onBusyHide(null, true)
    assert.strictEqual(body.style.display, 'none', '忙时应 display:none')

    onStatus(null, {type: 'current', fullName: '语文', busy: false})
    assert.strictEqual(body.style.display, '', '课后必须还原显示')

    // 隐藏途中关闭开关，应立即恢复
    onStatus(null, {type: 'current', fullName: '语文', busy: true})
    assert.strictEqual(body.style.display, 'none')
    onBusyHide(null, false)
    assert.strictEqual(body.style.display, '', '关闭开关必须立刻还原')
})

test('渲染进程把 busy 随课程状态一起下发', () => {
    const ipc = createIpcStub()
    const {context} = loadRendererScripts({
        clock: createClock(new Date(2026, 8, 15, 10, 20, 0, 0)),
        storage: createStorage(),
        config: baseConfig(),
        ipc,
        sandbox: {$: {extend: (d, t, s) => Object.assign(t, JSON.parse(JSON.stringify(s)))}}
    })
    for (const fn of ['setCountdownerContent', 'setScheduleClass', 'setCountdownerPosition', 'setSidebar', 'setBackgroundDisplay']) {
        vm.runInContext(fn + ' = function () {}', context)
    }
    vm.runInContext('tick()', context)
    ipc.sent.length = 0
    vm.runInContext('tick(true)', context)
    const message = ipc.sent.find((m) => m.channel === 'class-status-changed')
    assert.ok(message, 'tick 必须下发课程状态')
    assert.strictEqual(message.args[0].busy, true, '10:20 上课中，busy 应为 true')
})

function setupBusyTick(clock) {
    const ipc = createIpcStub()
    const {context} = loadRendererScripts({
        clock,
        storage: createStorage(),
        config: baseConfig(),
        ipc,
        sandbox: {$: {extend: (d, t, s) => Object.assign(t, JSON.parse(JSON.stringify(s)))}}
    })
    for (const fn of ['setCountdownerContent', 'setScheduleClass', 'setCountdownerPosition', 'setSidebar', 'setBackgroundDisplay']) {
        vm.runInContext(fn + ' = function () {}', context)
    }
    return {context, ipc}
}

test('跨过上课前 2 分钟边界时必须补发状态（日程状态本身没变）', () => {
    const clock = createClock(new Date(2026, 8, 15, 10, 47, 59, 0))
    const {context, ipc} = setupBusyTick(clock)

    vm.runInContext('tick()', context)
    let last = ipc.sent.filter((m) => m.channel === 'class-status-changed').pop()
    assert.strictEqual(last.args[0].busy, false, '10:47:59 还不算忙')

    // 时间推进 1 秒跨入 2 分钟窗口；日程仍是同一个课间，type/index 均未变化
    clock.set(new Date(2026, 8, 15, 10, 48, 0, 0))
    ipc.sent.length = 0
    vm.runInContext('tick()', context)

    const forwarded = ipc.sent.filter((m) => m.channel === 'class-status-changed')
    assert.strictEqual(forwarded.length, 1, '边界跨过必须下发一次，否则彩蛋永远不知道要隐藏')
    assert.strictEqual(forwarded[0].args[0].busy, true, '10:48:00 应进入忙时')
    // 该课间在作息表里没有条目，日程高亮为 null：说明这一帧没有任何日程状态变化，
    // 下发完全由 busy 翻转驱动。若把发送留在 stateChanged 分支里，这条断言必然失败。
    assert.strictEqual(forwarded[0].args[0].type, null, '日程状态确实没变，验证是 busy 驱动下发')
})

test('跨过下课后 2 分钟边界时必须补发状态（日程状态本身没变）', () => {
    const clock = createClock(new Date(2026, 8, 15, 10, 42, 59, 0))
    const {context, ipc} = setupBusyTick(clock)

    vm.runInContext('tick()', context)
    let last = ipc.sent.filter((m) => m.channel === 'class-status-changed').pop()
    assert.strictEqual(last.args[0].busy, true, '10:42:59 仍在下课后窗口内')

    clock.set(new Date(2026, 8, 15, 10, 43, 1, 0))
    ipc.sent.length = 0
    vm.runInContext('tick()', context)

    const forwarded = ipc.sent.filter((m) => m.channel === 'class-status-changed')
    assert.strictEqual(forwarded.length, 1, '窗口结束必须补发一次，否则彩蛋一直藏着')
    assert.strictEqual(forwarded[0].args[0].busy, false, '10:43:01 应退出忙时')
    assert.strictEqual(forwarded[0].args[0].type, null, '日程状态确实没变，验证是 busy 驱动下发')
})

test('同一忙状态下每秒 tick 不重复下发', () => {
    const clock = createClock(new Date(2026, 8, 15, 10, 48, 0, 0))
    const {context, ipc} = setupBusyTick(clock)
    vm.runInContext('tick()', context)
    ipc.sent.length = 0
    clock.set(new Date(2026, 8, 15, 10, 48, 30, 0))
    vm.runInContext('tick()', context)
    assert.strictEqual(ipc.sent.filter((m) => m.channel === 'class-status-changed').length, 0, '载荷未变不应重复下发')
})

test('主进程登记了开关、菜单项与窗口级下发', () => {
    const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
    assert.match(main, /label: '忙时隐藏'/, '调试选项子菜单必须有「忙时隐藏」')
    assert.match(main, /isUnfreezeBusyHideEnabled/, '开关必须持久化到 store')
    assert.match(main, /setBusyHideEnabled\(store\.get\('isUnfreezeBusyHideEnabled'/, '启动时要恢复上次开关状态')

    const win = fs.readFileSync(path.join(ROOT, 'main', 'unfreeze', 'window.js'), 'utf8')
    assert.match(win, /unfreeze-busy-hide/, '解冻窗口要下发开关值')
    // 只认「忙时隐藏」相关代码里不得出现窗口 hide/show —— 否则窗口层级会变
    assert.doesNotMatch(win, /busyHide[\s\S]{0,400}?\.(hide|show)\(\)/, '忙时隐藏不得调用窗口 hide/show')
    // 内容藏起来后窗口还在原地，必须放行鼠标，否则右下角是看不见却吞点击的 300x300
    assert.match(win, /setIgnoreMouseEvents/, '忙时隐藏必须放行鼠标穿透')

    const preload = fs.readFileSync(path.join(ROOT, 'main', 'preload-unfreeze.js'), 'utf8')
    assert.match(preload, /'unfreeze-busy-hide'/, 'channel 必须登记进 preload 白名单，否则被静默丢弃')
})
