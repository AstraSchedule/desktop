'use strict'

const path = require('node:path')
const fs = require('node:fs')
const {createTransferClient, uploadToStorage, downloadFromStorage} = require('./client')
const {sanitizeFileName, uniqueFileName, isHttpUrl} = require('./utils')

let ctx = null
let api = null
let win = null
let pollTimer = null
let polling = false
let ipcRegistered = false

const state = {
    device: null,
    session: null,
    participants: [],
    records: [],
    sending: null,
    downloading: null,
    error: null,
    pollError: null,
    lastReceived: null,
    busySend: false,
    processedIds: new Set(),
    failedDownloads: new Set()
}

function currentBaseUrl() {
    return ctx.getProtocols().agreement + '://' + ctx.getServer()
}

function init(options) {
    ctx = options
    api = createTransferClient({
        getBaseUrl: currentBaseUrl,
        userAgent: ctx.userAgent || ''
    })
    if (ipcRegistered) return
    ipcRegistered = true
    registerIpc()
}

function registerIpc() {
    ctx.ipcMain.handle('transfer:get-state', () => publicState())
    ctx.ipcMain.handle('transfer:new-session', async () => {
        try { await newSession() } catch (e) { state.error = '创建配对失败：' + e.message }
        pushState()
        return publicState()
    })
    ctx.ipcMain.handle('transfer:end-session', async () => {
        try { await endSession() } catch (e) { state.error = '结束配对失败：' + e.message }
        pushState()
        return publicState()
    })
    ctx.ipcMain.handle('transfer:send-files', async (_e, payload) => {
        await pickAndSend(payload?.receiverCode)
        return publicState()
    })
    ctx.ipcMain.handle('transfer:download', async (_e, payload) => {
        await manualDownload(payload?.itemId)
        return publicState()
    })
    ctx.ipcMain.handle('transfer:open-download-dir', async () => {
        const dir = getDownloadDir()
        try { fs.mkdirSync(dir, {recursive: true}) } catch { /* ignore */ }
        await ctx.shell.openPath(dir)
        return {ok: true, dir}
    })
}

function getDownloadDir() {
    try {
        return path.join(ctx.app.getPath('downloads'), 'AstraSchedule')
    } catch {
        return path.join(__dirname, '..', '..', 'downloads')
    }
}

function publicState() {
    return {
        device: state.device ? {code: state.device.code, name: state.device.name || ''} : null,
        session: state.session ? {
            id: state.session.id,
            code: state.session.code,
            expiresAt: state.session.expiresAt,
            joinUrl: state.session.joinUrl,
            qrDataUrl: state.session.qrDataUrl,
            active: !!state.session.active,
            ended: !!state.session.ended,
            host: state.session.host || null
        } : null,
        participants: state.participants.map((p) => ({code: p.code, name: p.name || '', lastSeenAt: p.lastSeenAt})),
        records: state.records,
        sending: state.sending,
        downloading: state.downloading,
        lastReceived: state.lastReceived,
        error: state.error || state.pollError,
        busySend: state.busySend,
        downloadDir: getDownloadDir()
    }
}

function pushState() {
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return
    win.webContents.send('transfer:state', publicState())
}

