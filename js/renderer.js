// 渲染进程通过 preload（contextBridge）暴露的受限 IPC 桥接，
// 不再直接 require('electron')，nodeIntegration 已关闭
const ipcRenderer = window.astraIPC;

// 新增：深合并与用户配置加载/保存
function isPlainObject(x) {
    return x && typeof x === 'object' && !Array.isArray(x);
}

function deepMerge(base, override) {
    if (!isPlainObject(base)) return structuredClone(override);
    const out = {...base};
    for (const k of Object.keys(override || {})) {
        const bv = base?.[k];
        const ov = override[k];
        if (isPlainObject(bv) && isPlainObject(ov)) out[k] = deepMerge(bv, ov)
        else out[k] = Array.isArray(ov) ? ov.slice() : ov;
    }
    return out;
}

async function loadAndMergeUserConfig() {
    try {
        const user = await ipcRenderer.invoke('readUserConfig');
        if (user && typeof user === 'object') {
            scheduleConfig = deepMerge(structuredClone(_scheduleConfig), user)
        } else {
            scheduleConfig = structuredClone(_scheduleConfig)
        }
        // 不写回：避免破坏用户配置中的注释
    } catch {
        scheduleConfig = structuredClone(_scheduleConfig)
    }
}

let scheduleData = getScheduleData();
// DOM 元素引用延后初始化
// classBox 是背景框（负责底色、圆角、内边距与宽度缓动），
// classContainer 是它内部的文字层（只负责内容与淡入淡出）。
// 两者分开才能做到「长度用缓动伸缩、透明度只给文字」。
let classBox;
let classContainer;
let countdownContainer;
let cacheCountdownContainerOffsetWidth = 0;
let corunit;
let currentFullName;
let countdownText;
let weekEN;
let weekCH;
let countdownDays;
let miniCountdown;
// 背景框宽度补间的收尾定时器：新一次切换要顶掉上一次的收尾
let classBoxResizeTimer = 0;
let rightSidebar;
let leftSidebar;
let temperature;
let weather;
let bannerText;
let banner;
// 天气预警字符串
let weatherWarn = ''
// 天气预警更新时间戳（ms）
let weatherWarnTs = 0
// 最近一次天气原始数据（用于在配置切换简略/详细时立即重算）
let lastWeatherPayload = null
// 默认横幅高度（用于从 0 恢复）
let defaultBannerHeight = null
let root = null;
let isClassCountdown = true
let isClassHidden = true
let isAlwaysMinimized = false // 始终缩小状态
// 上课时缩小态倒计时的水平位置：'center' 居中，'left' 靠左，'right' 靠右（托盘「上课显示」菜单选择）
let miniCountdownPosition = 'center'
// 明日课程预览：放学后（最后一个时间段结束、或整日没课）进入预览态
// previewDay 非空表示正在展示那一天；endBannerText 非空表示该日改用结束横幅替代课表
let previewDay = null
// 过渡提示：key 记录已播放过提示的预览状态，token 用于丢弃过期的定时器回调，
// running 表示容器当前被提示占用（此时 tick 的重绘必须让位）
let previewPromptKey = null
let previewPromptToken = 0
let previewPromptRunning = false
// 自然周没课时常驻显示的提示文案：此时没有目标日可切换，提示本身就是终态
let previewPromptHeldText = null

// 淡入淡出时长
const PREVIEW_FADE_MS = 450
// 单条提示的停留时长按篇幅算：T ≈ 0.6 + 0.22 × N 秒（N 为有效汉字/词数）。
// 固定值对短句太长、对长句又来不及读；按字数伸缩才跟得上阅读节奏。
function previewPromptHoldMs(line) {
    const text = String(line ?? '')
    // 中文按字计；去掉汉字后的英文/数字按词计。标点与空白不计入 N
    const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length
    const words = (text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9]+/g) || []).length
    return Math.round((0.6 + 0.22 * (cjk + words)) * 1000)
}
// 背景框宽度伸缩的时长：与一次淡入同量级，两者叠在一起读起来才是一次过渡
const BOX_RESIZE_MS = 450
// 缩小态与完整态互切时的交叉淡入淡出时长：与内容淡入同量级，读起来才是一次过渡
const MODE_FADE_MS = 450
// 当前展示形态：'full' 完整课表 | 'mini' 缩小倒计时 | 'hidden' 两者都不显示
let countdownDisplayMode = null
// 旧形态的退场定时器：新一次切换要顶掉上一次的退场
let modeFadeTimer = 0
let endBannerActive = false
// 自动任务下发的结束横幅文案（覆盖配置里的静态文案）
let endBannerTextOverride = null
// 上一次下发给彩蛋窗口的课程状态指纹（type|fullName|busy），用于去重
let lastClassStatusKey = null
let isSecureConnection = true // 渲染态标记
// 是否已经收到过云端（或离线缓存）下发的配置；没有配置时页面会停在 :root{display:none}
let hasConfigFromCloud = false
let lastScheduleData = {
    currentHighlight: {
        index: null,
        type: null,
        fullName: null,
        countdown: null,
        countdownText: null
    },
    scheduleArray: [null, null, null],
    timetable: null,
    divider: [null, null]
}

// 解析 YYYY-MM-DD（或 YYYY-M-D）为本地时区日期（00:00），避免被当作 UTC 解析
function parseCountdownTargetLocal(ymd) {
    if (typeof ymd !== 'string') return null;
    const s = ymd.trim();
    const m = new RegExp(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/).exec(s);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (!y || !mo || !d) return null;
    // 使用本地 Date 构造，时间为本地 00:00
    return new Date(y, mo - 1, d);
}

