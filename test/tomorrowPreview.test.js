'use strict'

// 明日课程预览回归测试：今日课程结束后，课表与侧栏切换到下一个有课日。
// 只覆盖 js/index.js 里的目标日选取与预览态课表生成（renderer 的绘制由 DOM 负责，
// 这里只验证它依赖的数据形状）。
// 运行：npm test

const test = require('node:test')
const assert = require('node:assert')

const {createClock, quietConsole, createStorage, plain, createIpcStub, runRepoScript, FIXED_NOW} = require('./support/vmEnv')

const path = require('node:path')
const vm = require('node:vm')

const INDEX_JS = path.join(__dirname, '..', 'js', 'index.js')

// 作息表：上午一节课，之后是放学；预览日要有完整的时间段才能生成课表行
const DAY_TIMETABLE = {'08:00-08:39': 0, '08:40-23:59': '放学'}
const NO_CLASS_TIMETABLE = {'00:00-00:00': 0, '00:01-23:59': '没课'}

// FIXED_NOW 是 2026-09-15 星期二；从星期二出发排 7 天的课表
function buildConfig(overrides = {}) {
    const classDay = {classList: ['语文'], timetable: '常日'}
    const offDay = {classList: [], timetable: '没课'}
    return {
        subject_name: {语: '语文'},
        timetable: {常日: DAY_TIMETABLE, 没课: NO_CLASS_TIMETABLE},
        divider: {常日: [], 没课: []},
        daily_class: {
            0: offDay, // 周日
            1: classDay, // 周一
            2: classDay, // 周二（今天）
            3: offDay, // 周三
            4: classDay, // 周四
            5: offDay, // 周五
            6: offDay, // 周六
        },
        ...overrides,
    }
}

function setup(now, config) {
    const clock = createClock(now)
    const context = vm.createContext({
        localStorage: createStorage(),
        console: quietConsole(),
        Date: clock.DateClass,
        scheduleConfig: config,
    })
    runRepoScript(INDEX_JS, 'js/index.js', context)
    return {context, clock}
}

test('放学后从明天起取第一个有课日：周三没课则跳到周四', () => {
    const {context} = setup(FIXED_NOW, buildConfig())
    const preview = plain(context.findPreviewDay(new Date(FIXED_NOW), 2))

    assert.strictEqual(preview.day, 4, '周三整天没课，应跳到周四')
    assert.strictEqual(new Date(preview.date).getDate(), 17, '日期跟着目标日走')
})

test('整周无课时返回 null，调用方只隐藏倒计时不换课表', () => {
    const config = buildConfig()
    for (const day of Object.keys(config.daily_class)) {
        config.daily_class[day] = {classList: [], timetable: '没课'}
    }
    const {context} = setup(FIXED_NOW, config)

    assert.strictEqual(context.findPreviewDay(new Date(FIXED_NOW), 2), null)
})

test('预览态课表不点亮任何课程，全部按未开始渲染', () => {
    const {context} = setup(FIXED_NOW, buildConfig())
    const preview = {day: 4, date: new Date(2026, 8, 17)}
    const data = plain(context.getScheduleData(preview))

    assert.strictEqual(data.currentHighlight.index, null, '预览态不点亮当前课')
    assert.strictEqual(data.currentHighlight.isEnd, undefined, '预览态不进入已放学状态')
    assert.strictEqual(data.timetable, '常日', '必须用目标日的作息表')
    assert.deepStrictEqual(data.scheduleArray, ['语文'])
    assert.strictEqual(new Date(data.previewDate).getDate(), 17)
})

test('预览不套用当天的临时调课', () => {
    const {context} = setup(FIXED_NOW, buildConfig())
    // 周三本来没课，先给它排一节课，再看预览跳过周三的行为不变
    context.setLessonOverride(0, '体育')
    const data = plain(context.getScheduleData({day: 4, date: new Date(2026, 8, 17)}))

    assert.deepStrictEqual(data.scheduleArray, ['语文'], '调课只影响当天')
})

// issue #72 补充说明：本自然周跨天有课（周五课、周六休、周日课）时，
// 周五放学应显示周日课表——中间的空档要跳过，但目标日仍在同一自然周内。
test('本周内跨空档：周五放学遇到周六休、周日有课则预览周日', () => {
    const config = buildConfig()
    config.daily_class[0] = {classList: ['语文'], timetable: '常日'} // 周日有课
    const {context} = setup(FIXED_NOW, config)

    const friday = new Date(2026, 8, 18) // 2026-09-18 是周五
    const preview = plain(context.findPreviewDay(friday, 5))

    assert.strictEqual(preview.day, 0, '跳过周六，落到周日')
    assert.strictEqual(new Date(preview.date).getDate(), 20)
})

