'use strict'

const path = require('node:path')

// 文件名只用于展示/落盘，去掉路径与 Windows 非法字符，避免路径穿越。
function sanitizeFileName(input) {
    let name = String(input ?? '').replaceAll('\\', '/')
    const idx = name.lastIndexOf('/')
    if (idx >= 0) name = name.slice(idx + 1)
    name = name.replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim()
    let end = name.length
    while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' ')) end--
    name = name.slice(0, end)
    if (!name) return 'file'
    const chars = Array.from(name)
    return chars.length > 180 ? chars.slice(0, 180).join('') : name
}

// 纯函数形式判断重名：exists(candidateName) 返回是否已存在。
function uniqueFileName(name, exists) {
    const safe = sanitizeFileName(name)
    if (!exists?.(safe)) return safe
    const ext = path.extname(safe)
    const base = safe.slice(0, safe.length - ext.length) || 'file'
    for (let i = 1; i < 10000; i++) {
        const candidate = base + ' (' + i + ')' + ext
        if (!exists(candidate)) return candidate
    }
    return base + ' (' + Date.now() + ')' + ext
}

function isHttpUrl(input) {
    try {
        const u = new URL(String(input))
        return u.protocol === 'http:' || u.protocol === 'https:'
    } catch {
        return false
    }
}

module.exports = {sanitizeFileName, uniqueFileName, isHttpUrl}