// 获取本地当天零点
function startOfLocalDay(dt) {
    if (!(dt instanceof Date)) return null;
    return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

// 本地“天”为单位的日期差（b - a），对齐零点并对 DST 采用四舍五入以保证为整数天
function dayDiffLocal(a, b) {
    const a0 = startOfLocalDay(a);
    const b0 = startOfLocalDay(b);
    if (!a0 || !b0) return Number.NaN;
    const msPerDay = 24 * 60 * 60 * 1000;
    return Math.round((b0 - a0) / msPerDay);
}

// 跑马灯 polyfill（延后初始化）：为 #bannerText 提供 start()/stop() 与滚动效果
function initBannerMarquee() {
    const el = bannerText;
    if (!el) return;

    // 如果已初始化过，避免重复绑定
    if (el._marqueeInited) return;
    el._marqueeInited = true;

    // 内部状态
    let rafId = null;
    let lastTs = 0;
    let offsetX = 0; // 当前偏移（px）
    let textWidth = 0; // 单段文本宽度（含间隔）
    let needScroll = false;
    let lastText = '';
    const speed = 80; // px/秒
    let observer; // 提升 observer，便于构建期间断开监听

    function cleanupTrack() {
        if (el._track && el.contains(el._track)) {
            el._track.remove()
        }
        el._track = null;
    }

    function buildStructure(text) {
        if (observer) observer.disconnect();
        el._updating = true;
        el.textContent = text || '';
        if (!text) {
            cleanupTrack();
            el._updating = false;
            if (observer) observer.observe(el, { characterData: true, childList: true, subtree: true });
            return;
        }
        const track = document.createElement('div');
        track.className = 'marquee-track';
        const seg1 = document.createElement('span');
        seg1.className = 'marquee-seg';
        seg1.textContent = text;
        const gap = document.createElement('span');
        gap.className = 'marquee-gap';
        const gapText = '\u00A0\u00A0\u00A0\u00A0';
        gap.textContent = gapText;
        const seg2 = document.createElement('span');
        seg2.className = 'marquee-seg';
        seg2.textContent = text;
        track.appendChild(seg1);
        track.appendChild(gap);
        track.appendChild(seg2);

        el.innerHTML = '';
        el.appendChild(track);
        el._track = track;

        const measurer = document.createElement('span');
        measurer.style.visibility = 'hidden';
        measurer.style.position = 'absolute';
        measurer.style.whiteSpace = 'nowrap';
        measurer.textContent = text + gapText;
        el.appendChild(measurer);
        const containerW = el.clientWidth;
        const measured = measurer.getBoundingClientRect().width;
        measurer.remove();
        textWidth = Math.ceil(measured);
        needScroll = textWidth > containerW;

        if (needScroll) {
            if (!el._track) el.appendChild(track);
            el.classList.remove('centered');
        } else {
            track.style.transform = 'translateX(0)';
            el.textContent = text;
            cleanupTrack();
            el.classList.add('centered');
        }

        offsetX = 0;
        lastText = text;
        el._updating = false;
        if (observer) observer.observe(el, { characterData: true, childList: true, subtree: true });
    }

    function loop(ts) {
        if (!el._track) { rafId = null; return; }
        if (!lastTs) lastTs = ts;
        const dt = (ts - lastTs) / 1000;
        lastTs = ts;
        offsetX -= speed * dt;
        while (offsetX <= -textWidth) {
            offsetX += textWidth; // 右侧无缝再入
        }
        el._track.style.transform = `translateX(${offsetX}px)`;
        rafId = globalThis.requestAnimationFrame(loop);
    }

    function start() {
        if (!el) return;
        const currentText = (el._track ? (el._track.querySelector('.marquee-seg')?.textContent || '') : (el.textContent || ''));
        buildStructure(currentText);
        if (!needScroll || !el._track) return;
        if (rafId) return;
        el.classList.remove('paused');
        lastTs = 0;
        rafId = globalThis.requestAnimationFrame(loop);
    }

    function stop() {
        if (rafId) {
            globalThis.cancelAnimationFrame(rafId);
            rafId = null;
        }
        el.classList.add('paused');
    }

    el.start = start;
    el.stop = stop;

    observer = new MutationObserver(() => {
        if (el._updating) return;
        const hasTrack = el._track && el.contains(el._track);
        const text = hasTrack ? (el._track.querySelector('.marquee-seg')?.textContent || '') : (el.textContent || '');
        if (text === lastText) return;
        stop();
        buildStructure(text);
        if (banner && getComputedStyle(banner).display !== 'none') {
            start();
        }
    });
    observer.observe(el, { characterData: true, childList: true, subtree: true });

    const onResize = () => {
        const hasTrack = el._track && el.contains(el._track);
        const text = hasTrack ? (el._track.querySelector('.marquee-seg')?.textContent || '') : (el.textContent || '');
        const playing = !!rafId;
        stop();
        buildStructure(text);
        if (playing) start();
    };
    globalThis.addEventListener('resize', onResize);
    el._disposeMarquee = () => {
        try {
            globalThis.removeEventListener('resize', onResize);
        } catch (e) {
            console.debug('[Marquee] removeEventListener failed:', e);
        }
        try { if (observer) observer.disconnect(); } catch (e) { console.debug('[Marquee] observer.disconnect failed:', e); }
        try { stop(); } catch (e) { console.debug('[Marquee] stop failed:', e); }
    }
}

function changeScheduleClass(classHtml, inner) {
    if (scheduleData.currentHighlight.isEnd)
        classHtml += `<div class="class" id="highlighted" style="color:rgba(166,166,166);">${formatFullName(inner)}</div>`
    else if (scheduleData.currentHighlight.type === 'current')
        // 根据网络连接状态设置当前课程的类
        classHtml += `<div class="class current ${wsConnected ? '' : 'disconnected'}" id="highlighted">${formatFullName(inner)}</div>`
    else if (scheduleData.currentHighlight.type === 'upcoming')
        // 根据网络连接状态设置即将到来课程的类
        classHtml += `<div class="class upcoming ${wsConnected ? '' : 'disconnected'}" id="highlighted">${formatFullName(inner)}</div>`
    return classHtml
}

// 课表行（含分隔线）。结束横幅要按课表原宽度撑开，需要先把它渲染出来量宽，故抽出来复用
function buildScheduleHtml() {
    let classHtml = '';
    for (let i = 0; i < scheduleData.scheduleArray.length; i++) {
        let inner = scheduleData.scheduleArray[i]
        if (scheduleData.currentHighlight.index === i) {
            classHtml = changeScheduleClass(classHtml, inner)
        } else if (scheduleData.currentHighlight.index > i)
            classHtml += `<div class="class" style="color:rgba(166,166,166);">${formatFullName(inner)}</div>`
        else
            classHtml += `<div class="class">${formatFullName(inner)}</div>`
        if (scheduleData.divider.includes(i))
            classHtml += '<div class="divider"></div>'
    }
    return classHtml
}

function setScheduleClass() {
    // 过渡提示播放期间容器归提示所有，tick 的重绘必须让位，
    // 否则每秒一帧会把淡入中的提示直接擦成课表
    if (previewPromptRunning) return
    // 自然周没课：提示常驻，不再落回课表
    if (previewPromptHeldText !== null) {
        renderPreviewPromptLine(previewPromptHeldText)
        setBanner();
        return
    }
    // 结束横幅：整块替换课表区域，居中且不滚动
    if (endBannerActive) {
        swapClassContent(() => {
            // classContainer 是 auto 宽度，直接换成横幅会缩到文案宽度。
            // 先渲染课表量出原宽度作为 min-width：文案更宽时自然撑宽，更窄时保持课表原宽度
            classContainer.style.minWidth = ''
            classContainer.innerHTML = buildScheduleHtml()
            const baseWidth = classContainer.offsetWidth
            classContainer.innerHTML = '<div class="class endBanner" id="endBanner"></div>'
            document.getElementById('endBanner').textContent = scheduleData.endBannerText || ''
            if (baseWidth > 0) classContainer.style.minWidth = baseWidth + 'px'
        })
        setBanner();
        return
    }
    swapClassContent(() => {
        classContainer.style.minWidth = ''
        classContainer.innerHTML = buildScheduleHtml()
    })

    // 使用统一规则设置 banner
    setBanner();
}

// 过渡提示播放：淡出课表 → 逐条淡入淡出提示 → 淡出提示 → 淡入目标内容。
// 内容切换都发生在容器完全透明时，因此宽度/位置的变化不会露出生硬的跳变。
function flickerClassContainer(toTransparent, ms) {
    return new Promise(resolve => {
        classContainer.style.transition = 'opacity ' + ms + 'ms ease'
        // 强制一次重排：读取布局属性即可让浏览器结算样式，
        // 确保下面的 opacity 变更以「上一帧的值」为过渡起点
        classContainer.offsetWidth // NOSONAR: 有意丢弃返回值，只为触发重排
        classContainer.style.opacity = toTransparent ? '0' : '1'
        setTimeout(resolve, ms)
    })
}

// 内容换代：把背景框的宽度从旧值缓动到新值，文字本身不在这里做透明度。
// 背景框是 width: fit-content，直接换内容会瞬间跳到新宽度（硬跳变）；
// 因此换内容的瞬间先用旧宽度钉住框，重排后再放开到新宽度，让浏览器补间。
// 调用方保证此刻文字层是透明的（淡出之后、淡入之前），所以这个跳变看不见。
// instant 为真时不补间宽度：调用方马上就要换一段全新内容（如过渡提示），
// 让框先「缩短到旧内容宽度再长回来」纯属拖沓。
function swapClassContent(render, instant = false) {
    if (!classBox?.style) {
        render()
        return
    }
    // 先读当前可见宽度，再撤宽度约束：过渡中 offsetWidth 返回的是中间值，
    // 顺序反过来（先清 width 再量）读到的是旧内容的固有宽度，
    // 连续切换时框会先跳回上一步的目标宽度，再重新补间
    const from = classBox.offsetWidth
    // 上一次补间可能还没收尾，框上还钉着上一步的像素宽度，必须撤掉才能量出这次的新目标
    clearTimeout(classBoxResizeTimer)
    classBox.style.transition = ''
    classBox.style.width = ''
    render()
    if (instant) return
    const to = classBox.offsetWidth
    if (!from || !to || from === to) return
    classBox.style.width = from + 'px'
    void classBox.offsetHeight
    classBox.style.transition = 'width ' + BOX_RESIZE_MS + 'ms cubic-bezier(0.4, 0, 0.2, 1)'
    classBox.style.width = to + 'px'
    // 补间结束后交还给 fit-content：否则后续任何内容变化（课程增减、字体回退）
    // 都会卡在这个写死的像素宽度上，框再也跟不上内容
    clearTimeout(classBoxResizeTimer)
    classBoxResizeTimer = setTimeout(() => {
        if (!classBox?.style) return
        classBox.style.transition = ''
        classBox.style.width = ''
        // 伸缩期间 flex 的 space-around 一直在改课程的横坐标，收尾这一刻布局才定下来。
        // 不在这里重定位，倒计时就停在过渡中途量到的位置，和课程错开
        if (countdownContainer?.style && countdownContainer.style.display !== 'none') {
            setCountdownerPosition()
        }
    }, BOX_RESIZE_MS)
}

function renderPreviewPromptLine(line, instant = false) {
    classContainer.style.minWidth = ''
    // 文本必须在回调里写完再让 swapClassContent 量宽度：
    // 空 .previewPrompt 宽度为 0，量出来的是「空框」，补间会朝零宽跑，随后填字又硬跳一次
    swapClassContent(() => {
        classContainer.innerHTML = '<div class="class previewPrompt"></div>'
        const el = classContainer.querySelector('.previewPrompt')
        if (el) el.textContent = line
    }, instant)
}

// 播放当前预览状态的过渡提示。同一个预览状态只播放一次；
// 播放前已存在的预览（如中途改配置）直接落终态，避免重播打断用户
// instantFirstLine：上一形态是缩小态/隐藏时，没有可见课表可淡出，也不再补一次缩短补间，
// 直接让第一条提示从透明淡入——这就是「直接到提示文字」的终态。
function playPreviewPrompt(stateKey, lines, renderTarget, keepLast = false, instantFirstLine = false) {
    // 早退分支也必须返回 Promise：调用方统一 .catch() 收口，
    // 返回 undefined 会在状态键重复时抛 TypeError，把 tick 尾部的状态上报一起打断
    if (!classContainer || previewPromptKey === stateKey) {
        // 状态键相同说明这条提示播过，但它可能播到一半被取消（如课间文本标签切换），
        // 常驻文案还没登记。此时直接重绘课表会把该分支该有的提示弄丢，需在这里补回来
        if (keepLast && previewPromptHeldText === null) {
            previewPromptHeldText = lines[lines.length - 1]
        }
        renderTarget()
        return Promise.resolve()
    }
    previewPromptKey = stateKey
    const token = ++previewPromptToken
    previewPromptRunning = true

    const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
    // 单条提示：淡入 → 停留 → 淡出（最后一条要常驻时留在淡入态）。
    // 每个 await 之后都要复核 token：序列被取消后不得再改容器的透明度
    const playLine = async (line, isLast, instant) => {
        renderPreviewPromptLine(line, instant)
        if (instant) {
            // 展开态本身已做过淡入，提示文字不再单独淡入，直接显示
            if (classContainer?.style) {
                classContainer.style.transition = 'none'
                classContainer.style.opacity = '1'
            }
        } else {
            await flickerClassContainer(false, PREVIEW_FADE_MS)
        }
        if (token !== previewPromptToken) return
        await wait(previewPromptHoldMs(line))
        if (token !== previewPromptToken) return
        if (keepLast && isLast) return
        await flickerClassContainer(true, PREVIEW_FADE_MS)
    }
    // 提示之间的衔接：每条自身做完整淡入淡出，两条之间不留空窗
    const runLines = async () => {
        for (let i = 0; i < lines.length; i++) {
            if (token !== previewPromptToken) return false
            // 提示必须逐条串行播放，并发会打乱淡入淡出顺序
            await playLine(lines[i], i === lines.length - 1, instantFirstLine && i === 0) // NOSONAR: 串行是动画顺序要求，非性能缺陷
        }
        return true
    }
    const finish = async () => {
        if (token !== previewPromptToken) return
        previewPromptRunning = false
        // 常驻提示先登记再走正常重绘：setScheduleClass 会把课表位置换成该文案，
        // 侧栏与 hasRenderedSchedule 等标志仍按常规路径更新，不必为它单开一套
        if (keepLast) previewPromptHeldText = lines[lines.length - 1]
        renderTarget()
        await flickerClassContainer(false, PREVIEW_FADE_MS)
    }
    return (async () => {
        try {
            if (instantFirstLine) {
                // 容器立即置为透明且不装过渡：同一任务内紧接着写第一条提示，
                // 中间不会画出上一帧的旧课表
                if (classContainer?.style) {
                    classContainer.style.transition = 'none'
                    classContainer.style.opacity = '0'
                }
            } else {
                await flickerClassContainer(true, PREVIEW_FADE_MS)
            }
            if (await runLines()) await finish()
        } catch (e) {
            console.error('[Preview] prompt animation failed:', e)
        }
    })()
}

function setBackgroundDisplay() {
    let elements = document.getElementsByClassName('background')
    let element;
    // 如果是当前课程且开启了隐藏，则隐藏背景
    const shouldHide = (scheduleData.currentHighlight.type === 'current' && isClassHidden);
    for (element of elements) {
        element.style.visibility = shouldHide ? 'hidden' : 'visible'
    }
}

// 格式化课程名称，将"@"符号替换为下标标签
function formatFullName(fullName) {
    if (!fullName || typeof fullName !== 'string') return fullName;
    return fullName.replaceAll(/@(.+)/g, '<sub>$1</sub>');
}

// 把上课缩小态倒计时的水平位置落到 DOM 上。
// 位置切换不重绘内容，只切 class；两者互不干扰。
function applyMiniCountdownPosition() {
    if (!miniCountdown?.classList) return
    miniCountdown.classList.toggle('pos-left', miniCountdownPosition === 'left')
    miniCountdown.classList.toggle('pos-right', miniCountdownPosition === 'right')
}

// 完整态（globalContainer）与缩小态（miniCountdown）都是固定在顶部居中的独立元素。
// 互切时让新形态从透明淡入、旧形态同时淡出，退场结束再收回 display，
// 避免一方瞬间消失、另一方硬弹出来。首次显示与「都不显示」保持硬切：
// 窗口揭示要立刻可用，隐藏也不需要动画。
function applyCountdownDisplay(target, globalContainer) {
    const prev = countdownDisplayMode
    countdownDisplayMode = target
    const crossfade = (prev === 'full' || prev === 'mini') && (target === 'full' || target === 'mini') && prev !== target
    if (crossfade) {
        crossfadeCountdownDisplay(target === 'full', globalContainer)
        return
    }
    // 常态每秒都会调用一次，只有真正切换形态时才清内联值，避免反复写样式
    if (globalContainer) {
        if (prev !== target) resetCountdownFade(globalContainer)
        globalContainer.style.display = target === 'full' ? 'block' : 'none'
    }
    if (prev !== target) resetCountdownFade(miniCountdown)
    miniCountdown.style.display = target === 'mini' ? 'block' : 'none'
}

function resetCountdownFade(element) {
    element.style.transition = ''
    element.style.opacity = ''
}

// 新形态淡入、旧形态淡出，退场结束后收回 display
function crossfadeCountdownDisplay(showFull, globalContainer) {
    const incoming = showFull ? globalContainer : miniCountdown
    const outgoing = showFull ? miniCountdown : globalContainer
    if (incoming) {
        incoming.style.display = 'block'
        incoming.style.transition = 'none'
        incoming.style.opacity = '0'
        void incoming.offsetWidth // NOSONAR: 强制重排，确保淡入以上一帧的 0 为起点
        incoming.style.transition = 'opacity ' + MODE_FADE_MS + 'ms ease'
        incoming.style.opacity = '1'
    }
    if (outgoing) {
        outgoing.style.transition = 'opacity ' + MODE_FADE_MS + 'ms ease'
        outgoing.style.opacity = '0'
        clearTimeout(modeFadeTimer)
        // 退场期间必须保持可见才能看到淡出，结束后再收回 display
        modeFadeTimer = setTimeout(() => {
            outgoing.style.transition = ''
            outgoing.style.opacity = ''
            outgoing.style.display = 'none'
        }, MODE_FADE_MS)
    }
}

function setCountdownerContent() {
    currentFullName.innerHTML = formatFullName(scheduleData.currentHighlight.fullName);
    // 根据连接状态和课程类型设置颜色
    if (scheduleData.currentHighlight.type === 'current') {
        // 当前课程：如果连接正常为绿色，连接异常时为橙色
        currentFullName.style.color = wsConnected ? 'rgba(0, 255, 10, 1)' : 'rgba(255, 165, 0, 1)';
    } else {
        // 非当前课程保持黄色
        currentFullName.style.color = 'rgba(255, 255, 5, 1)';
    }
    countdownText.innerText = scheduleData.currentHighlight.countdownText;

    const globalContainer = document.getElementById('globalContainer');

    // 放学后倒计时不再有意义：结束横幅与明日预览都隐藏倒计时框，
    // 找不到可预览的日子时同样只隐藏倒计时（课表保持当天灰字）
    if (scheduleData.isEndToday) {
        countdownContainer.style.display = 'none'
        applyCountdownDisplay('full', globalContainer)
        return
    }

    if (scheduleData.currentHighlight.type === 'current') {
        if (isClassCountdown) {
            if (isClassHidden) { // 上课 并且开启了倒计时 并且 隐藏主体 -> 显示小窗口
                countdownContainer.style.display = 'none'
                applyCountdownDisplay('mini', globalContainer)
                applyMiniCountdownPosition()
                // 仅渲染文本，避免对 currentFullName.innerText 的副作用
                // 根据网络连接状态设置currentClass的颜色
                const currentClassColor = wsConnected ? 'rgba(0, 255, 10, 1)' : 'rgba(255, 165, 0, 1)';
                miniCountdown.innerHTML = `<div class="currentClass" style="color: ${currentClassColor}">${formatFullName(scheduleData.currentHighlight.fullName)}</div><div class="countdown" style="margin-left:5px">${scheduleData.currentHighlight.countdownText}</div>`
            } else { // 上课 并且开启了倒计时 并且 不隐藏主体 -> 正常计时
                countdownContainer.style.display = 'block'
                applyCountdownDisplay('full', globalContainer)
            }
        } else { // 上课 并且关闭了倒计时 -> 都不显示
            countdownContainer.style.display = 'none'
            applyCountdownDisplay('hidden', globalContainer)
        }
    } else if (isAlwaysMinimized) {
        countdownContainer.style.display = 'none'
        applyCountdownDisplay('mini', globalContainer)
        applyMiniCountdownPosition()
        const currentClassColor = wsConnected ? 'rgba(255, 255, 5, 1)' : 'rgba(255, 165, 0, 1)';
        const nextClass = scheduleData.nextScheduleName || '明天';  // “明天” 意味着今天的课程已经结束
        miniCountdown.innerHTML = `<div class="currentClass" style="color: ${currentClassColor}">${formatFullName(scheduleData.currentHighlight.fullName)}</div><div class="countdown" style="margin-left:5px">${scheduleData.currentHighlight.countdownText}</div> | 下一节：<span class="class upcoming" id="highlighted">${formatFullName(nextClass)}</span>`
    } else {
        countdownContainer.style.display = 'block';
        applyCountdownDisplay('full', globalContainer)
    }
}

function setCountdownerPosition() {
    let offset = {};
    const dividerWidth = Number(getComputedStyle(root).getPropertyValue('--divider-width').replace('px', ''));
    const dividerMargin = Number(getComputedStyle(root).getPropertyValue('--divider-margin').replace('px', ''));
    // 获取容器宽度，如果容器是隐藏的，临时显示它以获取正确的宽度
    if (countdownContainer.style.display === 'none') {
        const originalDisplay = countdownContainer.style.display;
        countdownContainer.style.display = 'block';
        cacheCountdownContainerOffsetWidth = countdownContainer.offsetWidth;
        countdownContainer.style.display = originalDisplay;
    } else {
        cacheCountdownContainerOffsetWidth = countdownContainer.offsetWidth;
    }
    let highlightElement = document.getElementById('highlighted');
    if (!highlightElement) return;

    const marginLeft = Number(getComputedStyle(highlightElement).marginLeft.replace('px', ''));
    // highlightElement 的 offsetParent 是 .classContainer，而 countdownContainer 定位在 globalContainer 里。
    // classBox 的内边距把文字层整体右移了一段，不补回来倒计时框会整体偏左一个横向内边距
    const textOriginX = classContainer.offsetLeft;
    if (scheduleData.currentHighlight.type === 'current') {
        offset = {
            x: textOriginX + highlightElement.offsetLeft - cacheCountdownContainerOffsetWidth / 2 + highlightElement.offsetWidth / 2,
            y: classBox.offsetHeight
        };
    } else if (scheduleData.currentHighlight.type === 'upcoming') {
        if (scheduleData.currentHighlight.index !== 0 && scheduleData.divider.includes((scheduleData.currentHighlight.index - 1))) {
            offset = {
                x: textOriginX + highlightElement.offsetLeft - cacheCountdownContainerOffsetWidth / 2 - marginLeft - dividerWidth / 2 - dividerMargin,
                y: classBox.offsetHeight
            };
        } else {
            offset = {
                x: textOriginX + highlightElement.offsetLeft - cacheCountdownContainerOffsetWidth / 2 - marginLeft,
                y: classBox.offsetHeight
            };
        }
    }

    if (scheduleData.currentHighlight.isEnd) {
        offset = {
            x: textOriginX + highlightElement.offsetLeft - cacheCountdownContainerOffsetWidth / 2 + highlightElement.offsetWidth + marginLeft,
            y: classBox.offsetHeight
        };
    }

    // 临时禁用过渡效果，避免初始位置设置时触发动画
    const originalTransition = countdownContainer.style.transition;
    countdownContainer.style.transition = 'none';

    countdownContainer.style.left = offset.x + 'px';
    countdownContainer.style.top = offset.y + 'px';
    countdownContainer.style.transform = 'none';

    void countdownContainer.offsetHeight;

    // 恢复过渡效果
    countdownContainer.style.transition = originalTransition;
}

function setSidebar() {
    // 预览态：日期与星期都要跟着换成目标日
    let date = previewDay ? previewDay.date : getCurrentEditedDate()
    let week = previewDay ? previewDay.day : date.getDay()
    let data = scheduleConfig.daily_class[week]
    weekCH.innerText = data.Chinese
    weekEN.innerText = data.English
    if (scheduleConfig.countdown_target === 'hidden') {
        rightSidebar.style.display = 'block'
        countdownDays.innerText = (date.getMonth() + 1) + " 月 " + date.getDate() + " 日"
        corunit.innerText = ""
    } else {
        rightSidebar.style.display = 'block'
        // 使用本地零点对齐的天数差，避免 UTC 字符串解析导致的 8:00 偏移
        const targetLocal = parseCountdownTargetLocal(scheduleConfig.countdown_target)
        if (targetLocal) {
            const days = Math.abs(dayDiffLocal(date, targetLocal))
            countdownDays.innerText = String(days)
        } else {
            // 回退行为：无法解析则显示 '-'，避免误导
            countdownDays.innerText = '-'
        }
        // 切回倒计时时恢复单位
        corunit.innerText = '天'
    }
    leftSidebar.style.display = scheduleConfig.week_display ? 'block' : 'none'
}

// 结束横幅文案：自动任务下发的文案优先，其次取配置里的静态文案
function currentEndBannerText() {
    const text = endBannerTextOverride === null || endBannerTextOverride === '' ?
        (scheduleConfig.end_banner_text || '') : endBannerTextOverride
    return String(text).trim()
}

// 放学后重算当日状态：决定今天是走「结束横幅」还是「明日课表预览」，两者都没有就只隐藏倒计时
function refreshPreviewState() {
    const today = getScheduleData()
    const editedDate = getCurrentEditedDate()
    const isOver = !!today.currentHighlight.isEnd
    const bannerText = isOver ? currentEndBannerText() : ''
    endBannerActive = !!bannerText
    previewDay = (isOver && !endBannerActive) ? findPreviewDay(editedDate, getCurrentEditedDay(editedDate)) : null
    if (endBannerActive) today.endBannerText = bannerText
    today.isEndToday = isOver
    return today
}

// 按当前时刻与预览状态重建 scheduleData：tick 与配置下发共用，
// 避免两处各写一遍「预览取哪一天」的判定而逐渐漂移
function rebuildScheduleData() {
    const today = refreshPreviewState()
    // 预览态用目标日的课表与作息表；无预览目标时就是今天本身
    const data = previewDay ? getScheduleData(previewDay) : today
    data.isEndToday = today.isEndToday
    data.endBannerText = today.endBannerText
    return data
}

// 预览状态指纹：时间驱动的重绘与提示去重都以它为判据。
// 必须带上目标日期——只用星期几会让两周后的同一个预览日被当成同一状态而不再播提示
function buildPreviewKey() {
    let previewTag = 'none'
    if (endBannerActive) previewTag = 'end'
    else if (previewDay) {
        const date = previewDay.date
        previewTag = previewDay.day + '@' + (date.getMonth() + 1) + '-' + date.getDate()
    }
    return previewTag + '|' + (scheduleData.endBannerText || '')
}

function scheduleStateChanged(previewKey) {
    if (JSON.stringify(scheduleData.scheduleArray) !== JSON.stringify(lastScheduleData.scheduleArray)) return true
    if (scheduleData.currentHighlight.index !== lastScheduleData.currentHighlight.index) return true
    if (scheduleData.currentHighlight.fullName !== lastScheduleData.currentHighlight.fullName) return true
    if (scheduleData.currentHighlight.type !== lastScheduleData.currentHighlight.type) return true
    return previewKey !== lastScheduleData.previewKey
}

// 取消在飞的提示序列：换 token 让旧序列的每一帧都作废，并把容器交还给常规绘制。
// 配置更新、临时调课等 tick(true) 事件必须走这里——否则旧序列结束时会把
// 已经过期的常驻文案写回去，而随后的 tick 因 stateChanged 为假不再重绘，界面就卡住
function cancelPreviewPromptSequence() {
    previewPromptToken++
    previewPromptRunning = false
    // 取消可能发生在淡出途中，此时容器是透明的；必须立刻恢复不透明并撤掉
    // 内联 transition，否则紧随其后的常规重绘会画在透明容器里。
    // DOM 未就绪时容器可能还没有 style，这里必须容忍——配置早到的场景正走这条路
    if (classContainer?.style) {
        classContainer.style.transition = ''
        classContainer.style.opacity = '1'
    }
}

// 放学后要播哪一类过渡提示（null 表示不该播）。离开「自然周没课」分支时
// 立刻清掉常驻文案——它必须独立于 stateChanged 判定，否则会一直顶掉第二天的课表
function syncPreviewPromptKind() {
    const kind = !endBannerActive && scheduleData.isEndToday ? getPreviewPromptKind(previewDay) : null
    if (kind !== 'weekend' && previewPromptHeldText !== null) previewPromptHeldText = null
    return kind
}

function tick(reset = false) {
    scheduleData = rebuildScheduleData()
    // 一帧只算一次状态快照：既上报给 /status 服务，也用于彩蛋「忙时」判定
    const statusSnapshot = getScheduleStatus()
    // 提示是否要播必须先算出来：它决定本轮要不要先画完整课表。
    // 先画完整课表再淡出改播提示，用户会看到「展开→缩短→再伸长」的来回，拖沓且无意义。
    const previewKey = buildPreviewKey()
    scheduleData.previewKey = previewKey
    const stateChanged = scheduleStateChanged(previewKey)
    const promptKind = syncPreviewPromptKind()
    const willPlayPrompt = !!(promptKind && stateChanged && !reset)
    // 记录切换前的形态：只有「缩小态 → 展开」这一条路径自带展开淡入，
    // 可以先省掉整屏淡出、宽度补间与提示文字自身的淡入。
    // 若本来就已经是展开态（或两者都不显示），没有展开淡入可用，
    // 必须保留原来的淡出 + 宽度伸缩 + 文字淡入，否则提示会硬生生蹦出来。
    const prevDisplayMode = countdownDisplayMode
    setCountdownerContent()
    // 只要状态变了（含 reset：配置下发、临时调课、窗口状态变化），在飞的提示序列就过期了。
    // 不能只看 reset：放学提示播放途中跨到次日属于普通 tick，旧序列结束时会按旧配置
    // 把常驻文案写回去，而后续 tick 因 stateChanged 为假不再重绘，界面就停在过期文案上
    if (reset || stateChanged) cancelPreviewPromptSequence()
    if (stateChanged || reset) {
        const renderNow = () => {
            setScheduleClass()
            // 使用 requestAnimationFrame 确保 DOM 完全渲染后再计算位置
            requestAnimationFrame(() => {
                setCountdownerPosition()
            })
            setSidebar()
            hasRenderedSchedule = true
            setBackgroundDisplay()
        }
        // 放学后的过渡提示：先播提示再落课表。reset（配置下发/改课）不重播，
        // 只有时间驱动的真实日程切换才走动画
        if (willPlayPrompt) {
            // 上一形态可能处于「上课隐藏」：背景框还停在 visibility:hidden，
            // 提示文字画在隐藏的框里，就会只看到淡出淡入、看不到文字。
            // 与 renderNow 同源收敛一次背景可见性，再播提示。
            setBackgroundDisplay()
            // 提示是纯视觉的旁路序列，不必阻塞 tick 的其余工作；
            // 但必须挂上 catch，否则动画异常会变成未处理的 rejection
            playPreviewPrompt(previewKey, getPreviewPromptLines(promptKind), renderNow, promptKind === 'weekend', prevDisplayMode === 'mini')
                .catch(e => console.error('[Preview] prompt sequence failed:', e))
        } else {
            renderNow()
        }
        // 天气与课表配置的触发条件不同，不能合并判断：天气不参与任何反馈回路，
        // 重绘时也要刷新。启动时云端配置往往早于第一次周期 tick 到达，天气请求正是搭在
        // 这条重绘路径上，若只由时间驱动的日程变化触发，客户端会一直停在空白占位
        ipcRenderer.send('getWeather', false)
        // 课表拉取只由时间驱动的日程变化触发：临时调课等本地改动会先改 scheduleArray
        // 再调用 tick(true)，此时 stateChanged 同样为真，但拉取会与配置下发构成自激回路
        if (stateChanged && !reset) {
            // 状态改变时（进入下一个日程），再次调用 getScheduleFromCloud
            ipcRenderer.send('getScheduleFromCloud');
        }
    } else if (lastScheduleData.wsConnected !== wsConnected) {
        // 即使没有课程变化，如果连接状态变化，也需要更新颜色
        updateClassHighlightColors(wsConnected);
        updateUIColorsForConnectionStatus(wsConnected);
    }
    // 同步课程状态给元旦解冻彩蛋窗口（上课时自动暂停播放，忙时隐藏彩蛋内容）。
    // 不能只挂在 stateChanged 分支里：上课前 2 分钟这个边界落在课间中段，日程状态
    // 根本没有变化，若按状态变化触发就永远不会发出，提前隐藏等于没实现。
    // 按载荷去重，避免每秒无意义地重复下发。
    const classStatusPayload = {
        type: scheduleData.currentHighlight.type,
        fullName: scheduleData.currentHighlight.fullName,
        busy: isBusyNow(statusSnapshot)
    }
    const classStatusKey = [classStatusPayload.type, classStatusPayload.fullName, classStatusPayload.busy].join('|')
    // reset（配置下发、改课、窗口状态变化）视为强制重新同步，不吃去重
    if (reset || classStatusKey !== lastClassStatusKey) {
        lastClassStatusKey = classStatusKey
        ipcRenderer.send('class-status-changed', classStatusPayload)
    }
    // noinspection JSUnresolvedReference
    lastScheduleData = $.extend(true, {}, scheduleData);
    lastScheduleData.wsConnected = wsConnected; // 保存连接状态用于比较
    // 状态接口（3011 端口 /status）的唯一数据源：与界面同帧、同一份状态
    ipcRenderer.send('schedule-status', statusSnapshot);
}

// 使用对齐系统秒的调度，避免 20ms 轮询
function scheduleNextTick() {
    const now = Date.now();
    const delay = 1000 - (now % 1000);
    setTimeout(() => {
        // tick 内部任何抛错都会让下一帧不再排队，界面会永久冻结在上一帧
        // （表现为一直停在 HTML 占位「加载中」），所以单帧异常不得中断心跳
        try {
            tick();
        } catch (e) {
            console.error('[Tick] frame failed, heartbeat continues:', e);
        }
        scheduleNextTick();
    }, delay);
}

// 初始样式应用与事件注册改为 DOMContentLoaded 后执行
async function initDomAndStart() {
    // 启动时读取用户配置并与默认配置深合并
    await loadAndMergeUserConfig();

    // 绑定 DOM 引用
    classBox = document.getElementById('classBox')
    classContainer = document.getElementById('classContainer')
    countdownContainer = document.getElementById('countdownContainer')
    corunit = document.getElementById('corunit')
    currentFullName = document.getElementById('currentFullName')
    countdownText = document.getElementById('countdownText')
    weekEN = document.getElementById('weekEN')
    weekCH = document.getElementById('weekCH')
    countdownDays = document.getElementById('countdownDays')
    miniCountdown = document.getElementById('miniCountdown')
    rightSidebar = document.getElementById('rightSidebar')
    leftSidebar = document.getElementById('leftSidebar')
    temperature = document.getElementById('temperature')
    weather = document.getElementById('weather')
    bannerText = document.getElementById('bannerText')
    banner = document.getElementById('banner')
    root = document.querySelector(':root');
    // 临时显示容器以获取正确的 offsetWidth
    const originalDisplay = countdownContainer?.style?.display || '';
    if (countdownContainer) {
        countdownContainer.style.display = 'block';
        cacheCountdownContainerOffsetWidth = countdownContainer.offsetWidth;
        countdownContainer.style.display = originalDisplay;
    } else {
        cacheCountdownContainerOffsetWidth = 0;
    }

    // 初始化跑马灯能力（此顺序确保 start/stop 方法存在）
    initBannerMarquee();

    // 首次应用配置样式：用默认值兜底，再覆盖服务端值
    const defaultCss = {
        '--center-font-size': '30px',
        '--corner-font-size': '14px',
        '--countdown-font-size': '28px',
        '--global-border-radius': '16px',
        '--global-bg-opacity': '0.3',
        '--container-bg-padding': '8px 14px',
        '--countdown-bg-padding': '5px 12px',
        '--container-space': '16px',
        '--top-space': '16px',
        '--main-horizontal-space': '8px',
        '--divider-width': '2px',
        '--divider-margin': '6px',
        '--triangle-size': '16px',
        '--sub-font-size': '20px',
        '--banner-height': '30px',
    }
    const mergedCss = { ...defaultCss, ...(scheduleConfig.css_style || {}) }
    for (const key in mergedCss) {
        root.style.setProperty(key, mergedCss[key])
    }
    // 记录默认 banner 高度（用于从 0 恢复）
    defaultBannerHeight = (scheduleConfig?.css_style?.['--banner-height'])
        || getComputedStyle(document.documentElement).getPropertyValue('--banner-height').trim()
        || '32px'

    // 鼠标移动监听（依赖 root）
    // 统一切换透明度（不再在此切换点击穿透）
    function setDimmed(dim) {
        if (!root) return;
        root.style.opacity = dim ? '0.1' : '1';
    }

    // 仅当悬浮在特定元素上时降低透明度
    function getHoverCandidates() {
        return [
            classContainer,
            countdownContainer?.style?.display !== 'none' ? countdownContainer : null,
            miniCountdown?.style?.display !== 'none' ? miniCountdown : null,
            leftSidebar?.style?.display !== 'none' ? leftSidebar : null,
            rightSidebar?.style?.display !== 'none' ? rightSidebar : null,
            banner?.style?.display !== 'none' ? banner : null,
        ].filter(Boolean)
    }

    function isTargetInCandidates(target) {
        if (!target) return false
        const candidates = getHoverCandidates()
        for (const el of candidates) {
            if (el?.contains?.(target)) return true
        }
        return false
    }

    // 事件委托：基于 event.target 判定（若点击穿透导致收不到事件，下面的轮询仍可生效）
    globalThis.addEventListener('mousemove', (e) => {
        setDimmed(isTargetInCandidates(e?.target || null))
    })

    // 当鼠标离开窗口或页面失焦时，恢复正常透明度
    globalThis.addEventListener('mouseout', () => {
        setDimmed(false);
    });
    globalThis.addEventListener('blur', () => setDimmed(false));
    document.addEventListener('mouseleave', () => setDimmed(false));
    document.addEventListener('pointerleave', () => setDimmed(false));

    // 初始设置：正常透明度 + 永远开启点击穿透
    setDimmed(false)
    ipcRenderer.send('setIgnore', true)

    // 轮询：在点击穿透下，依据光标与窗口边界将坐标换算为页面坐标，仅当光标落入候选元素矩形内才变暗
    let hoverTimer = null
    let lastDimmed = null

    function isClientHovering(clientX, clientY) {
        const candidates = getHoverCandidates()
        for (const el of candidates) {
            const r = el?.getBoundingClientRect?.()
            if (!r) continue
            if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) return true
        }
        return false
    }
    async function pollHover(){
        try {
            const data = await ipcRenderer.invoke('getCursorAndBounds')
            const dpr = globalThis.devicePixelRatio || 1
            const cx = (data?.cursor?.x ?? 0) - (data?.bounds?.x ?? 0)
            const cy = (data?.cursor?.y ?? 0) - (data?.bounds?.y ?? 0)
            let hovering = isClientHovering(cx, cy)
            if (!hovering && dpr !== 1) {
                hovering = isClientHovering(cx / dpr, cy / dpr) || isClientHovering(cx * dpr, cy * dpr)
            }
            if (hovering !== lastDimmed) {
                setDimmed(!!hovering)
                lastDimmed = !!hovering
            }
        } catch {}
    }
    hoverTimer = setInterval(pollHover, 100)
    globalThis.addEventListener('beforeunload', () => {
        try {
            clearInterval(hoverTimer)
        } catch {
        }
    })

    // 尝试应用一次 banner，以处理初始化前产生的更新
    setBanner();

    // 初始化 countdownContainer 的位置为居中，避免动画从左侧开始
    if (countdownContainer && classContainer) {
        countdownContainer.style.left = '50%';
        countdownContainer.style.transform = 'translateX(-50%)';
    }

    // 启动心跳渲染（在合并配置后再启动）
    scheduleNextTick();

    // 自备字体（@font-face）加载完成后行高会变，而位置是在字体到位前测量的：
    // 字体就绪后再收敛一次，消除冷启动「框压在行上」的竞态
    document.fonts?.ready?.then(() => applyVisibilityState()).catch((e) => {
        console.error('[Show] fonts ready hook failed:', e)
    })

    // 确保当前连接状态的颜色被正确应用
    if (wsConnected !== undefined) {
        updateUIColorsForConnectionStatus(wsConnected);
    }

}

