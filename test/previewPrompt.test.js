'use strict'

// 过渡提示动画回归测试：`playPreviewPrompt` 是异步序列（淡出 → 逐条提示 → 淡入课表），
// 且用 token 丢弃过期回调。这里用假的 classContainer 与零延迟定时器直接驱动它，
// 断言「提示逐条出现」与「被打断后不再回写」。运行：npm test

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

// 记录容器上发生的一切：innerHTML、opacity、以及每次 querySelector 拿到的提示节点
function makeContainer() {
    const log = []
    const el = {textContent: ''}
    const container = {
        log,
        el,
        style: {
            set transition(v) { log.push('transition:' + v) },
            get transition() { return '' },
            set opacity(v) { log.push('opacity:' + v) },
            get opacity() { return '' },
            set minWidth(v) { log.push('minWidth:' + v) },
            get minWidth() { return '' },
        },
        offsetWidth: 100,
        set innerHTML(v) { this._html = v; log.push('html:' + v) },
        get innerHTML() { return this._html || '' },
        querySelector() { return el },
    }
    return {container, el, log}
}

function load(container) {
    const clock = createClock(FIXED_NOW)
    const ipc = createIpcStub()
    const {context} = loadRendererScripts({
        clock,
        storage: createStorage(),
        config: baseConfig(),
        ipc,
        sandbox: {
            // 动画在测试里不需要真实等待：把定时器压成微任务即可
            setTimeout: (fn) => { Promise.resolve().then(fn); return 0 },
            // renderer.js 的 classContainer 由 initDom 从 DOM 取，这里直接接上假容器
            __container: container,
            // tick 末尾用 $.extend 做状态快照，这里给最小的深拷贝实现即可
            $: {
                extend(_deep, target, source) {
                    return Object.assign(target || {}, source || {})
                }
            },
        },
    })
    vm.runInContext('classContainer = __container', context)
    return context
}

test('过渡提示逐条播放，播完才落到目标内容', async () => {
    const {container, el, log} = makeContainer()
    const context = load(container)
    const rendered = []
    await context.playPreviewPrompt('k1', ['明日课程如下：', '请提前准备'], () => rendered.push('target'))

    // 提示行必须走 previewPrompt 样式（居中、不换行），否则会按普通课程格排版
    assert.strictEqual(/html:.*previewPrompt/.test(log.join('\n')), true, '提示行走 previewPrompt 样式')
    assert.strictEqual(el.textContent, '请提前准备', '最后一条提示由后写入的那行决定')
    assert.deepStrictEqual(rendered, ['target'], '目标内容在序列结束后只渲染一次')
    // 首尾都是「容器不透明」，中间至少发生过一次淡出
    assert.strictEqual(log.includes('opacity:0'), true, '必须有淡出')
    assert.strictEqual(log[log.length - 1], 'opacity:1', '结束时容器恢复不透明')
})


// 缩小态/隐藏态进入明日预览：没有可见课表可淡出，也不该先「缩短再伸长」。
// 第一条提示必须立刻可见（不先执行一次整屏淡出），且不补间背景框宽度。
test('缩小态进入预览时第一条提示立刻可见，不先淡出整屏', async () => {
    const {container, el, log} = makeContainer()
    const context = load(container)
    const rendered = []

    await context.playPreviewPrompt('instant', ['明日课程如下：'], () => rendered.push('target'), false, true)

    assert.strictEqual(el.textContent, '明日课程如下：', '第一条提示应直接写入')
    // 立刻可见：写第一条提示之前不得装 opacity 过渡（那意味着先等一次整屏淡出）。
    // 正确顺序是「transition:none + opacity:0」→ 同一任务内写入提示，中间不产生可见空窗。
    const firstHtml = log.findIndex((l) => l.startsWith('html:'))
    const beforeHtml = log.slice(0, firstHtml)
    assert.strictEqual(beforeHtml.some((l) => l.startsWith('transition:opacity')), false, '写提示前不得先启动淡出过渡')
    assert.strictEqual(beforeHtml.includes('transition:none'), true, '写提示前应立即关闭过渡')
    assert.deepStrictEqual(rendered, ['target'], '序列结束仍需落到目标内容')
})

