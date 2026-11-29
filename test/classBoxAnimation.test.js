'use strict'

// 过渡动画与缩小态位置回归测试：
// 1) swapClassContent 必须先把背景框钉在旧宽度、再放开到新宽度（长度缓动），
//    且补间结束后交还 fit-content，否则后续内容变化会被写死的像素宽度卡住；
// 2) 上课缩小态倒计时的位置只切 class，不重绘内容。

const test = require('node:test')
const assert = require('node:assert')
const vm = require('node:vm')

const {createClock, createStorage, createIpcStub, loadRendererScripts, plain, FIXED_NOW} = require('./support/vmEnv')

function baseConfig() {
    const dailyClass = {}
    for (let day = 0; day < 7; day++) {
        dailyClass[day] = {classList: ['语文'], timetable: '常日'}
    }
    return {
        daily_class: dailyClass,
        timetable: {'常日': {'08:00-08:40': 0}},
        divider: {'常日': []},
        subject_name: {语文: '语文'},
    }
}

// 背景框：width 可写，offsetWidth 由测试直接控制，模拟内容变化后的新宽度
function makeBox() {
    const log = []
    const box = {
        log,
        _width: 100,
        style: {
            _w: '',
            set width(v) {
                this._w = v
                log.push('width:' + v)
            },
            get width() {
                return this._w
            },
            _t: '',
            set transition(v) {
                this._t = v
                log.push('transition:' + v)
            },
            // 必须真实保存：恒返回 '' 会让「收尾清空 transition」的断言永远成立，
            // 生产代码漏掉清理也测不出来
            get transition() {
                return this._t
            },
        },
        set offsetWidth(v) {
            this._width = v
        },
        get offsetWidth() {
            return this._width
        },
        offsetHeight: 30,
    }
    return box
}

function load(box, container) {
    const {context} = loadRendererScripts({
        clock: createClock(FIXED_NOW),
        storage: createStorage(),
        config: baseConfig(),
        ipc: createIpcStub(),
        sandbox: {
            setTimeout: (fn) => {
                Promise.resolve().then(fn)
                return 0
            },
            // renderer 用 clearTimeout 顶掉上一次补间的收尾定时器；
            // 沙箱里没有浏览器定时器 API，这里给等价空实现
            clearTimeout: () => {},
            __box: box,
            __container: container,
            $: {
                extend(_deep, target, source) {
                    return Object.assign(target || {}, source || {})
                },
            },
        },
    })
    vm.runInContext('classBox = __box; classContainer = __container', context)
    return context
}

function makeContainer() {
    return {
        style: {
            set minWidth(v) {},
            get minWidth() {
                return ''
            },
            set transition(v) {},
            get transition() {
                return ''
            },
            set opacity(v) {},
            get opacity() {
                return ''
            },
        },
        _html: '',
        set innerHTML(v) {
            this._html = v
        },
        get innerHTML() {
            return this._html
        },
        offsetWidth: 100,
        offsetHeight: 30,
        querySelector() {
            return {textContent: ''}
        },
    }
}

test('宽度过渡：先钉旧宽度再放开到新宽度', () => {
    const box = makeBox()
    const context = load(box, makeContainer())

    // 内容替换后宽度从 100 变 200
    vm.runInContext('swapClassContent(() => { __setWidth(200) })', Object.assign(context, {
        __setWidth: (w) => {
            box.offsetWidth = w
        },
    }))

    // 先清空上一次残留的像素宽度（交还 fit-content）是预期动作，只比对真正的像素宽度
    const widths = box.log.filter((l) => /^width:\d+px$/.test(l))
    assert.deepStrictEqual(plain(widths), ['width:100px', 'width:200px'], '必须先钉旧宽度再放开新宽度')
    assert.strictEqual(
        box.log.some((l) => l.startsWith('transition:width')),
        true,
        '宽度变化必须带过渡，才能读到「缓动伸长/缩短」'
    )
})

test('宽度过渡结束后交还 fit-content，不留下写死的像素宽度', async () => {
    const box = makeBox()
    const context = load(box, makeContainer())
    vm.runInContext('swapClassContent(() => { __setWidth(200) })', Object.assign(context, {
        __setWidth: (w) => {
            box.offsetWidth = w
        },
    }))

    // 收尾前必须先确认过渡真的装上了，否则「收尾清空」断言是空转
    assert.strictEqual(
        box.style.transition.startsWith('width '),
        true,
        '补间期间必须挂着宽度过渡'
    )

    // 等补间收尾的定时器跑完
    await new Promise((resolve) => setImmediate(resolve))

    assert.strictEqual(box.style.width, '', '收尾必须清空像素宽度，交还给 fit-content')
    assert.strictEqual(box.style.transition, '', '收尾必须清空内联过渡')
})

