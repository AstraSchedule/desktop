'use strict'

const ipc = window.astraIPC
let lastState = null
let lastInvokeError = ''

function $(id) { return document.getElementById(id) }

function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
}

function errorText(err) {
    return err?.message ? err.message : String(err)
}

function formatSize(bytes) {
    const n = Number(bytes) || 0
    if (n < 1024) return n + ' B'
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

function formatTime(ts) {
    try {
        return new Date(ts).toLocaleString('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'})
    } catch {
        return ''
    }
}

function setHidden(node, hidden) {
    node.classList.toggle('hidden', !!hidden)
}

function invoke(channel, payload) {
    lastInvokeError = ''
    void Promise.resolve(ipc.invoke(channel, payload)).catch((err) => {
        lastInvokeError = errorText(err)
        render(lastState || {})
    })
}

function updateCountdown() {
    if (!lastState?.session?.active) return
    const end = new Date(lastState.session.expiresAt).getTime()
    const remain = end - Date.now()
    const node = $('pairExpiry')
    if (!Number.isFinite(end)) { node.textContent = ''; return }
    if (remain <= 0) { node.textContent = '配对即将过期，请刷新配对码'; return }
    const totalSeconds = Math.floor(remain / 1000)
    const mins = Math.floor(totalSeconds / 60)
    const secs = totalSeconds % 60
    node.textContent = '有效期剩余 ' + mins + ' 分 ' + String(secs).padStart(2, '0') + ' 秒'
}

// 轮询每 3 秒推送一次状态；内容未变时跳过重建，变了则重建后恢复焦点，避免键盘用户丢失焦点
function rebuildList(list, signature, build) {
    if (list.dataset.sig === signature) return
    const focusKey = list.contains(document.activeElement) ? document.activeElement.dataset.key : null
    list.dataset.sig = signature
    list.textContent = ''
    build()
    if (focusKey) list.querySelector('[data-key="' + focusKey + '"]')?.focus()
}

function renderParticipants(state) {
    const list = $('participantList')
    const sig = JSON.stringify([state.participants, !!state.busySend, !!state.session?.active])
    rebuildList(list, sig, () => buildParticipants(state, list))
}

function buildParticipants(state, list) {
    const participants = Array.isArray(state.participants) ? state.participants : []
    setHidden($('noParticipants'), participants.length > 0)
    participants.forEach((p) => {
        const row = el('div', 'rowItem')
        const main = el('div', 'rowMain')
        main.appendChild(el('div', 'fileName', (p.name ? p.name + ' · ' : '') + p.code))
        main.appendChild(el('div', 'sub', '已加入当前配对会话'))
        row.appendChild(main)
        const btn = el('button', 'small', state.busySend ? '请稍候…' : '选择文件发送')
        btn.type = 'button'
        btn.dataset.key = 'send-' + p.code
        btn.disabled = !!state.busySend || !state.session?.active
        btn.addEventListener('click', () => { invoke('transfer:send-files', {receiverCode: p.code}) })
        row.appendChild(btn)
        list.appendChild(row)
    })
}

function peerLabel(rec) {
    if (rec.direction === 'in') return '来自 ' + (rec.sender?.code || '未知设备')
    return '发给 ' + (rec.receiver?.code || '未知设备')
}

function downloadButtonLabel(rec, isDownloading) {
    if (isDownloading) return '下载中…'
    return rec.downloaded ? '再次下载' : '下载'
}

function buildRecordRow(rec, state) {
    const row = el('div', 'rowItem')
    const main = el('div', 'rowMain')
    const head = el('div', 'fileName')
    const isIn = rec.direction === 'in'
    head.appendChild(el('span', 'pill' + (isIn ? ' in' : ''), isIn ? '收到' : '发出'))
    head.appendChild(document.createTextNode(' ' + (rec.name || 'file')))
    main.appendChild(head)
    main.appendChild(el('div', 'sub', formatSize(rec.size) + ' · ' + peerLabel(rec) + ' · ' + formatTime(rec.createdAt)))
    row.appendChild(main)
    if (!isIn) {
        row.appendChild(el('span', 'pill', rec.downloaded ? '对方已接收' : '等待对方接收'))
        return row
    }
    const isDownloading = state.downloading?.id === rec.id
    const btn = el('button', 'small secondary', downloadButtonLabel(rec, isDownloading))
    btn.type = 'button'
    btn.dataset.key = 'dl-' + rec.id
    btn.disabled = !!isDownloading || !!state.downloading
    btn.addEventListener('click', () => { invoke('transfer:download', {itemId: rec.id}) })
    row.appendChild(btn)
    if (rec.downloaded && !isDownloading) row.appendChild(el('span', 'pill in', '已接收'))
    return row
}

