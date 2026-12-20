'use strict'

const test = require('node:test')
const assert = require('node:assert')
const {sanitizeFileName, uniqueFileName, isHttpUrl} = require('../main/transfer/utils')

test('sanitizeFileName 去除路径与非法字符', () => {
    assert.strictEqual(sanitizeFileName('../../etc/passwd'), 'passwd')
    assert.strictEqual(sanitizeFileName('a<b>c:.txt'), 'a_b_c_.txt')
    assert.strictEqual(sanitizeFileName('..'), 'file')
    assert.strictEqual(sanitizeFileName(''), 'file')
    assert.strictEqual(sanitizeFileName('报告.pdf'), '报告.pdf')
})

test('uniqueFileName 处理重名并保留扩展名', () => {
    const existing = new Set(['a.txt', 'a (1).txt'])
    assert.strictEqual(uniqueFileName('a.txt', (n) => existing.has(n)), 'a (2).txt')
    assert.strictEqual(uniqueFileName('new.txt', (n) => existing.has(n)), 'new.txt')
})

test('isHttpUrl 只接受 http/https', () => {
    assert.strictEqual(isHttpUrl('https://example.com/a'), true)
    assert.strictEqual(isHttpUrl('http://127.0.0.1/a'), true)
    assert.strictEqual(isHttpUrl('file:///C:/a'), false)
    assert.strictEqual(isHttpUrl('javascript:alert(1)'), false)
    assert.strictEqual(isHttpUrl('not a url'), false)
})