// 服务端决策在启动预算内不可达、且没有缓存可回落时，窗口保持隐藏（stay）：
// 没有真实数据时窗口不该出现（历史缺陷：露出 HTML 占位「加载中」，或透明窗口完全看不见）。
// 不能用「首次请求失败」或 isOffline 之类的信号：那些发生时重试仍在排队；
// 有缓存的情况由主进程用缓存里的服务端决策揭示（loadScheduleFromCache），无需这里的兜底。
ipcRenderer.on('scheduleUnavailable', () => {
    console.log('[Startup] Cloud decision unavailable, staying hidden. hasConfigFromCloud =', hasConfigFromCloud)
})

globalThis.addEventListener('DOMContentLoaded', () => {
    initDomAndStart().then(() => {
        if (pendingNewConfig) {
            const pending = pendingNewConfig
            pendingNewConfig = null
            applyNewConfig(pending)
        }
        if (pendingShow && root) {
            pendingShow = false
            revealMainWindow()
        }
    }).catch(() => {
    })
})

let pendingShow = false
// DOM 引用在 initDomAndStart 里绑定（root 最后绑定），云端配置可能早于它送达（启动竞速）：
// 此时直接应用会在 root.style 上抛错，而 hasConfigFromCloud 已置真，配置既不生效、
// 也不会再走兜底显示，因此先暂存到 DOM 就绪后再应用
let pendingNewConfig = null