function ensureWindow() {
    if (win && !win.isDestroyed()) return win
    const created = new ctx.BrowserWindow({
        width: 840,
        height: 720,
        minWidth: 700,
        minHeight: 580,
        title: '文件传输',
        show: false,
        autoHideMenuBar: true,
        backgroundColor: '#f5f7fb',
        webPreferences: {
            preload: path.join(__dirname, '..', 'preload-transfer.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            backgroundThrottling: false
        }
    })
    win = created
    created.once('ready-to-show', () => {
        if (win && !win.isDestroyed()) win.show()
    })
    created.webContents.on('did-finish-load', () => pushState())
    created.on('closed', () => {
        stopPolling()
        const s = state.session
        const d = state.device
        if (s?.active && d) {
            api.endSession(d, s.id).catch(() => {})
        }
        state.session = null
        state.participants = []
        state.records = []
        sendRun++ // 作废进行中的发送，旧任务不再修改新窗口的进度与发送锁
        state.sending = null
        state.downloading = null
        state.lastReceived = null
        state.error = null
        state.pollError = null
        state.busySend = false
        state.processedIds.clear()
        state.failedDownloads.clear()
        win = null
    })
    created.loadFile(path.join(__dirname, '..', '..', 'transfer.html'))
    return created
}

// 服务器切换：丢弃旧服务器上的会话与记录，避免把旧状态展示成新服务器的数据
function resetForServerChange() {
    state.device = null
    state.session = null
    state.participants = []
    state.records = []
    state.processedIds.clear()
    state.failedDownloads.clear()
}

// 切换服务器会清空会话；窗口仍打开时在新服务器上自动建立配对，避免界面一直停在“正在准备”。
function scheduleSessionAfterServerChange() {
    setTimeout(() => {
        if (!win || win.isDestroyed() || state.session) return
        newSession().catch((e) => { state.error = '创建配对失败：' + e.message; pushState() })
    }, 0)
}

function clearStoredDevice() {
    try {
        if (typeof ctx.store.delete === 'function') ctx.store.delete('transferDevice')
        else ctx.store.set('transferDevice', undefined)
    } catch { /* ignore */ }
    state.device = null
}

async function ensureDevice(forceNew) {
    const baseUrl = currentBaseUrl()
    // 设备凭证只属于签发它的服务器：切换服务器后不把旧凭证发给新服务器
    let serverChanged = false
    if (state.device && state.device.baseUrl !== baseUrl) {
        resetForServerChange()
        serverChanged = true
    }
    if (!forceNew && state.device?.token) return state.device
    if (serverChanged) scheduleSessionAfterServerChange()
    if (!forceNew) {
        const saved = ctx.store.get('transferDevice')
        if (saved?.code && saved.token && saved.baseUrl === baseUrl) {
            try {
                const me = await api.getDevice(saved)
                const device = {code: me.code, token: saved.token, name: me.name || '', baseUrl}
                ctx.store.set('transferDevice', device)
                state.device = device
                return device
            } catch (e) {
                if (e.status !== 401 && e.status !== 403) throw e
                clearStoredDevice()
            }
        }
    }
    const reg = await api.registerDevice('教室电脑')
    const device = {code: reg.code, token: reg.token, name: reg.name || '', baseUrl}
    ctx.store.set('transferDevice', device)
    state.device = device
    return device
}

function startPolling() {
    if (pollTimer) return
    pollTimer = setInterval(() => { void pollNow() }, 3000)
    void pollNow()
}

function stopPolling() {
    if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
    }
}

async function refreshRecords(device) {
    const res = await api.listRecords(device, 'all')
    // 请求期间切换了服务器或重新注册：丢弃属于旧设备的结果，不覆盖新服务器的界面
    if (state.device !== device) return
    state.records = Array.isArray(res?.records) ? res.records : []
}

let creatingSession = null

function newSession() {
    if (!creatingSession) {
        creatingSession = doNewSession().finally(() => { creatingSession = null })
    }
    return creatingSession
}

async function doNewSession() {
    state.error = null
    state.pollError = null
    let device = await ensureDevice()
    if (state.session?.active) {
        try { await api.endSession(device, state.session.id) } catch { /* 旧会话失效不影响新建 */ }
    }
    let res
    try {
        res = await api.createSession(device)
    } catch (e) {
        if (e.status !== 401) throw e
        clearStoredDevice()
        device = await ensureDevice(true)
        res = await api.createSession(device)
    }
    state.session = {
        id: res.sessionId,
        code: res.code,
        expiresAt: res.expiresAt,
        joinUrl: res.joinUrl,
        qrDataUrl: res.qrDataUrl,
        active: true
    }
    state.participants = []
    state.processedIds.clear()
    state.failedDownloads.clear()
    state.lastReceived = null
    pushState()
    startPolling()
}