// 提示停留时长按篇幅伸缩：T ≈ 0.6 + 0.22 × N 秒（N 为有效汉字/词数）。
// 固定时长对短句太拖、对长句读不完。
test('提示停留时长按字数公式计算', () => {
    const {container} = makeContainer()
    const context = load(container)
    const hold = (s) => vm.runInContext('previewPromptHoldMs', context)(s)

    // 「明日课程如下：」= 6 个汉字 → 0.6 + 0.22*6 = 1.92s
    assert.strictEqual(hold('明日课程如下：'), 1920, '6 字应为 1920ms')
    // 「🎉周末愉快」= 4 个汉字（emoji/标点不计） → 0.6 + 0.88 = 1.48s
    assert.strictEqual(hold('🎉周末愉快'), 1480, 'emoji 与标点不计入 N')
    // 英文按词计：3 词 → 0.6 + 0.66 = 1.26s
    assert.strictEqual(hold('Tomorrow has three'), 1260, '英文按词计')
    assert.strictEqual(hold('') , 600, '空串保底 0.6s')
    assert.strictEqual(hold('下周三有语文数学英语三节课请提前准备') > hold('跨天有课：'), true, '越长停留越久')
})

// 是否走「直接到提示」取决于切换前的形态：
// 缩小态 → 展开自带淡入，可以省掉整屏淡出/宽度补间/文字淡入；
// 本来就已是展开态时没有展开淡入可用，必须保留原有效果，否则提示硬蹦出来。
test('只有缩小态进入预览才省掉淡出，展开态仍保留', () => {
    function press(prevMode) {
        const {container} = makeContainer()
        const context = load(container)
        vm.runInContext(
            'setCountdownerContent = () => {}; setScheduleClass = () => {}; setSidebar = () => {};' +
            'setBackgroundDisplay = () => {}; requestAnimationFrame = () => 0; ipcRenderer.send = () => {};' +
            '__instant = null;' +
            'playPreviewPrompt = (k, lines, render, keepLast, instant) => { __instant = instant; render(); return Promise.resolve() };' +
            'refreshPreviewState = () => {' +
            '    previewDay = {day: 3, date: new Date(2026, 8, 16), offset: 1};' +
            '    endBannerActive = false;' +
            '    return {scheduleArray: ["语文"], divider: [], currentHighlight: {index: 1, type: "current"}, isEndToday: true, endBannerText: ""};' +
            '};' +
            'countdownDisplayMode = ' + JSON.stringify(prevMode),
            context
        )
        context.tick()
        return vm.runInContext('__instant', context)
    }

    assert.strictEqual(press('mini'), true, '缩小态进入预览：省略淡出与补间')
    assert.strictEqual(press('full'), false, '已是展开态：必须保留淡出、宽度补间与文字淡入')
    assert.strictEqual(press('hidden'), false, '两者都不显示时同样没有展开淡入可用')
})
test('同一预览状态不重复播放，直接落终态', async () => {
    const {container, log} = makeContainer()
    const context = load(container)
    const rendered = []
    await context.playPreviewPrompt('same', ['A'], () => rendered.push('first'))
    const logLength = log.length

    await context.playPreviewPrompt('same', ['A'], () => rendered.push('second'))

    assert.deepStrictEqual(rendered, ['first', 'second'])
    assert.strictEqual(log.length, logLength, '重复状态不应再驱动动画')
})

// issue #72 补充说明：自然周没课时不替换课表，当日课程仍显示为「已结束」（灰字）。
// 该分支不播提示、不做预览，全部课程项都必须是灰字，不能残留白字。
test('自然周没课：当日课表全部按已结束灰字渲染', () => {
    const {container} = makeContainer()
    const context = load(container)
    vm.runInContext(
        'scheduleData = {scheduleArray: ["语文", "数学"], divider: [], currentHighlight: {index: 1, isEnd: true, type: "upcoming"}}',
        context
    )

    const html = context.buildScheduleHtml()

    const grey = (html.match(/rgba\(166,166,166\)/g) || []).length
    assert.strictEqual(grey, 2, '两节课都应为灰字')
    assert.strictEqual(/class="class">/.test(html), false, '不得残留默认白字课程项')
})

// issue #72 第 3 条评论「自然周没课：保持 🎉周末愉快」：
// 该分支没有可切换的目标日，最后一条提示必须常驻，不能被课表覆盖。
test('自然周没课：最后一条提示常驻，不落回课表', async () => {
    const {container, el} = makeContainer()
    const context = load(container)
    const rendered = []

    await context.playPreviewPrompt('weekend', ['🎉周末愉快'], () => rendered.push('target'), true)

    assert.deepStrictEqual(rendered, ['target'], '常驻分支仍要走正常重绘路径')
    assert.strictEqual(el.textContent, '🎉周末愉快', '容器最终留在提示文案上')

    // 之后的 tick 重绘必须继续让位给常驻提示
    vm.runInContext('scheduleData = {scheduleArray: ["语文"], divider: [], currentHighlight: {index: 0}}', context)
    context.setScheduleClass()
    assert.strictEqual(el.textContent, '🎉周末愉快', '重绘不得覆盖常驻提示')
})