// 可见状态（上课隐藏/始终缩小/上课倒计时）最终由 setCountdownerContent 决定：
// 揭示窗口、配置生效后都必须立刻收敛到终态，否则中间态会先画出来，
// 下一秒的 tick 再把它藏掉——表现为启动时"闪一下又消失"。
// 注意：setCountdownerContent 会把倒计时框重新显示出来，必须紧跟 setCountdownerPosition
// 重算坐标。只有它写 left/top，而 tick 只在日程变化时才重算（renderer.js tick），
// 少了这一步就会把框显示在上一次测量出的旧坐标上（例如行容器隐藏时量到的 0 偏移），
// 表现为倒计时框压在日程行上
function applyVisibilityState() {
    try {
        setCountdownerContent()
        setCountdownerPosition()
    } catch (e) {
        console.error('[Show] Failed to apply visibility state:', e)
    }
}

// 是否已经把课表渲染进 DOM（HTML 里的占位「加载中/Loading」是否已被替换）
let hasRenderedSchedule = false

// 揭示前必须保证课表已渲染，否则窗口会把 HTML 占位内容当数据展示给用户
// （历史缺陷：云端还没响应就显示「加载中」）
function ensureScheduleRendered() {
    if (hasRenderedSchedule) return
    scheduleData = getScheduleData()
    setScheduleClass()
    setSidebar()
    // 只有整段渲染都成功才算渲染完成：中途抛错时必须保持为假，
    // 否则后续揭示会跳过渲染，把占位内容当数据展示
    hasRenderedSchedule = true
}

