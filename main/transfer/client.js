'use strict'

const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')

function createApiError(status, data, fallback) {
    const err = new Error((data?.detail || data?.error) || fallback || ('请求失败 (' + status + ')'))
    err.status = status
    err.code = data?.error
    return err
}

function pickLibrary(protocol) {
    if (protocol === 'http:') return http
    if (protocol === 'https:') return https
    return null
}

function requestJson(urlString, options) {
    options = options || {}
    return new Promise((resolve, reject) => {
        let u
        try { u = new URL(urlString) } catch (e) { reject(new Error('无效的服务地址')); return }
        const lib = pickLibrary(u.protocol)
        if (!lib) { reject(new Error('不支持的协议: ' + u.protocol)); return }
        const method = options.method || 'GET'
        const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body), 'utf8')
        const headers = { 'User-Agent': options.userAgent || '' }
        if (options.token) headers.Authorization = 'Bearer ' + options.token
        if (body) {
            headers['Content-Type'] = 'application/json'
            headers['Content-Length'] = body.length
        }
        const timeoutMs = options.timeoutMs || 20000
        const req = lib.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method,
            headers,
            requestCert: false,
            rejectUnauthorized: true
        }, (res) => {
            const chunks = []
            const onBroken = (err) => {
                clearTimeout(deadline)
                reject(err || new Error('响应中断'))
            }
            res.on('error', onBroken)
            res.on('aborted', () => onBroken(new Error('响应中断')))
            res.on('close', () => { if (!res.complete) onBroken(new Error('响应中断')) })
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
                clearTimeout(deadline)
                const text = Buffer.concat(chunks).toString('utf8')
                let data = null
                try { data = text ? JSON.parse(text) : null } catch { data = null }
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(data)
                    return
                }
                reject(createApiError(res.statusCode, data, '请求失败 (' + res.statusCode + ')'))
            })
        })
        const deadline = setTimeout(() => {
            reject(new Error('请求超时'))
            req.destroy(new Error('请求超时'))
        }, timeoutMs)
        req.on('error', (err) => {
            clearTimeout(deadline)
            reject(err)
        })
        if (body) req.write(body)
        req.end()
    })
}

function createTransferClient(options) {
    const getBaseUrl = options.getBaseUrl
    const userAgent = options.userAgent || ''
    // token 可以是字符串，也可以是 {token, baseUrl} 设备对象；后者把请求固定到签发该凭证的服务器
    function call(method, pathname, opts) {
        opts = opts || {}
        const cred = opts.token
        const base = (cred && typeof cred === 'object' && cred.baseUrl) || getBaseUrl()
        return requestJson(base + '/api' + pathname, {
            method,
            token: cred && typeof cred === 'object' ? cred.token : cred,
            body: opts.body,
            userAgent,
            timeoutMs: opts.timeoutMs
        })
    }
    return {
        registerDevice(name) {
            return call('POST', '/transfer/device/register', { body: { name: name || '' } })
        },
        getDevice(token) {
            return call('GET', '/transfer/device/me', { token })
        },
        createSession(token) {
            return call('POST', '/transfer/session', { token })
        },
        getSession(token, id) {
            return call('GET', '/transfer/session/' + encodeURIComponent(id), { token })
        },
        endSession(token, id) {
            return call('DELETE', '/transfer/session/' + encodeURIComponent(id), { token })
        },
        sendItems(token, payload) {
            return call('POST', '/transfer/items', { token, body: payload })
        },
        confirmItem(token, id) {
            return call('POST', '/transfer/items/' + encodeURIComponent(id) + '/confirm', { token })
        },
        downloadUrl(token, id) {
            return call('POST', '/transfer/items/' + encodeURIComponent(id) + '/download-url', { token })
        },
        ackItem(token, id) {
            return call('POST', '/transfer/items/' + encodeURIComponent(id) + '/ack', { token })
        },
        listRecords(token, box) {
            return call('GET', '/transfer/records?box=' + encodeURIComponent(box || 'all'), { token })
        }
    }
}