// 回归：上一形态处于「上课隐藏」时，背景框还停在 visibility:hidden。
// 提示文字画在隐藏的框里 → 用户只看到容器淡出淡入、看不到「明日课程如下：」。
// tick 必须在启动提示序列前先把背景收敛为可见。
test('上课隐藏态进入明日预览前，先把背景框恢复可见再播提示', () => {
    const {container} = makeContainer()
    const context = load(container)
    const seen = []
    vm.runInContext(
        'setCountdownerContent = () => {}; setScheduleClass = () => {}; setSidebar = () => {};' +
        'requestAnimationFrame = () => 0; ipcRenderer.send = () => {};' +
        // 记录 playPreviewPrompt 被调用那一刻背景是否已可见
        'setBackgroundDisplay = () => { __bgVisible = true };' +
        'playPreviewPrompt = (key, lines, render) => { __seenAtPrompt = __bgVisible; render(); return Promise.resolve() };' +
        'refreshPreviewState = () => {' +
        '    previewDay = {day: 3, date: new Date(2026, 8, 16), offset: 1};' +
        '    endBannerActive = false;' +
        '    return {scheduleArray: ["语文"], divider: [], currentHighlight: {index: 1, type: "current"}, isEndToday: true, endBannerText: ""};' +
        '};' +
        '__bgVisible = false; __seenAtPrompt = null',
        context
    )
    context.__seen = seen
    context.tick()

    assert.strictEqual(vm.runInContext('__seenAtPrompt', context), true, '启动提示序列前背景必须已恢复可见')
})
test('离开周末分支后常驻提示被 tick 清除', () => {
    const {container, el} = makeContainer()
    const context = load(container)
    // 把绘制副作用换成空实现，只观察 tick 对常驻文案的清理决策
    vm.runInContext(
        'previewPromptHeldText = "🎉周末愉快";' +
        'setCountdownerContent = () => {};' +
        'setScheduleClass = () => {};' +
        'setSidebar = () => {};' +
        'setBackgroundDisplay = () => {};' +
        'requestAnimationFrame = () => 0;' +
        'ipcRenderer.send = () => {};' +
        // 有目标日的预览态：明天有课（必须同时写全局 previewDay，否则 tick 仍判成周末分支）
        'refreshPreviewState = () => {' +
        '    previewDay = {day: 3, date: new Date(2026, 8, 16), offset: 1};' +
        '    endBannerActive = false;' +
        '    return {scheduleArray: ["语文"], divider: [], currentHighlight: {index: 0}, isEndToday: true, endBannerText: ""};' +
        '};' +
        'getScheduleData = () => ({scheduleArray: ["语文"], divider: [], currentHighlight: {index: 0}, nextScheduleName: null})',
        context
    )

    context.tick()

    assert.strictEqual(vm.runInContext('previewPromptHeldText', context), null, '离开周末分支必须清掉常驻文案')
    assert.notStrictEqual(vm.runInContext('previewPromptKey', context), 'weekend', '不应沿用周末分支的播放状态')
})

// 预览状态 key 必须包含目标日期：只用星期几会让两周后的同一个预览日被判成同一状态，
// 过渡提示从此不再播放（用户每周都会遇到一次）
test('预览状态 key 区分不同周的同一天', () => {
    const {container} = makeContainer()
    const context = load(container)
    const keys = []
    for (const dayOfMonth of [16, 23]) {
        vm.runInContext(
            'setCountdownerContent = () => {}; setScheduleClass = () => {}; setSidebar = () => {};' +
            'setBackgroundDisplay = () => {}; requestAnimationFrame = () => 0; ipcRenderer.send = () => {};' +
            'refreshPreviewState = () => {' +
            '    previewDay = {day: 3, date: new Date(2026, 8, ' + dayOfMonth + '), offset: 1};' +
            '    endBannerActive = false;' +
            '    return {scheduleArray: ["语文"], divider: [], currentHighlight: {index: 0}, isEndToday: true, endBannerText: ""};' +
            '};',
            context
        )
        context.tick()
        keys.push(vm.runInContext('scheduleData.previewKey', context))
    }

    assert.notStrictEqual(plain(keys)[0], plain(keys)[1], '不同日期的同一星期必须产生不同的预览 key')
})