// 揭示即终态
function revealMainWindow() {
    if (!root) {
        pendingShow = true
        return
    }
    ensureScheduleRendered()
    root.style.display = 'block'
    // 结束横幅要按课表原宽度撑开，而宽度只有在元素已布局时才量得准。
    // 配置可能在窗口揭示前就到达（display:none 时 offsetWidth 恒为 0），
    // 那一次会漏设 min-width，故揭示后补绘一次
    if (endBannerActive) setScheduleClass()
    applyVisibilityState()
}

ipcRenderer.on('showMainWindow', () => {
    console.log('[Show] display change')
    revealMainWindow()
})

function setScheduleDialog() {
    ipcRenderer.send('dialog', {
        reply: 'getSelectedClassIndex',
        options: {
            title: '更改课表',
            message: `请选择你要更改的课程序号`,
            buttons: scheduleData.scheduleArray.map((value, index) => {
                return `第 ${index + 1} 节: ${formatFullName(scheduleConfig.subject_name[value])}`
            }),
            cancelId: -1,
            defaultId: scheduleData.currentHighlight.index
        }
    })
}

ipcRenderer.on('getSelectedClassIndex', (e, arg) => {
    if (arg.index === -1) return
    let classes = Object.keys(scheduleConfig.subject_name).sort((a,b)=>a.localeCompare(b));
    ipcRenderer.send('dialog', {
        reply: 'getSelectedChangingClass',
        index: arg.index,
        classes: classes,
        options: {
            title: '更改课表',
            message: `将 第 ${arg.index + 1} 节 ${formatFullName(scheduleConfig.subject_name[scheduleData.scheduleArray[arg.index]])} 更改为:`,
            buttons: classes.map((value) => {
                return formatFullName(scheduleConfig.subject_name[value])
            }),
            cancelId: -1,
        }
    })
})

