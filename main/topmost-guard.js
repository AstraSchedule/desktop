'use strict'

// 窗口的 WS_EX_TOPMOST 置顶位可能被系统或其它程序清掉（例如切换壁纸/桌面重建时），
// 而客户端的目标值仍是开启；只在托盘重新勾选时才会再次设置。
// 低频核对实际置顶状态，仅在真的丢失时补设：不主动抬高与其它置顶窗口的层级。
function ensureTopmost(win, enabled) {
    if (!enabled || !win || win.isDestroyed()) return false
    if (win.isAlwaysOnTop()) return false
    win.setAlwaysOnTop(true, 'screen-saver', 9999999999999)
    return true
}

module.exports = { ensureTopmost }