function renderRecords(state) {
    const list = $('recordList')
    const records = Array.isArray(state.records) ? state.records : []
    setHidden($('noRecords'), records.length > 0)
    const sig = JSON.stringify([records, state.downloading?.id ?? null])
    rebuildList(list, sig, () => { records.forEach((rec) => { list.appendChild(buildRecordRow(rec, state)) }) })
}

function renderSession(session) {
    const active = !!session?.active
    setHidden($('pairLoading'), !!session)
    setHidden($('pairActive'), !(session && active))
    setHidden($('pairExpired'), !(session && !active))
    if (session && !active) {
        $('pairExpiredText').textContent = session.ended ? '配对已结束。需要继续传输时，点击下方按钮生成新的配对码。' : '当前配对已过期，请点击下方按钮刷新配对码。'
    }
    if (!(session && active)) return
    const qr = $('qrImg')
    if (typeof session.qrDataUrl === 'string' && session.qrDataUrl.indexOf('data:image/') === 0) qr.src = session.qrDataUrl
    else qr.removeAttribute('src')
    const code = String(session.code || '')
    $('pairCode').textContent = code.length === 8 ? code.slice(0, 4) + ' ' + code.slice(4) : code
    $('pairUrl').textContent = session.joinUrl || ''
    updateCountdown()
}

function renderProgressBox(state) {
    const sending = state.sending
    setHidden($('sendingBox'), !sending)
    if (sending) {
        $('sendingName').textContent = sending.name || ''
        $('sendingBar').style.width = Math.max(0, Math.min(100, Number(sending.percent) || 0)) + '%'
        $('sendingText').textContent = '正在发送 ' + ((sending.index || 0) + 1) + '/' + (sending.total || 1) + ' · ' + (Number(sending.percent) || 0) + '%'
    }
    const downloading = state.downloading
    setHidden($('downloadBox'), !downloading)
    if (downloading) {
        $('downloadingName').textContent = downloading.name || ''
        $('downloadingBar').style.width = Math.max(0, Math.min(100, Number(downloading.percent) || 0)) + '%'
        $('downloadingText').textContent = '正在下载 · ' + (Number(downloading.percent) || 0) + '%'
    }
}

function render(state) {
    state = state || {}
    lastState = state
    $('deviceInfo').textContent = state.device ? ('本机设备码 ' + state.device.code) : '设备加载中…'
    const error = state.error || lastInvokeError
    $('errorBanner').textContent = error || ''
    setHidden($('errorBanner'), !error)
    const received = state.lastReceived
    $('receivedBanner').textContent = received ? ('已收到文件：' + received.name + '，已保存到下载文件夹') : ''
    setHidden($('receivedBanner'), !received)
    renderSession(state.session)
    const active = !!state.session?.active
    $('refreshBtn').disabled = !!state.busySend
    $('endBtn').disabled = !active || !!state.busySend
    $('renewBtn').disabled = !!state.busySend
    renderParticipants(state)
    renderProgressBox(state)
    renderRecords(state)
    $('downloadDirInfo').textContent = state.downloadDir ? ('下载目录：' + state.downloadDir) : ''
}

$('refreshBtn').addEventListener('click', () => { invoke('transfer:new-session') })
$('renewBtn').addEventListener('click', () => { invoke('transfer:new-session') })
$('endBtn').addEventListener('click', () => { invoke('transfer:end-session') })
$('openDirBtn').addEventListener('click', () => { invoke('transfer:open-download-dir') })
ipc.on('transfer:state', (_e, state) => { lastInvokeError = ''; render(state) })
void ipc.invoke('transfer:get-state').then((state) => render(state)).catch((err) => {
    lastInvokeError = errorText(err)
    render({})
})
setInterval(updateCountdown, 1000)