ipcRenderer.on('getSelectedChangingClass', (e, arg) => {
    if (arg.index === -1) return
    let index = arg.arg.index;
    let selectedClass = arg.arg.classes[arg.index];
    // 按天生效：只记录当日临时调课，跨天后自动恢复云端配置
    setLessonOverride(index, selectedClass);
    tick(true)
})

ipcRenderer.on('openSettingDialog', () => {
    setScheduleDialog()
})

document.addEventListener("click", function (event) {
    if (event?.target?.classList?.contains('options')) {
        ipcRenderer.send('pop')
    }
});

ipcRenderer.on('setWeekIndex', (e, arg) => {
    scheduleConfig = structuredClone(_scheduleConfig)
    weekIndex = arg
    localStorage.setItem('weekIndex', weekIndex.toString())
})

ipcRenderer.on('getWeekIndex', () => {
    let index = localStorage.getItem('weekIndex');
    ipcRenderer.send('getWeekIndex', index === null ? 0 : Number(index))
})

ipcRenderer.on('getTimeOffset', () => {
    let offset = localStorage.getItem('timeOffset');
    ipcRenderer.send('getTimeOffset', offset === null ? 0 : Number(offset))
})

ipcRenderer.on('setTimeOffset', (e, arg) => {
    timeOffset = arg
    localStorage.setItem('timeOffset', arg.toString())
})

// 调试矫正：发送当前课表数据给主进程
ipcRenderer.on('getScheduleForDebugCalibration', () => {
    const dayOfWeek = getCurrentEditedDay(getCurrentEditedDate());
    const dailyClass = scheduleConfig.daily_class?.[dayOfWeek];
    if (!dailyClass) {
        ipcRenderer.send('debugCalibrationData', { classes: [], timetable: {}, subjectNames: {} });
        return;
    }

    const timetableKey = dailyClass.timetable;
    const timetable = scheduleConfig.timetable?.[timetableKey] || {};

    // 获取当前周的课程列表
    const weekNumber = weekIndex;
    const classes = dailyClass.classList?.map(subject => {
        if (Array.isArray(subject)) {
            return subject[weekNumber] || subject[0];
        }
        return subject;
    }) || [];

    ipcRenderer.send('debugCalibrationData', {
        classes,
        timetable,
        subjectNames: scheduleConfig.subject_name || {}
    });
})

ipcRenderer.on('fromCloud', () => {
    ipcRenderer.send('fromCloud')
})

ipcRenderer.on('setClass', () => {
    ipcRenderer.send('setClass')
})

ipcRenderer.on('setCloudUrl', (e, arg) => {
    localStorage.setItem('server', arg.toString())
})

ipcRenderer.on('setCloudClass', (e, arg) => {
    localStorage.setItem('class', arg.toString())
})

ipcRenderer.on('setCloudSec', (e, arg) => {
    // 渲染层仅记录标志，具体生效由主进程维护
    isSecureConnection = !!arg
    console.log('[Renderer] setCloudSec =', isSecureConnection)
})

