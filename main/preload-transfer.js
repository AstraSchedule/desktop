// 文件传输窗口 preload：contextIsolation 下通过 contextBridge 暴露受限 IPC API
const { contextBridge, ipcRenderer } = require('electron')

const INVOKE_CHANNELS = new Set([
    'transfer:get-state',
    'transfer:new-session',
    'transfer:end-session',
    'transfer:send-files',
    'transfer:download',
    'transfer:open-download-dir'
])

const ON_CHANNELS = new Set([
    'transfer:state'
])

contextBridge.exposeInMainWorld('astraIPC', {
    invoke(channel, ...args) {
        if (!INVOKE_CHANNELS.has(channel)) {
            console.warn('[Preload] blocked invoke channel:', channel)
            return Promise.reject(new Error('blocked channel: ' + channel))
        }
        return ipcRenderer.invoke(channel, ...args)
    },
    on(channel, listener) {
        if (!ON_CHANNELS.has(channel)) {
            console.warn('[Preload] blocked on channel:', channel)
            return () => {}
        }
        const wrapped = (_event, ...args) => listener(null, ...args)
        ipcRenderer.on(channel, wrapped)
        return () => ipcRenderer.removeListener(channel, wrapped)
    }
})