test('宽度没变时不做无谓的补间', () => {
    const box = makeBox()
    const context = load(box, makeContainer())

    vm.runInContext('swapClassContent(() => {})', context)

    // 清理上次残留的像素宽度是允许的（把框交还 fit-content），
    // 但不得出现新的像素宽度补间——宽度没变就不该动
    const widthWrites = box.log.filter((l) => /^width:\d+px$/.test(l))
    assert.deepStrictEqual(plain(widthWrites), [], '宽度未变不应产生像素宽度补间')
    assert.strictEqual(
        box.log.some((l) => l.startsWith('transition:width')),
        false,
        '宽度未变不应写宽度过渡'
    )
})

test('文字与背景分层：透明度只作用在文字层', () => {
    const box = makeBox()
    const container = makeContainer()
    const textOpacity = []
    Object.defineProperty(container.style, 'opacity', {
        set(v) {
            textOpacity.push(v)
        },
        get() {
            return ''
        },
    })
    const context = load(box, container)

    vm.runInContext('flickerClassContainer(true, 10)', Object.assign(context, {
        setTimeout: (fn) => {
            Promise.resolve().then(fn)
            return 0
        },
    }))

    assert.deepStrictEqual(plain(textOpacity), ['0'], '淡出作用于文字层')
    assert.strictEqual(
        box.log.some((l) => l.startsWith('transition:opacity')),
        false,
        '背景框不应参与透明度过渡，否则整框淡出会透出下层'
    )
})

test('缩小态位置：居中/靠左/靠右只切 class，不重绘内容', () => {
    const box = makeBox()
    const container = makeContainer()
    const context = load(box, container)

    const classes = new Set()
    const htmlBefore = container.innerHTML
    vm.runInContext(
        'miniCountdown = {classList: {toggle(name, on) { __toggle(name, on) }}, style: {}}',
        Object.assign(context, {
            __toggle: (name, on) => {
                if (on) classes.add(name)
                else classes.delete(name)
            },
        })
    )

    vm.runInContext('miniCountdownPosition = "left"; applyMiniCountdownPosition()', context)
    assert.deepStrictEqual(plain([...classes]), ['pos-left'], '靠左时加上 pos-left')

    vm.runInContext('miniCountdownPosition = "right"; applyMiniCountdownPosition()', context)
    assert.deepStrictEqual(plain([...classes]), ['pos-right'], '靠右时加上 pos-right 且移除 pos-left')

    vm.runInContext('miniCountdownPosition = "center"; applyMiniCountdownPosition()', context)
    assert.deepStrictEqual(plain([...classes]), [], '居中时移除 pos-left/pos-right')

    assert.strictEqual(container.innerHTML, htmlBefore, '位置切换不得重绘内容')
})


// 回归：播过渡提示那一次也必须做「缩小→展开」的交叉淡入。
// 以前为了「提示直接出现」把 crossfade 一并关掉，展开淡入就消失了。
test('缩小态切入完整态仍有交叉淡入（提示序列不得关掉它）', () => {
    const timers = []
    const {context} = loadRendererScripts({
        clock: createClock(FIXED_NOW),
        storage: createStorage(),
        config: baseConfig(),
        ipc: createIpcStub(),
        sandbox: {
            setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length },
            clearTimeout: () => {},
            $: {extend: (_deep, target, source) => Object.assign(target || {}, source || {})},
        },
    })
    const mini = makeFadeEl()
    const full = makeFadeEl()
    Object.assign(context, {__mini: mini, __full: full})
    vm.runInContext('miniCountdown = __mini', context)

    vm.runInContext('applyCountdownDisplay("full", __full)', context)
    vm.runInContext('applyCountdownDisplay("mini", __full)', context)
    vm.runInContext('applyCountdownDisplay("full", __full)', context)

    assert.match(full.style.transition, /^opacity/, '完整态入场过渡必须由 opacity 驱动')
    assert.strictEqual(full.style.opacity, '1', '展开后完整态不透明')
    assert.strictEqual(mini.style.opacity, '0', '缩小态淡出到透明')
})
test('未知位置值回落到居中', () => {
    const box = makeBox()
    const context = load(box, makeContainer())
    const classes = new Set()
    vm.runInContext(
        'miniCountdown = {classList: {toggle(name, on) { __toggle(name, on) }}, style: {}}',
        Object.assign(context, {
            __toggle: (name, on) => {
                if (on) classes.add(name)
                else classes.delete(name)
            },
        })
    )

    vm.runInContext('miniCountdownPosition = "left"; applyMiniCountdownPosition()', context)
    vm.runInContext('miniCountdownPosition = "bogus"; applyMiniCountdownPosition()', context)

    assert.deepStrictEqual(plain([...classes]), [], '非法值必须回落到居中而不是留在左侧')
})


