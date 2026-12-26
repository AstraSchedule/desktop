'use strict'

const test = require('node:test')
const assert = require('node:assert')

const { ensureTopmost } = require('../main/topmost-guard')

function makeWin(alwaysOnTop, destroyed = false) {
    const calls = []
    let top = alwaysOnTop
    return {
        calls,
        isDestroyed: () => destroyed,
        isAlwaysOnTop: () => top,
        setAlwaysOnTop: (flag, level, relative) => {
            calls.push([flag, level, relative])
            top = flag
        }
    }
}

test('目标开启且实际置顶位丢失时才补设，已置顶不重复设置', () => {
    const win = makeWin(false)
    assert.equal(ensureTopmost(win, false), false)
    assert.deepEqual(win.calls, [])

    assert.equal(ensureTopmost(win, true), true)
    assert.deepEqual(win.calls, [[true, 'screen-saver', 9999999999999]])

    assert.equal(ensureTopmost(win, true), false)
    assert.equal(win.calls.length, 1)
})

test('已销毁的窗口不操作', () => {
    const win = makeWin(false, true)
    assert.equal(ensureTopmost(win, true), false)
    assert.deepEqual(win.calls, [])
})