// CodeRabbit 复审指出的场景：常驻提示播放期间发生 tick(true)（配置更新/临时调课），
// 旧序列结束时不得把播放时的旧文案写回 previewPromptHeldText，
// 否则后续 tick 因 stateChanged 为假不再重绘，界面会一直停在过期文案上。
test('播放中 tick(true) 取消旧序列，不写回过期常驻文案', async () => {
    const {container} = makeContainer()
    const context = load(container)
    vm.runInContext(
        'setCountdownerContent = () => {}; setScheduleClass = () => {}; setSidebar = () => {};' +
        'setBackgroundDisplay = () => {}; requestAnimationFrame = () => 0; ipcRenderer.send = () => {};' +
        'refreshPreviewState = () => {' +
        '    previewDay = null; endBannerActive = false;' +
        '    return {scheduleArray: ["语文"], divider: [], currentHighlight: {index: 0}, isEndToday: true, endBannerText: ""};' +
        '};',
        context
    )

    const sequence = context.playPreviewPrompt('weekend', ['🎉周末愉快'], () => {}, true)
    // 序列还没播完，外部状态变化（取消失效）
    context.tick(true)
    await sequence

    assert.strictEqual(vm.runInContext('previewPromptHeldText', context), null, '过期文案不得写回')
    assert.strictEqual(vm.runInContext('previewPromptRunning', context), false, '播放态必须复位')
})

// CodeRabbit 复审第二个问题：取消发生在淡出途中时，容器会停在 opacity:0，
// 之后的常规重绘全部画在透明容器里——必须恢复到不透明并撤掉内联 transition。
test('取消在淡出途中会恢复容器透明度', async () => {
    const {container} = makeContainer()
    const context = load(container)
    const opacities = []
    Object.defineProperty(container.style, 'opacity', {
        get() { return this._opacity ?? '' },
        set(v) { this._opacity = v; opacities.push(v) },
        configurable: true,
    })

    // 让淡出永远不 resolve，模拟「淡出进行中」再取消
    vm.runInContext('setTimeout = () => 0', context)
    context.playPreviewPrompt('weekend', ['🎉周末愉快'], () => {}, true)
    context.cancelPreviewPromptSequence()

    assert.strictEqual(container.style.opacity, '1', '取消后必须恢复不透明')
    assert.strictEqual(container.style.transition, '', '内联 transition 必须撤掉')
})

// CodeRabbit 复审第一个问题：newConfig 不走 tick，播放期间下发配置同样要让旧序列作废。
test('配置下发（applyNewConfig）取消在飞的提示序列', async () => {
    const {container} = makeContainer()
    const context = load(container)
    vm.runInContext('root = {style: {setProperty() {}}}; setScheduleClass = () => {}; setSidebar = () => {}; setBanner = () => {}; setBackgroundDisplay = () => {}; ipcRenderer.send = () => {}; requestAnimationFrame = () => 0; tick = () => {}', context)

    const sequence = context.playPreviewPrompt('weekend', ['🎉周末愉快'], () => {}, true)
    context.applyNewConfig(baseConfig())
    await sequence

    assert.strictEqual(vm.runInContext('previewPromptHeldText', context), null, '旧序列不得写回常驻文案')
    assert.strictEqual(vm.runInContext('previewPromptRunning', context), false)
})

// CodeRabbit 复审第三个问题：常驻提示播放期间跨到次日，走的是普通 tick（非 reset）。
// 若只在 reset 时取消，旧序列结束时仍会把过期文案写回，而后续 tick 不再重绘。
test('播放中跨日（普通 tick 且状态变化）也取消旧序列', async () => {
    const {container} = makeContainer()
    const context = load(container)
    vm.runInContext(
        'setCountdownerContent = () => {}; setScheduleClass = () => {}; setSidebar = () => {};' +
        'setBackgroundDisplay = () => {}; requestAnimationFrame = () => 0; ipcRenderer.send = () => {};' +
        'refreshPreviewState = () => {' +
        '    previewDay = null; endBannerActive = false;' +
        // 次日早晨：已不是放学态，因此不会启动新的提示序列
        '    return {scheduleArray: [__day], divider: [], currentHighlight: {index: 0}, isEndToday: false, endBannerText: ""};' +
        '};',
        context
    )

    const sequence = context.playPreviewPrompt('weekend', ['🎉周末愉快'], () => {}, true)
    // 跨日：课表内容变了，普通 tick（reset=false）也会 stateChanged
    vm.runInContext('__day = "数学"', context)
    context.tick()
    await sequence

    assert.strictEqual(vm.runInContext('previewPromptHeldText', context), null, '跨日后不得写回过期文案')
    assert.strictEqual(vm.runInContext('previewPromptRunning', context), false)
})