// 小函数：温度与天气状态更新
function applyTemperature(arg){
    if (!temperature || !weather) return; // DOM 未就绪时跳过，避免警告
    const rawTemp = Number(arg['temp'])
    // 应用调试输入偏移值
    const offset = Number(scheduleConfig.debug_input_value || '0')
    const t = isNaN(rawTemp) ? NaN : (rawTemp + offset)
    temperature.innerText = (isNaN(t) ? '-' : t) + "℃"
    if (!isNaN(t)) {
        const cfg = scheduleConfig.temperature_colors
        if (cfg && cfg.stops && cfg.stops.length > 0) {
            if (cfg.use_gradient) {
                // 渐变模式：在相邻端点间线性插值（函数在 Task 7 中实现）
                if (typeof interpolateGradientColor === 'function') {
                    temperature.style.color = interpolateGradientColor(t, cfg.stops)
                } else {
                    // 回退到离散模式
                    for (const stop of cfg.stops) {
                        if (t < stop.temp) {
                            temperature.style.color = stop.color
                            break
                        }
                    }
                }
            } else {
                // 离散模式：遍历 stops，找首个 t < stop.temp 的端点，使用其颜色
                let matched = false
                for (const stop of cfg.stops) {
                    if (t < stop.temp) {
                        temperature.style.color = stop.color
                        matched = true
                        break
                    }
                }
                // 如果所有 stops 都不满足（t >= 所有 stop.temp），使用最后一个 stop 的颜色
                if (!matched && cfg.stops.length > 0) {
                    temperature.style.color = cfg.stops[cfg.stops.length - 1].color
                }
            }
        } else {
            // 配置不存在时的回退行为（保持原硬编码逻辑）
            if (t < 24) temperature.style.color = "#66CCFF"
            else if (t <= 26) temperature.style.color = "#5FBC21"
            else temperature.style.color = "#EE0000"
        }
    }
    weather.innerText = String(arg['weat'] ?? '')
}

// 颜色插值辅助：在两个 hex 颜色间按比例线性插值（RGB 空间）
function lerpColor(c1, c2, ratio) {
    const r1 = parseInt(c1.slice(1, 3), 16)
    const g1 = parseInt(c1.slice(3, 5), 16)
    const b1 = parseInt(c1.slice(5, 7), 16)
    const r2 = parseInt(c2.slice(1, 3), 16)
    const g2 = parseInt(c2.slice(3, 5), 16)
    const b2 = parseInt(c2.slice(5, 7), 16)
    const r = Math.round(r1 + (r2 - r1) * ratio)
    const g = Math.round(g1 + (g2 - g1) * ratio)
    const b = Math.round(b1 + (b2 - b1) * ratio)
    return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')
}

// 渐变颜色插值：根据温度在温度-颜色端点间插值（与离散模式使用相同区间匹配逻辑）
function interpolateGradientColor(t, stops) {
    const sorted = [...stops].sort((a, b) => a.temp - b.temp)
    if (sorted.length === 0) return '#000000'
    if (sorted.length === 1) return sorted[0].color

    // 与离散模式相同的匹配逻辑：找到第一个 t < stop.temp 的端点
    let matchedIndex = -1
    for (let i = 0; i < sorted.length; i++) {
        if (t < sorted[i].temp) {
            matchedIndex = i
            break
        }
    }

    // 超出所有端点范围，使用最后一个端点的颜色
    if (matchedIndex === -1) return sorted[sorted.length - 1].color
    // 低于第一个端点，使用第一个端点的颜色
    if (matchedIndex === 0) return sorted[0].color

    // t 落在区间 [sorted[matchedIndex-1].temp, sorted[matchedIndex].temp)
    // 离散模式会使用 sorted[matchedIndex].color
    // 渐变模式：在两相邻端点间插值，使用非线性曲线让颜色更快趋近匹配区间的颜色
    const prevStop = sorted[matchedIndex - 1]
    const currStop = sorted[matchedIndex]
    const rangeWidth = currStop.temp - prevStop.temp
    const distFromLower = t - prevStop.temp
    const linearRatio = distFromLower / rangeWidth
    // 指数 < 1 使颜色在区间前半段快速趋近目标色（如 30~35°C 区间内 31°C 已明显偏橙）
    const ratio = Math.pow(linearRatio, 0.35)
    return lerpColor(prevStop.color, currStop.color, ratio)
}

// 辅助：标准化字符串
function normalizeStr(x){
    return (typeof x === 'string') ? x.trim() : ''
}
// 辅助：键名是否看起来是预警字段
function looksWarnKey(key, useBrief){
    const kl = String(key || '').toLowerCase()
    const hasWarn = kl.includes('warn') || kl.includes('alert')
    if (!hasWarn) return false
    return useBrief ? kl.includes('brief') : true
}

// 小函数：选择天气预警文本
function pickWeatherWarn(data, useBrief){
    if (!data) return ''
    const direct = normalizeStr(useBrief ? data['brief_warn'] : '') || normalizeStr(data.warn)
    if (direct) return direct
    let best = ''
    for (const [k, v] of Object.entries(data)){
        if (!looksWarnKey(k, useBrief)) continue
        const vv = normalizeStr(v)
        if (vv && vv.length > best.length) best = vv
    }
    return best
}

// 根据最近一次天气数据与当前配置，立即重算并应用预警文本（不等待下一次天气推送）
function recomputeWeatherWarnFromLast() {
    if (!lastWeatherPayload) return false;
    const useBrief = !!scheduleConfig.weather_alert_brief;
    weatherWarn = pickWeatherWarn(lastWeatherPayload, useBrief);
    weatherWarnTs = Date.now();
    return true;
}

function applyNewConfig(arg) {
    // 配置下发不走 tick：在飞的提示序列必须在这里作废，
    // 否则它结束时会写回按旧配置播出的常驻文案
    cancelPreviewPromptSequence()
    // 云端下发的配置仅在当前会话生效，不写入本地用户配置
    // 保留本地调试输入值，避免被云端配置覆盖
    if (arg && !('debug_input_value' in arg)) {
        arg.debug_input_value = scheduleConfig.debug_input_value
    }
    scheduleConfig = arg
    const defaultCss2 = {
        '--center-font-size': '30px',
        '--corner-font-size': '14px',
        '--countdown-font-size': '28px',
        '--global-border-radius': '16px',
        '--global-bg-opacity': '0.3',
        '--container-bg-padding': '8px 14px',
        '--countdown-bg-padding': '5px 12px',
        '--container-space': '16px',
        '--top-space': '16px',
        '--main-horizontal-space': '8px',
        '--divider-width': '2px',
        '--divider-margin': '6px',
        '--triangle-size': '16px',
        '--sub-font-size': '20px',
        '--banner-height': '30px',
    }
    const mergedCss2 = { ...defaultCss2, ...(scheduleConfig.css_style || {}) }
    for (const key in mergedCss2) {
        root.style.setProperty(key, mergedCss2[key])
    }
    scheduleData = rebuildScheduleData();
    setScheduleClass()
    setSidebar()
    hasRenderedSchedule = true
    // 配置变化也需应用覆盖规则
    // 若开启预警覆盖并切换了简略/详细模式，立即基于最近一次天气数据重算，避免等待下一次天气刷新
    if (scheduleConfig.weather_alert_override) {
        const ok = recomputeWeatherWarnFromLast();
        if (!ok) {
            // 无天气缓存时保持静默，不在配置变化时主动触发天气请求
        }
    }
    setBanner();
    // 配置可能晚于窗口揭示到达（异步）：立即按新配置收敛可见状态
    if (root?.style.display === 'block') {
        applyVisibilityState()
    }
}

ipcRenderer.on('newConfig', (e, arg) => {
    // 收到云端（或离线缓存）配置后，兜底显示逻辑不再需要介入
    hasConfigFromCloud = true
    // root 为空说明 DOM 尚未就绪：直接应用会在 root.style 上抛错，让整份配置丢失
    if (!root) {
        pendingNewConfig = arg
        return
    }
    // DOM 已就绪即由本次调用接管，清掉可能残留的暂存，不依赖 DOMContentLoaded 的清理顺序
    pendingNewConfig = null
    applyNewConfig(arg)
})

ipcRenderer.on('ClassCountdown', (e, arg) => {
    isClassCountdown = arg
    tick(true)
})

ipcRenderer.on('ClassHidden', (e, arg) => {
    isClassHidden = arg
    tick(true)
})

// 自动任务下发结束横幅文案：空串表示不覆盖，回落到 client_config 里的静态文案
ipcRenderer.on('EndBanner', (e, arg) => {
    endBannerTextOverride = typeof arg === 'string' && arg.trim() !== '' ? arg : null
    tick(true)
})

ipcRenderer.on('AlwaysMinimized', (e, arg) => {
    isAlwaysMinimized = arg
    tick(true)
})

// 上课时缩小态倒计时的位置（屏幕中间 / 左边 / 右边）
ipcRenderer.on('ClassMinifiedPosition', (e, arg) => {
    miniCountdownPosition = arg === 'left' || arg === 'right' ? arg : 'center'
    applyMiniCountdownPosition()
})

ipcRenderer.on('setDayOffset', () => {
    ipcRenderer.send('dialog', {
        reply: 'getDayOffset',
        options: {
            title: '切换日程',
            message: `将今日使用课表日程设置为本周的星期几：`,
            buttons: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '重置至当前日期'],
            cancelId: -1,
        }
    })
})

