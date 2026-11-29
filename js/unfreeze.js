// 刘德华解冻动画（元旦彩蛋）
// 通过 preload 暴露的 window.astraIPC 接收课程状态，不直接 require('electron')
const ipcRenderer = window.astraIPC;

// 默认时间窗；调试选项（托盘）设置后会通过 IPC 覆盖，并持久化在 electron-store
const DEFAULT_UNFREEZE_START_TIME = '2026-12-01 00:00:00';
const DEFAULT_UNFREEZE_END_TIME = '2026-12-31 13:00:00';
let UNFREEZE_START_TIME = DEFAULT_UNFREEZE_START_TIME;
let UNFREEZE_END_TIME = DEFAULT_UNFREEZE_END_TIME;

// 音量配置
const VOLUME_MIN = 0;    // 最小音量（0%）
const VOLUME_MAX = 0.5;  // 最大音量（50%）

let startLayer = null;
let animationFrame = null;
let hasUnfreezeCompleted = false;

// 音频播放相关
let audio = null;
let isPlaying = false;

// 课程状态相关
let classStatus = {
    type: null,
    fullName: null
};
let lastClassStatusType = null;

// 忙时隐藏：上课中或距上课不足 2 分钟时把页面内容 display:none。
// 只改页面内容，不隐藏/关闭窗口——窗口层级一旦变化，置底顺序就回不去了。
let busyHideEnabled = false;
let isBusyNow = false;

function parseTime(timeString) {
    return new Date(timeString).getTime();
}

// 下发的持久化时间若损坏（旧配置/手工改坏），回退到默认值，避免 NaN 进度与倒计时
function normalizeTime(value, fallback) {
    const ms = parseTime(value);
    return Number.isNaN(ms) ? fallback : value;
}

// 按「开关 + 忙时」决定内容是否显示；只动 display，不碰窗口
function applyBusyVisibility() {
    document.body.style.display = busyHideEnabled && isBusyNow ? 'none' : '';
}

// 正在上课（且不是元旦相关课程）时禁止点击播放
function shouldDisableClick() {
    return classStatus.type === 'current' && classStatus.fullName && !classStatus.fullName.includes('元旦');
}

function pauseAudio() {
    if (audio && isPlaying) {
        audio.pause();
        audio.currentTime = 0;
        isPlaying = false;
        console.log('[Unfreeze] Audio paused');
    }
}

// 监听课程状态变化：从课间进入上课时暂停播放
ipcRenderer.on('class-status-changed', (e, arg) => {
    if (!arg) return;
    const oldType = lastClassStatusType;
    classStatus.type = arg.type;
    classStatus.fullName = arg.fullName;
    lastClassStatusType = arg.type;

    if (oldType !== 'current' && arg.type === 'current') {
        pauseAudio();
    }

    isBusyNow = !!arg.busy;
    // 隐藏时若还在放《恭喜发财》，声音会先于画面上线，必须一起停
    if (busyHideEnabled && isBusyNow) pauseAudio();
    applyBusyVisibility();
});

// 调试选项「忙时隐藏」开关下发
ipcRenderer.on('unfreeze-busy-hide', (e, enabled) => {
    busyHideEnabled = !!enabled;
    if (busyHideEnabled && isBusyNow) pauseAudio();
    applyBusyVisibility();
});

function getUnfreezeProgress() {
    const now = Date.now();
    const startTime = parseTime(UNFREEZE_START_TIME);
    const endTime = parseTime(UNFREEZE_END_TIME);

    if (now < startTime) {
        return 0; // 还没开始，完全显示 start
    } else if (now >= endTime) {
        return 1; // 已结束，完全隐藏 start
    } else {
        return (now - startTime) / (endTime - startTime);
    }
}