// 预签名 PUT 直传（S3 兼容）：边读边传，避免大文件进内存。
function uploadToStorage(opts) {
    return new Promise((resolve, reject) => {
        let u
        try { u = new URL(opts.uploadUrl) } catch { reject(new Error('无效的上传地址')); return }
        const lib = pickLibrary(u.protocol)
        if (!lib) { reject(new Error('不支持的协议: ' + u.protocol)); return }
        const fileSize = Number(opts.fileSize) || 0
        let settled = false
        let sent = 0
        const fail = (err) => {
            if (settled) return
            settled = true
            reject(err)
        }
        const headers = Object.assign({
            'User-Agent': opts.userAgent || '',
            'Content-Type': 'application/octet-stream',
            'Content-Length': fileSize
        }, opts.headers || {})
        const req = lib.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'PUT',
            headers
        }, (res) => {
            const chunks = []
            res.on('error', fail)
            res.on('aborted', () => fail(new Error('上传响应中断')))
            res.on('close', () => { if (!res.complete) fail(new Error('上传响应中断')) })
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    if (!settled) { settled = true; resolve() }
                    return
                }
                const text = Buffer.concat(chunks).toString('utf8').slice(0, 300)
                fail(new Error('对象存储上传失败 (' + res.statusCode + ')' + (text ? ' ' + text : '')))
            })
        })
        req.setTimeout(10 * 60 * 1000, () => req.destroy(new Error('上传超时')))
        req.on('error', fail)
        const stream = fs.createReadStream(opts.filePath)
        // 请求提前结束（拒绝连接、超时、响应中断）时释放源文件句柄
        req.on('close', () => stream.destroy())
        stream.on('error', (err) => {
            req.destroy()
            fail(err)
        })
        stream.on('data', (chunk) => {
            sent += chunk.length
            if (typeof opts.onProgress === 'function' && fileSize > 0) {
                opts.onProgress(Math.min(1, sent / fileSize))
            }
        })
        stream.pipe(req)
    })
}

// 从对象存储流式写入磁盘；使用 wx 防止覆盖，调用方负责选择唯一目标名。
function downloadFromStorage(opts) {
    return new Promise((resolve, reject) => {
        let u
        try { u = new URL(opts.url) } catch { reject(new Error('无效的下载地址')); return }
        const lib = pickLibrary(u.protocol)
        if (!lib) { reject(new Error('不支持的协议: ' + u.protocol)); return }
        let settled = false
        let out = null
        let created = false
        let failed = false
        // 只删除本次以 wx 成功创建的文件，绝不删除已存在的同名文件。
        // 删除放在写入流 close（文件描述符释放）之后：Windows 上文件仍打开时删除会失败；
        // 失败若早于 open 完成，也会在 open 之后、close 时补删。
        const removeIfOurs = () => {
            if (failed && created) {
                try { fs.unlinkSync(opts.destPath) } catch { /* ignore */ }
            }
        }
        const fail = (err) => {
            if (settled) return
            settled = true
            failed = true
            if (out) {
                if (out.closed) removeIfOurs()
                else out.destroy()
            }
            reject(err)
        }
        const req = lib.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            headers: { 'User-Agent': opts.userAgent || '' }
        }, (res) => {
            if (res.statusCode !== 200) {
                res.resume()
                fail(new Error('对象存储下载失败 (' + res.statusCode + ')'))
                return
            }
            const total = Number(res.headers['content-length'] || -1)
            let received = 0
            out = fs.createWriteStream(opts.destPath, { flags: 'wx' })
            out.on('open', () => { created = true })
            out.on('close', removeIfOurs)
            out.on('error', fail)
            res.on('error', fail)
            res.on('aborted', () => fail(new Error('下载响应中断')))
            res.on('data', (chunk) => {
                received += chunk.length
                if (typeof opts.onProgress === 'function') opts.onProgress(received, total)
            })
            res.pipe(out)
            out.on('finish', () => {
                if (settled) return
                if (total >= 0 && received !== total) {
                    fail(new Error('下载文件不完整'))
                    return
                }
                settled = true
                resolve({ bytes: received })
            })
        })
        req.setTimeout(2 * 60 * 1000, () => req.destroy(new Error('下载超时')))
        req.on('error', fail)
        req.end()
    })
}

module.exports = {requestJson, createTransferClient, uploadToStorage, downloadFromStorage}