async function endSession() {
    const device = state.device
    const session = state.session
    if (!device || !session) return
    try {
        await api.endSession(device, session.id)
    } catch (e) {
        // 只有服务端确认会话不存在（404/410）才视为已结束；网络等其他失败保留会话，允许重试
        if (e.status !== 404 && e.status !== 410) {
            state.error = '结束配对失败：' + e.message
            pushState()
            return
        }
    }
    // 保留会话对象并标记为已结束，界面显示“已结束/刷新配对码”而不是一直“加载中”。
    // ended 一旦置位不可恢复：结束前已发出的查询返回后也不能把会话改回活动状态。
    session.ended = true
    session.active = false
    state.participants = []
    pushState()
}

async function pollSessionInfo(device) {
    const session = state.session
    if (!session || session.ended) return
    try {
        const info = await api.getSession(device, session.id)
        // 查询期间会话被替换或结束：丢弃旧响应
        if (state.session !== session || session.ended) return
        session.active = !!info.active
        if (info.expiresAt) session.expiresAt = info.expiresAt
        if (info.host) session.host = info.host
        state.participants = Array.isArray(info.participants) ? info.participants : []
    } catch (e) {
        if (state.session !== session) return
        if (e.status === 404 || e.status === 410 || e.status === 403) {
            session.active = false
            state.participants = []
            return
        }
        if (e.status === 401) {
            clearStoredDevice()
            return
        }
        throw e
    }
}

// 下载队列与轮询分离：轮询只负责发现新文件，下载在后台串行进行，
// 大文件下载期间轮询照常刷新参与者与记录。downloadQueueRunning 保证同一时间只有一个下载。
let downloadQueueRunning = false

function autoDownloadIncoming(device) {
    if (downloadQueueRunning) return
    downloadQueueRunning = true
    void (async () => {
        try {
            for (;;) {
                // 手动下载占用时退出，交给后续轮询继续；否则 downloadRecord 立即返回会造成空转
                if (!win || win.isDestroyed() || state.device !== device || state.downloading) break
                const rec = state.records.find((r) =>
                    r?.direction === 'in' && r.uploaded && !r.downloaded &&
                    !state.processedIds.has(r.id) && !state.failedDownloads.has(r.id))
                if (!rec) break
                await downloadRecord(device, rec)
            }
        } finally {
            downloadQueueRunning = false
        }
    })()
}

async function pollNow() {
    if (polling || !win || win.isDestroyed()) return
    polling = true
    try {
        const device = await ensureDevice()
        await pollSessionInfo(device)
        await refreshRecords(device)
        state.pollError = null
        autoDownloadIncoming(device)
    } catch (e) {
        if (e.status === 401) {
            clearStoredDevice()
            state.pollError = '设备凭证已失效，正在重新注册…'
        } else {
            state.pollError = '无法连接服务：' + e.message
        }
    } finally {
        polling = false
        pushState()
    }
}

async function downloadRecord(device, rec) {
    if (state.downloading) return
    state.failedDownloads.delete(rec.id)
    state.processedIds.add(rec.id)
    state.error = null
    state.downloading = {id: rec.id, name: rec.name, received: 0, total: rec.size || 0, percent: 0}
    pushState()
    try {
        const dl = await api.downloadUrl(device, rec.id)
        if (!isHttpUrl(dl?.url)) throw new Error('下载地址无效')
        const dir = getDownloadDir()
        fs.mkdirSync(dir, {recursive: true})
        const finalName = uniqueFileName(rec.name || dl.name || 'file', (n) => fs.existsSync(path.join(dir, n)))
        const destPath = path.join(dir, finalName)
        let lastPush = 0
        await downloadFromStorage({
            url: dl.url,
            destPath,
            userAgent: ctx.userAgent || '',
            onProgress: (received, total) => {
                const t = total > 0 ? total : (rec.size || 0)
                state.downloading = {
                    id: rec.id,
                    name: finalName,
                    received,
                    total: t,
                    percent: t > 0 ? Math.min(100, Math.round(received / t * 100)) : 0
                }
                const now = Date.now()
                if (now - lastPush > 120) { lastPush = now; pushState() }
            }
        })
        try { await api.ackItem(device, rec.id) } catch { /* 下载完成后确认失败不阻断落盘结果 */ }
        const item = state.records.find((r) => r.id === rec.id)
        if (item) item.downloaded = true
        state.downloading = null
        state.lastReceived = {id: rec.id, name: finalName, at: Date.now()}
        pushState()
    } catch (e) {
        state.failedDownloads.add(rec.id)
        state.processedIds.delete(rec.id)
        state.downloading = null
        state.error = '下载失败：' + e.message
        pushState()
    }
}