// CodeRabbit 复审第四个问题：去重分支（同一状态键）原先返回 undefined，
// 调用方对它 .catch() 会抛 TypeError，连带打断 tick 尾部的状态快照与上报。
test('同一状态键重复调用返回可 catch 的 Promise', async () => {
    const {container} = makeContainer()
    const context = load(container)
    const rendered = []

    const first = context.playPreviewPrompt('same', ['A'], () => rendered.push('first'))
    await first
    const second = context.playPreviewPrompt('same', ['A'], () => rendered.push('second'))

    assert.strictEqual(typeof second?.then, 'function', '去重分支必须返回 thenable')
    await second
    assert.deepStrictEqual(rendered, ['first', 'second'])
})

// CodeRabbit 指出的完整场景：最后一节课后有两个文本时段，切换时段只改 fullName，
// previewKey 仍是 none|（无预览目标、无结束横幅）。此时 tick 必须正常走完，
// 不得因 playPreviewPrompt 返回 undefined 而抛错中断状态上报。
test('文本时段切换时 tick 不因去重分支抛错', () => {
    const {container} = makeContainer()
    const context = load(container)
    let label = '晚自习'
    const sent = []
    vm.runInContext(
        'setCountdownerContent = () => {}; setScheduleClass = () => {}; setSidebar = () => {};' +
        'setBackgroundDisplay = () => {}; requestAnimationFrame = () => 0;' +
        'ipcRenderer.send = (ch) => __sent.push(ch);' +
        'refreshPreviewState = () => {' +
        '    previewDay = null; endBannerActive = false;' +
        '    return {scheduleArray: ["语文"], divider: [], ' +
        '        currentHighlight: {index: 0, type: "upcoming", fullName: __label}, isEndToday: true, endBannerText: ""};' +
        '};',
        context
    )
    context.__sent = sent
    context.__label = label

    assert.doesNotThrow(() => context.tick(), '首次 tick 不得抛错')
    // 切换文本时段：fullName 变，previewKey 不变 → 走去重分支
    context.__label = '就寝'
    assert.doesNotThrow(() => context.tick(), '状态键重复时 tick 不得抛错')
    assert.ok(sent.includes('schedule-status'), '状态上报必须照常发出')
})

// CodeRabbit 第五轮：周末提示播放途中切换课间文本标签，序列被取消、常驻文案尚未登记；
// 若状态键不变，去重分支只会重绘课表，界面就丢了「🎉周末愉快」。
// 这里保留真实的 setScheduleClass()，断言容器最终内容确实是常驻提示。
test('播放中切换文本时段后仍显示常驻提示', async () => {
    const {container, el} = makeContainer()
    const context = load(container)
    vm.runInContext(
        'setCountdownerContent = () => {}; setSidebar = () => {};' +
        'setBackgroundDisplay = () => {}; requestAnimationFrame = () => 0; ipcRenderer.send = () => {};' +
        'refreshPreviewState = () => {' +
        '    previewDay = null; endBannerActive = false;' +
        '    return {scheduleArray: ["语文"], divider: [], ' +
        '        currentHighlight: {index: 0, type: "upcoming", fullName: __label}, isEndToday: true, endBannerText: ""};' +
        '};',
        context
    )
    context.__label = '晚自习'

    const sequence = context.playPreviewPrompt('none|', ['🎉周末愉快'], () => {}, true)
    // 换课间文本标签：fullName 变、previewKey 仍为 none|
    context.__label = '就寝'
    context.tick()
    await sequence

    assert.strictEqual(el.textContent, '🎉周末愉快', '容器最终必须显示常驻提示')
})

test('被打断的旧序列不再回写：新序列接管容器', async () => {
    const {container} = makeContainer()
    const context = load(container)
    const rendered = []

    const first = context.playPreviewPrompt('k1', ['旧提示', '旧提示2'], () => rendered.push('old'))
    // 紧接着起一轮新序列：旧序列的后续帧都带过期 token，必须全部放弃
    const second = context.playPreviewPrompt('k2', ['新提示'], () => rendered.push('new'))
    await Promise.all([first, second])

    assert.deepStrictEqual(rendered, ['new'], '只有新序列能落到终态，旧序列不得再渲染')
})