// 「跨天有课」的边界是「最多隔一天」：周五放学、周六周日都没课、周一才有课，
// 隔了两天就属于周末，不能再叫跨天有课，也不能替换课表。
test('周五放学到周一才上课算周末，不预览也不播跨天提示', () => {
    const {context} = setup(FIXED_NOW, buildConfig())

    const friday = new Date(2026, 8, 18) // 2026-09-18 是周五，周一才有课
    const preview = plain(context.findPreviewDay(friday, 5))

    assert.strictEqual(preview, null, '隔了两天不算跨天有课')
    assert.strictEqual(context.getPreviewPromptKind(preview), 'weekend', '应走周末分支')
})

// 同一条边界的另一侧：周六放学、周日休、周一有课，只隔一天仍是跨天有课。
test('周六放学隔一天到周一仍算跨天有课', () => {
    const {context} = setup(FIXED_NOW, buildConfig())

    const saturday = new Date(2026, 8, 19) // 2026-09-19 是周六
    const preview = plain(context.findPreviewDay(saturday, 6))

    assert.strictEqual(preview.day, 1, '跳到周一')
    assert.strictEqual(preview.offset, 2, '隔一天即 offset=2')
    assert.strictEqual(context.getPreviewPromptKind(preview), 'crossday')
})

// issue #72 补充说明：本自然周没课但下一天有课（本周日课、下周一课）时，
// 周日放学要显示下周一课表——预览允许跨自然周，不能被周界截断。
test('跨自然周：周日放学预览下周一课表', () => {
    const config = buildConfig()
    config.daily_class[0] = {classList: [], timetable: '没课'} // 本周日休
    config.daily_class[1] = {classList: ['语文'], timetable: '常日'} // 下周一有课
    const {context} = setup(FIXED_NOW, config)

    const sunday = new Date(2026, 8, 20) // 2026-09-20 是周日
    const preview = plain(context.findPreviewDay(sunday, 0))

    assert.strictEqual(preview.day, 1, '跨过自然周界落到下周一')
    assert.strictEqual(new Date(preview.date).getDate(), 21)
})

// 过渡提示分支：offset 决定提示走「明日课程如下」还是「跨天有课」，
// 没有任何目标日时走周末分支——三条文案各不相同，取错分支用户会看到错误提示。
test('过渡提示分支：明天有课走明日分支，跳天走跨天分支', () => {
    const {context} = setup(FIXED_NOW, buildConfig())

    const crossday = plain(context.findPreviewDay(new Date(FIXED_NOW), 2))
    assert.strictEqual(crossday.offset, 2, '周三没课，跳到周四即 offset=2，属于跨天分支')
    // 造一个明天就有课的配置：把周三改成有课
    const nextDayConfig = buildConfig()
    nextDayConfig.daily_class[3] = {classList: ['语文'], timetable: '常日'}
    const nextDay = setup(FIXED_NOW, nextDayConfig)
    const preview = plain(nextDay.context.findPreviewDay(new Date(FIXED_NOW), 2))
    assert.strictEqual(preview.offset, 1, '明天有课时 offset=1')
    assert.strictEqual(nextDay.context.getPreviewPromptKind(preview), 'tomorrow')
    assert.strictEqual(context.getPreviewPromptKind(context.findPreviewDay(new Date(FIXED_NOW), 2)), 'crossday')
    assert.strictEqual(context.getPreviewPromptKind(null), 'weekend')
})

test('过渡提示文案：未配置时用内置默认，多行按行拆成多条', () => {
    const {context} = setup(FIXED_NOW, buildConfig())

    assert.deepStrictEqual(plain(context.getPreviewPromptLines('tomorrow')), ['明日课程如下：'])
    assert.deepStrictEqual(plain(context.getPreviewPromptLines('crossday')), ['跨天有课：'])
    assert.deepStrictEqual(plain(context.getPreviewPromptLines('weekend')), ['🎉周末愉快'])

    context.scheduleConfig.preview_prompt_tomorrow = '明日课程如下：\n请提前准备'
    assert.deepStrictEqual(plain(context.getPreviewPromptLines('tomorrow')), ['明日课程如下：', '请提前准备'])

    // 纯空行的配置要回落到默认，不能播出一条空提示
    context.scheduleConfig.preview_prompt_tomorrow = '  \n  '
    assert.deepStrictEqual(plain(context.getPreviewPromptLines('tomorrow')), ['明日课程如下：'])
})