async function manualDownload(itemId) {
    if (state.downloading) return
    const rec = state.records.find((r) => r.id === Number(itemId) && r.direction === 'in')
    if (!rec) { state.error = '找不到该接收记录'; pushState(); return }
    try {
        const device = await ensureDevice()
        state.failedDownloads.delete(rec.id)
        await downloadRecord(device, rec)
    } catch (e) {
        state.error = '下载失败：' + e.message
        pushState()
    }
}

// 每次实际启动的发送分配一个运行标识；关闭窗口会使 sendRun 失效，旧任务之后不再写共享状态
let sendRun = 0

async function pickAndSend(receiverCode) {
    if (state.busySend) return
    state.error = null
    const code = String(receiverCode || '').trim().toUpperCase()
    if (!state.session?.active || new Date(state.session.expiresAt).getTime() <= Date.now()) {
        if (state.session) state.session.active = false
        state.error = '配对已过期，请刷新配对码'
        pushState()
        return
    }
    if (!state.participants.some((p) => p.code === code)) { state.error = '接收设备不在当前配对会话中'; pushState(); return }
    state.busySend = true
    const run = ++sendRun
    const owns = () => run === sendRun
    pushState()
    try {
        const picked = await ctx.dialog.showOpenDialog(win, {
            title: '选择要发送给 ' + code + ' 的文件',
            properties: ['openFile', 'multiSelections']
        })
        if (!picked || picked.canceled || !picked.filePaths?.length) return
        const metas = picked.filePaths.map((filePath) => {
            const st = fs.statSync(filePath)
            return {path: filePath, name: sanitizeFileName(path.basename(filePath)), size: st.size}
        })
        const device = await ensureDevice()
        const payload = {
            sessionId: state.session.id,
            receiverCode: code,
            files: metas.map((m) => ({name: m.name, size: m.size, mime: 'application/octet-stream'}))
        }
        const res = await api.sendItems(device, payload)
        const items = res?.items || []
        for (let i = 0; i < metas.length; i++) {
            const meta = metas[i]
            const item = items[i]
            if (!item) throw new Error('服务端未返回上传凭证')
            if (!owns()) return
            state.sending = {index: i, total: metas.length, name: meta.name, percent: 0}
            pushState()
            let lastPush = 0
            await uploadToStorage({
                uploadUrl: item.uploadUrl,
                headers: item.headers,
                filePath: meta.path,
                fileSize: meta.size,
                userAgent: ctx.userAgent || '',
                onProgress: (ratio) => {
                    if (!owns() || !state.sending) return
                    state.sending.percent = Math.round(ratio * 100)
                    const now = Date.now()
                    if (now - lastPush > 120) { lastPush = now; pushState() }
                }
            })
            if (owns() && state.sending) state.sending.percent = 100
            pushState()
            await api.confirmItem(device, item.id)
        }
        if (owns()) await refreshRecords(device)
    } catch (e) {
        if (owns()) state.error = '发送失败：' + e.message
    } finally {
        if (owns()) {
            state.sending = null
            state.busySend = false
            pushState()
        }
    }
}

async function openWindow() {
    const existed = !!win && !win.isDestroyed()
    ensureWindow()
    if (win && existed) {
        if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore()
        win.show()
        win.focus()
    }
    if (!state.session) {
        try { await newSession() } catch (e) { state.error = '创建配对失败：' + e.message; pushState() }
    }
    startPolling()
}

function dispose() {
    stopPolling()
    if (win && !win.isDestroyed()) win.destroy()
    win = null
}

module.exports = {init, openWindow, dispose}