// 交叉淡入淡出的元素桩：style 是普通对象，offsetWidth 用于强制重排（读取即足够）
function makeFadeEl() {
    return {style: {display: '', opacity: '', transition: ''}, offsetWidth: 100}
}

test('缩小态与完整态互切交叉淡入淡出，首次显示与隐藏保持硬切', () => {
    // setTimeout/clearTimeout 收进本地队列：退场定时器必须先「待发」才能断言淡出中间态
    const timers = []
    const {context} = loadRendererScripts({
        clock: createClock(FIXED_NOW),
        storage: createStorage(),
        config: baseConfig(),
        ipc: createIpcStub(),
        sandbox: {
            setTimeout: (fn, ms) => {
                timers.push({fn, ms})
                return timers.length
            },
            clearTimeout: () => {},
            $: {extend: (_deep, target, source) => Object.assign(target || {}, source || {})},
        },
    })

    const mini = makeFadeEl()
    const full = makeFadeEl()
    vm.runInContext('__mini = __C.mini; __full = __C.full', Object.assign(context, {__C: {mini, full}}))
    vm.runInContext('miniCountdown = __mini', context)

    // 首次显示：硬切，不得引入任何过渡
    vm.runInContext('applyCountdownDisplay("full", __full)', context)
    assert.strictEqual(full.style.display, 'block', '首次显示完整态')
    assert.strictEqual(mini.style.display, 'none', '缩小态收起')
    assert.strictEqual(full.style.transition, '', '首次显示硬切，不装过渡')
    assert.strictEqual(timers.length, 0, '硬切不排退场定时器')

    // 完整态 → 缩小态：交叉淡入淡出
    vm.runInContext('applyCountdownDisplay("mini", __full)', context)
    assert.strictEqual(mini.style.display, 'block', '缩小态入场可见')
    assert.strictEqual(mini.style.opacity, '1', '缩小态淡入到不透明')
    assert.match(mini.style.transition, /^opacity/, '缩小态带上淡入过渡')
    assert.strictEqual(full.style.display, 'block', '完整态退场期间必须仍可见才能看到淡出')
    assert.strictEqual(full.style.opacity, '0', '完整态淡出到透明')
    assert.strictEqual(timers.length, 1, '退场结束要收回 display，必须排一个定时器')
    assert.strictEqual(timers[0].ms, 450, '退场时长与淡入同量级')

    // 定时器到点才真正收起退场元素
    timers[0].fn()
    assert.strictEqual(full.style.display, 'none', '淡出结束后收回 display')
    assert.strictEqual(full.style.opacity, '', '收尾清掉内联透明度，交还样式表')

    // 缩小态 → 隐藏：不是两种可见形态互切，保持硬切
    vm.runInContext('applyCountdownDisplay("hidden", __full)', context)
    assert.strictEqual(mini.style.display, 'none', '隐藏硬切')
    assert.strictEqual(full.style.display, 'none', '隐藏硬切')
})
test('预览提示：先写文本再量宽度，补间目标是「有字」的宽度', () => {
    const box = makeBox()
    const container = makeContainer()
    // 空提示框宽度为 0 效果；一旦写入文本，框就被撑到 200。
    // 若 textContent 写在 swapClassContent 之外，量到的仍是 100，补间会朝零宽或干脆不补
    container.querySelector = () => ({
        set textContent(v) {
            box.offsetWidth = v ? 200 : 0
        },
        get textContent() {
            return ''
        },
    })
    const context = load(box, container)

    vm.runInContext('renderPreviewPromptLine("明天要上课")', context)

    const widths = box.log.filter((l) => /^width:\d+px$/.test(l))
    assert.deepStrictEqual(
        plain(widths),
        ['width:100px', 'width:200px'],
        '必须按写入文本后的宽度补间，否则文字填进来时会硬跳一次'
    )
})