function updateCountdown() {
    const now = Date.now();
    const endTime = parseTime(UNFREEZE_END_TIME);
    const countdownEl = document.getElementById('countdown');

    if (!countdownEl) return;

    const remaining = endTime - now;
    if (remaining <= 0) {
        countdownEl.style.display = 'none';
        return;
    }

    const days = Math.floor(remaining / (1000 * 60 * 60 * 24));
    const hours = Math.floor((remaining % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((remaining % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((remaining % (1000 * 60)) / 1000);

    const progressPercent = Math.floor(getUnfreezeProgress() * 100);

    let timeText = '';
    if (days > 0) {
        timeText = days + '天' + hours + '时' + minutes + '分';
    } else if (hours > 0) {
        timeText = hours + '时' + minutes + '分' + seconds + '秒';
    } else {
        timeText = minutes + '分' + seconds + '秒';
    }

    countdownEl.textContent = timeText + ' ' + progressPercent + '%';
}

function onUnfreezeComplete() {
    // 解冻完成：停在 end 图，隐藏倒计时，停止音频（video 版本已移除）
    console.log('[Unfreeze] Unfreeze complete');
    pauseAudio();
    const countdownEl = document.getElementById('countdown');
    if (countdownEl) countdownEl.style.display = 'none';
}

function updateAnimation() {
    const progress = getUnfreezeProgress();

    // 从上到下逐渐隐藏 start 层：clip-path inset(0) -> inset(100%)
    startLayer.style.clipPath = 'inset(' + (progress * 100) + '% 0 0 0)';
    updateCountdown();

    // 音量随解冻进度渐增
    if (audio && isPlaying && progress < 1) {
        audio.volume = VOLUME_MIN + (VOLUME_MAX - VOLUME_MIN) * progress;
    }

    if (progress >= 1 && !hasUnfreezeCompleted) {
        hasUnfreezeCompleted = true;
        onUnfreezeComplete();
    }

    animationFrame = requestAnimationFrame(updateAnimation);
}

function initAudio() {
    audio = new Audio('audio/恭喜发财.mp3');
    audio.loop = true;
    audio.volume = VOLUME_MIN;
}

function toggleAudio() {
    if (!audio) return;
    if (isPlaying) {
        audio.pause();
        isPlaying = false;
        console.log('[Unfreeze] Audio paused');
    } else {
        audio.play().catch((err) => console.warn('[Unfreeze] Audio play failed:', err?.message || err));
        isPlaying = true;
        console.log('[Unfreeze] Audio played');
    }
}

// 点击行为：解冻完成（100%）后打开视频链接，之前仍是播放/暂停《恭喜发财》。
// URL 固定在主进程，这里只发一个不带参数的 channel，避免渲染进程夹带任意地址。
function handleContainerClick() {
    if (shouldDisableClick()) {
        console.log('[Unfreeze] Click disabled due to class status');
        return;
    }
    if (getUnfreezeProgress() >= 1) {
        console.log('[Unfreeze] Unfreeze complete, opening video link');
        ipcRenderer.send('unfreeze-open-video');
        return;
    }
    toggleAudio();
}

function init() {
    startLayer = document.getElementById('startLayer');
    if (!startLayer) {
        console.error('[Unfreeze] startLayer not found');
        return;
    }

    initAudio();

    const container = document.querySelector('.container');
    if (container) {
        container.addEventListener('click', handleContainerClick);
        container.style.cursor = 'pointer';
    }

    // 启动时已过解冻时间：直接显示 end 图
    const progress = getUnfreezeProgress();
    if (progress >= 1) {
        hasUnfreezeCompleted = true;
        const countdownEl = document.getElementById('countdown');
        if (countdownEl) countdownEl.style.display = 'none';
        startLayer.style.clipPath = 'inset(100% 0 0 0)';
    } else {
        updateAnimation();
    }

    lastClassStatusType = classStatus.type;
    console.log('[Unfreeze] Animation started');
    console.log('[Unfreeze] Start time:', UNFREEZE_START_TIME);
    console.log('[Unfreeze] End time:', UNFREEZE_END_TIME);
}

// 监听调试选项下发的时间配置：重置状态并按新时间窗重算
ipcRenderer.on('unfreeze-config', (e, config) => {
    if (!config?.startTime || !config?.endTime) return;
    UNFREEZE_START_TIME = normalizeTime(config.startTime, DEFAULT_UNFREEZE_START_TIME);
    UNFREEZE_END_TIME = normalizeTime(config.endTime, DEFAULT_UNFREEZE_END_TIME);
    hasUnfreezeCompleted = false;
    if (animationFrame) cancelAnimationFrame(animationFrame);
    const countdownEl = document.getElementById('countdown');
    if (countdownEl) countdownEl.style.display = '';
    const progress = getUnfreezeProgress();
    if (progress >= 1) {
        hasUnfreezeCompleted = true;
        onUnfreezeComplete();
        startLayer.style.clipPath = 'inset(100% 0 0 0)';
    } else {
        startLayer.style.clipPath = 'inset(0% 0 0 0)';
        updateAnimation();
    }
    console.log('[Unfreeze] Config applied:', UNFREEZE_START_TIME, '->', UNFREEZE_END_TIME);
});

globalThis.addEventListener('DOMContentLoaded', init);
