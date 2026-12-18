'use strict'

const test = require('node:test')
const assert = require('node:assert')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {requestJson, createTransferClient, uploadToStorage, downloadFromStorage} = require('../main/transfer/client')

function startServer(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler)
        server.listen(0, '127.0.0.1', () => resolve(server))
    })
}

function baseUrl(server) {
    return 'http://127.0.0.1:' + server.address().port
}

test('requestJson 发送 JSON、附带 token/UA 并解析错误', async () => {
    let seen = null
    const server = await startServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
            seen = {url: req.url, method: req.method, auth: req.headers.authorization, ua: req.headers['user-agent'], body: Buffer.concat(chunks).toString('utf8')}
            if (req.url === '/ok') {
                res.writeHead(200, {'Content-Type': 'application/json'})
                res.end(JSON.stringify({ok: true}))
            } else {
                res.writeHead(401, {'Content-Type': 'application/json'})
                res.end(JSON.stringify({error: 'unauthorized', detail: '设备凭证无效'}))
            }
        })
    })
    try {
        const data = await requestJson(baseUrl(server) + '/ok', {method: 'POST', body: {a: 1}, token: 'tok', userAgent: 'UA/1'})
        assert.deepStrictEqual(data, {ok: true})
        assert.strictEqual(seen.method, 'POST')
        assert.strictEqual(seen.auth, 'Bearer tok')
        assert.strictEqual(seen.ua, 'UA/1')
        assert.deepStrictEqual(JSON.parse(seen.body), {a: 1})

        await assert.rejects(
            () => requestJson(baseUrl(server) + '/bad', {token: 'bad'}),
            (err) => err.status === 401 && err.code === 'unauthorized' && err.message === '设备凭证无效'
        )
    } finally {
        server.close()
    }
})

test('createTransferClient 组装路径与查询参数', async () => {
    let seen = null
    const server = await startServer((req, res) => {
        seen = {url: req.url, auth: req.headers.authorization, ua: req.headers['user-agent']}
        res.writeHead(200, {'Content-Type': 'application/json'})
        res.end(JSON.stringify({records: []}))
    })
    try {
        const client = createTransferClient({getBaseUrl: () => baseUrl(server), userAgent: 'Astra/1'})
        const res = await client.listRecords('device-token', 'in')
        assert.deepStrictEqual(res, {records: []})
        assert.strictEqual(seen.url, '/transfer/records?box=in')
        assert.strictEqual(seen.auth, 'Bearer device-token')
        assert.strictEqual(seen.ua, 'Astra/1')
    } finally {
        server.close()
    }
})

test('uploadToStorage 以预签名 PUT 流式直传并回报进度', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-transfer-'))
    const filePath = path.join(tmpDir, 'source.bin')
    const payload = Buffer.from('hello-aster-transfer-file')
    fs.writeFileSync(filePath, payload)
    let seen = null
    const server = await startServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
            seen = {
                method: req.method,
                contentType: req.headers['content-type'],
                url: req.url,
                contentLength: Number(req.headers['content-length']),
                body: Buffer.concat(chunks)
            }
            res.writeHead(200)
            res.end('ok')
        })
    })
    try {
        const progress = []
        await uploadToStorage({
            uploadUrl: baseUrl(server) + '/transfer/default/x?X-Amz-Signature=sig',
            filePath,
            fileSize: payload.length,
            userAgent: 'Astra/1',
            onProgress: (ratio) => progress.push(ratio)
        })
        assert.strictEqual(seen.method, 'PUT')
        assert.ok(seen.url.includes('X-Amz-Signature=sig'))
        assert.strictEqual(seen.contentType, 'application/octet-stream')
        assert.strictEqual(seen.contentLength, seen.body.length)
        assert.deepStrictEqual(seen.body, payload)
        assert.ok(progress.length > 0)
        assert.strictEqual(progress[progress.length - 1], 1)
    } finally {
        server.close()
        fs.rmSync(tmpDir, {recursive: true, force: true})
    }
})

test('downloadFromStorage 流式落盘并校验长度', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-transfer-'))
    const destPath = path.join(tmpDir, 'out.bin')
    const body = Buffer.from('downloaded-bytes')
    const server = await startServer((req, res) => {
        if (req.url === '/bad') {
            res.writeHead(500)
            res.end('fail')
            return
        }
        res.writeHead(200, {'Content-Length': String(body.length)})
        res.end(body)
    })
    try {
        const progress = []
        const result = await downloadFromStorage({
            url: baseUrl(server) + '/file?Signature=x',
            destPath,
            userAgent: 'Astra/1',
            onProgress: (received, total) => progress.push([received, total])
        })
        assert.strictEqual(result.bytes, body.length)
        assert.strictEqual(fs.readFileSync(destPath, 'utf8'), body.toString('utf8'))
        assert.strictEqual(progress[0][0], body.length)
        assert.strictEqual(progress[0][1], body.length)

        const badPath = path.join(tmpDir, 'bad.bin')
        await assert.rejects(() => downloadFromStorage({url: baseUrl(server) + '/bad', destPath: badPath}))
        assert.strictEqual(fs.existsSync(badPath), false)
    } finally {
        server.close()
        fs.rmSync(tmpDir, {recursive: true, force: true})
    }
})
