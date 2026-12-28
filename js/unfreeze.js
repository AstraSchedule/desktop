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
const VOLUME_MAX = 0.5;  // 解冻前播放上限（50%）
const ORIGINAL_VOLUME = 1; // 解冻完成后恢复原声

let startLayer = null;
let animationFrame = null;
const LEAD_IN_MS = 10_000;
const LEAD_IN_VOLUME = 0.05;
const LEAD_IN_CUTOFF_HZ = 900;
const FADE_IN_MS = 60_000;
let leadInStarted = false;
let lowpass = null;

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

function getUnfreezeProgress(now = Date.now()) {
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

function updateCountdown(remaining, progress) {
    const countdownEl = document.getElementById('countdown');

    if (!countdownEl) return;

    if (remaining <= 0) {
        countdownEl.style.display = 'none';
        return;
    }

    const days = Math.floor(remaining / (1000 * 60 * 60 * 24));
    const hours = Math.floor((remaining % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((remaining % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((remaining % (1000 * 60)) / 1000);

    const progressPercent = Math.floor(progress * 100);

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

// 每个媒体元素只能绑定一次 Web Audio 音源。渐强期间只调截止频率，不重启播放器。
function setMuffled(enabled) {
    if (enabled && !lowpass && window.AudioContext) {
        try {
            const context = new window.AudioContext();
            const filter = context.createBiquadFilter();
            filter.type = 'lowpass';
            filter.connect(context.destination);
            context.createMediaElementSource(audio).connect(filter);
            lowpass = filter;
        } catch (err) {
            console.warn('[Unfreeze] Lowpass unavailable:', err);
        }
    }
    if (lowpass) {
        lowpass.frequency.value = enabled ? LEAD_IN_CUTOFF_HZ : lowpass.context.sampleRate / 2;
    }
}

function startLeadIn() {
    if (leadInStarted || document.hidden || shouldDisableClick() || (busyHideEnabled && isBusyNow)) return;
    leadInStarted = true;
    audio.volume = LEAD_IN_VOLUME;
    setMuffled(true);
    if (!isPlaying) toggleAudio();
}

// 归零前保持固定预播音效。归零后按实际经过时间缓入缓出，音量和频率按比例变化。
function fadeToOriginal() {
    const elapsed = Date.now() - parseTime(UNFREEZE_END_TIME);
    if (!isPlaying || elapsed >= FADE_IN_MS) {
        setMuffled(false);
        audio.volume = ORIGINAL_VOLUME;
        animationFrame = null;
        return;
    }

    const t = Math.max(0, elapsed / FADE_IN_MS);
    const mix = t * t * (3 - 2 * t);
    audio.volume = LEAD_IN_VOLUME * (ORIGINAL_VOLUME / LEAD_IN_VOLUME) ** mix;
    if (lowpass) {
        const nyquist = lowpass.context.sampleRate / 2;
        lowpass.frequency.value = LEAD_IN_CUTOFF_HZ * (nyquist / LEAD_IN_CUTOFF_HZ) ** mix;
    }
    animationFrame = requestAnimationFrame(fadeToOriginal);
}

function updateAnimation() {
    const now = Date.now();
    const remaining = parseTime(UNFREEZE_END_TIME) - now;
    const progress = getUnfreezeProgress(now);

    // 从上到下逐渐隐藏 start 层：clip-path inset(0) -> inset(100%)
    startLayer.style.clipPath = 'inset(' + (progress * 100) + '% 0 0 0)';
    updateCountdown(remaining, progress);

    if (remaining <= 0) {
        audio.loop = false;
        animationFrame = null;
        if (leadInStarted && isPlaying) fadeToOriginal();
        else if (isPlaying) pauseAudio();
        return;
    }
    if (remaining <= LEAD_IN_MS) {
        startLeadIn();
    } else if (isPlaying) {
        audio.volume = VOLUME_MIN + (VOLUME_MAX - VOLUME_MIN) * progress;
    }

    animationFrame = requestAnimationFrame(updateAnimation);
}

function initAudio() {
    audio = new Audio('audio/恭喜发财.mp3');
    audio.loop = true;
    audio.volume = VOLUME_MIN;
    audio.onended = () => { isPlaying = false; };
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && leadInStarted) pauseAudio();
    });
}

function toggleAudio() {
    if (!audio) return;
    if (isPlaying) {
        audio.pause();
        isPlaying = false;
        console.log('[Unfreeze] Audio paused');
    } else {
        if (lowpass?.context.state === 'suspended') {
            lowpass.context.resume().catch((err) => console.warn('[Unfreeze] Resume failed:', err));
        }
        isPlaying = true;
        audio.play().catch((err) => {
            if (audio.paused) isPlaying = false;
            console.warn('[Unfreeze] Audio play failed:', err?.message || err);
        });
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
        pauseAudio();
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

    updateAnimation();

    lastClassStatusType = classStatus.type;
    console.log('[Unfreeze] Animation started');
    console.log('[Unfreeze] Start time:', UNFREEZE_START_TIME);
    console.log('[Unfreeze] End time:', UNFREEZE_END_TIME);
}

// 监听调试选项下发的时间配置：重置状态并按新时间窗重算
ipcRenderer.on('unfreeze-config', (e, config) => {
    if (!config?.startTime || !config?.endTime) return;
    UNFREEZE_START_TIME = normalizeTime(config.startTime, DEFAULT_UNFREEZE_START_TIME);
    const endTime = normalizeTime(config.endTime, DEFAULT_UNFREEZE_END_TIME);
    if (endTime !== UNFREEZE_END_TIME) {
        // 改期不是自然归零：取消旧的自动播放，已过期的时间不补播。
        if (leadInStarted || parseTime(endTime) <= Date.now()) pauseAudio();
        leadInStarted = false;
        setMuffled(false);
        audio.loop = true;
        UNFREEZE_END_TIME = endTime;
    }
    if (animationFrame !== null) cancelAnimationFrame(animationFrame);
    const countdownEl = document.getElementById('countdown');
    if (countdownEl) countdownEl.style.display = '';
    updateAnimation();
    console.log('[Unfreeze] Config applied:', UNFREEZE_START_TIME, '->', UNFREEZE_END_TIME);
});

globalThis.addEventListener('DOMContentLoaded', init);