ipcRenderer.on('getDayOffset', (e, arg) => {
    if (arg.index === -1) return
    if (arg.index <= 6) {
        localStorage.setItem('dayOffset', arg.index.toString())
        localStorage.setItem('setDayOffsetLastDay', new Date().getDay().toString())
        // noinspection JSUndeclaredVariable
        dayOffset = arg.index
        // noinspection JSUndeclaredVariable
        setDayOffsetLastDay = new Date().getDay()
        return
    }
    localStorage.setItem('dayOffset', '-1')
    localStorage.setItem('setDayOffsetLastDay', '-1')
    dayOffset = -1
    setDayOffsetLastDay = -1
})

ipcRenderer.on('setWeather', (e, arg) => {
    applyTemperature(arg)

    const useBrief = !!scheduleConfig.weather_alert_brief;
    const candidate = pickWeatherWarn(arg, useBrief)

    // 记录最近一次天气原始数据，供配置切换时立即重算
    lastWeatherPayload = arg

    const ts = Date.now();
    if (ts >= weatherWarnTs) {
        weatherWarnTs = ts;
        weatherWarn = candidate;
        console.log('[Weather] ts=', ts, 'briefMode=', useBrief, 'warn=', weatherWarn, 'override=', !!scheduleConfig.weather_alert_override);
        setBanner();
    } else {
        console.log('[Weather] drop outdated ts=', ts, 'currentTs=', weatherWarnTs, 'candidate=', candidate);
    }
})

ipcRenderer.on('debugInputChanged', (e, value) => {
    scheduleConfig.debug_input_value = value
    // 如果有缓存的天气数据，立即重新渲染温度颜色
    if (lastWeatherPayload) {
        applyTemperature(lastWeatherPayload)
    }
})

ipcRenderer.on('updateWeather', () => {
    ipcRenderer.send('getWeather', false)
})



// WebSocket连接状态处理


let wsConnected = true; // 默认为连接状态





ipcRenderer.on('ws-status', (e, arg) => {
    const wasConnected = wsConnected;
    wsConnected = arg.connected;

    // 检查是否强制保持绿色显示
    const forceGreen = arg.forceGreen || false;

    // 设置全局标志，表示 WebSocket 已被禁用并应保持绿色显示
    globalThis.websocketDisabled = forceGreen;

    console.log('[Renderer] WebSocket status changed:', wsConnected, 'forceGreen:', forceGreen, 'websocketDisabled:', globalThis.websocketDisabled);

    // 如果是连接状态变化，更新UI状态
    if (wasConnected !== wsConnected || forceGreen) {
        if (wsConnected || forceGreen) {
            // 连接恢复或强制绿色，更新UI颜色为绿色
            console.log('[Renderer] WebSocket reconnected or forceGreen, updating UI to show connected state');
            updateUIColorsForConnectionStatus(true);
        } else {
            // 连接断开，更新UI颜色为橙色
            console.log('[Renderer] WebSocket disconnected, updating UI to show warning state');
            updateUIColorsForConnectionStatus(false);
        }
    }
});

// 根据连接状态更新UI颜色
function updateUIColorsForConnectionStatus(connected) {
    // 检查是否应强制显示为绿色
    const shouldForceGreen = globalThis.websocketDisabled || false;
    console.log('[Renderer] Updating UI colors for connection status:', connected, 'forceGreen:', shouldForceGreen);

    if (currentFullName && scheduleData?.currentHighlight?.type) {
        if (scheduleData.currentHighlight.type === 'current') {
            if (shouldForceGreen) {
                // 如果强制绿色，总是显示绿色
                currentFullName.style.color = 'rgba(0, 255, 10, 1)';
                console.log('[Renderer] Set currentFullName color to green (forced)');
            } else {
                // 根据连接状态设置颜色：连接时为绿色，断开时为橙色
                currentFullName.style.color = connected ? 'rgba(0, 255, 10, 1)' : 'rgba(255, 165, 0, 1)';
                console.log('[Renderer] Set currentFullName color to', connected ? 'green' : 'orange');
            }
        } else {
            currentFullName.style.color = 'rgba(255, 255, 5, 1)'; // 非当前课程保持黄色
        }
    } else {
        console.log('[Renderer] currentFullName or scheduleData not ready, deferring color update');
    }

    // 更新课表高亮颜色
    updateClassHighlightColors(connected, shouldForceGreen);
}

// 更新miniCountdown中的currentClass颜色
function updateMiniCountdownColor(connected) {
    // 检查是否应强制显示为绿色
    const shouldForceGreen = globalThis.websocketDisabled || false;
    const effectiveConnected = shouldForceGreen ? true : connected;

    if (miniCountdown && miniCountdown.style.display !== 'none') {
        const currentClassElement = miniCountdown.querySelector('.currentClass');
        if (currentClassElement) {
            currentClassElement.style.color = effectiveConnected ? 'rgba(0, 255, 10, 1)' : 'rgba(255, 165, 0, 1)';
            console.log('[Renderer] Updated miniCountdown currentClass color to', effectiveConnected ? 'green' : 'orange');
        }
    }
}

// 更新课表高亮颜色
function updateClassHighlightColors(connected, forceGreen = false) {
    // 检查是否应强制显示为绿色
    const shouldForceGreen = forceGreen || globalThis.websocketDisabled || false;
    const effectiveConnected = shouldForceGreen ? true : connected;

    console.log('[Renderer] Updating highlighted element color for connection status:', connected, 'forceGreen:', forceGreen, 'effectiveConnected:', effectiveConnected);

    const highlightedElement = document.getElementById('highlighted');
    if (!highlightedElement) {
        console.log('[Renderer] No highlighted element found, cannot update class colors');
        return;
    }

    if (highlightedElement.classList.contains('current')) {
        highlightedElement.style.color = effectiveConnected ? 'rgba(0, 255, 10, 1)' : 'rgba(255, 165, 0, 1)';
        console.log('[Renderer] Set current class color to', effectiveConnected ? 'green' : 'orange');
    } else if (highlightedElement.classList.contains('upcoming')) {
        // 对于即将到来的课程，根据连接状态设置颜色和动画
        if (effectiveConnected) {
            // 移除disconnected类以使用绿色闪烁动画
            highlightedElement.classList.remove('disconnected');
            highlightedElement.style.color = 'rgba(0, 255, 10, 1)';
            // 重新启动动画
            highlightedElement.classList.remove('upcoming');
            highlightedElement.classList.add('upcoming');
            console.log('[Renderer] Set upcoming class to connected state with green animation');
        } else {
            // 添加disconnected类以使用橙色闪烁动画
            highlightedElement.classList.add('disconnected');
            highlightedElement.style.color = 'rgba(255, 165, 0, 1)';
            console.log('[Renderer] Set upcoming class to disconnected state with orange animation');
        }
    }

    // 同时更新miniCountdown的颜色
    updateMiniCountdownColor(effectiveConnected);
}

// 更新ToolTip显示连接状态

// 处理从主进程发送的tray状态更新事件
ipcRenderer.on('update-tray-status', (e, arg) => {
    // 将状态信息转发回主进程以更新tray tooltip
    console.log('[Renderer] Tray status update received:', arg);
    ipcRenderer.send('update-tray-status', arg);
});
// 辅助：确保 banner 高度可见
function ensureBannerHeight(){
    if (!root) return; // 未初始化时跳过
    const configuredBannerH = scheduleConfig?.css_style?.['--banner-height'];
    const currentH = getComputedStyle(document.documentElement).getPropertyValue('--banner-height').trim();
    const desiredH = (configuredBannerH || defaultBannerHeight || '32px');
    if (!currentH || currentH === '0' || currentH === '0px') {
        root.style.setProperty('--banner-height', desiredH);
    }
}

function resetMarqueeTrack(){
    if (!bannerText) return;
    if (bannerText._track && bannerText.contains(bannerText._track)) {
        bannerText._track.remove()
    }
    bannerText._track = null;
}

function showBanner(text){
    if (!banner || !bannerText) return;
    banner.style.display = 'flex';
    ensureBannerHeight();
    resetMarqueeTrack();
    if (typeof bannerText.stop === 'function') bannerText.stop();
    if (typeof bannerText.start === 'function') bannerText.start();
    console.log('[Banner] show override=', !!scheduleConfig.weather_alert_override, 'text=', text, 'height=', getComputedStyle(document.documentElement).getPropertyValue('--banner-height'));
}

function hideBanner(){
    if (!banner || !bannerText || !root) return;
    banner.style.display = 'none';
    if (typeof bannerText.stop === 'function') bannerText.stop();
    root.style.setProperty('--banner-height', 0);
    console.log('[Banner] hide override=', !!scheduleConfig.weather_alert_override, 'text empty');
}

// 统一控制 banner 文本与动画（天气预警覆盖）
function setBanner() {
    // DOM 未就绪则跳过，避免在初始化前触发动画 API
    if (!bannerText || !banner || !root) return;

    const override = !!scheduleConfig.weather_alert_override;
    const text = override ? (weatherWarn || '') : (scheduleConfig.banner_text || '');

    if (text && text !== bannerText.innerText) {
        bannerText.innerText = text;
    }

    if (text) {
        showBanner(text)
    } else {
        hideBanner()
    }
}

// 离线状态不再在窗口内画标志（原 #offlineIndicator 已移除），
// 统一由主进程写进托盘图标的悬停提示，见 main.js 的 offlineTraySuffix()
