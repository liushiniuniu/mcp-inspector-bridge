const { nextTick, onUnmounted } = require('vue');
let remote: any = null;
try {
    const electron = require('electron');
    // 如果环境自带或者被注入了 electron.remote 则使用，否则回退尝试获取独立垫片包
    remote = electron.remote || require('@electron/remote');
} catch (e) {
    if (typeof Editor !== 'undefined') {
        Editor.warn('[Bridge] electron remote module 获取失败，DevTools 特性受限', e);
    } else {
        console.warn('Failed to load electron remote module', e);
    }
}
declare const Editor: any;

/** 「调试让位」状态的持久化 key：面板重载后不能偷偷把 DevTools 又挂回去 */
const YIELD_STORAGE_KEY = 'mcp-debug-yield';

export function useDevTools(globalState: any, gameView: any, devtoolsView: any, activeTab: any, rightPanelWidth: any) {
    const BrowserView = remote ? remote.BrowserView : null;
    let devToolsBV: any = null;
    let isDevToolsSetup = false;
    let wasExternalDevToolsOpened = false;
    let externalDevToolsWinId: number | null = null;
    /** 等游戏 webview 拿到 webContentsId 的轮询句柄 */
    let attachTimer: any = null;

    /**
     * 游戏画面（webview / BrowserView）的 webContents。
     * 内置 DevTools 和 VSCode 的 js-debug 抢的就是这同一个 target。
     */
    const getGameWebContents = (): any => {
        try {
            const gameWV: any = gameView.value;
            if (!gameWV || typeof gameWV.getWebContentsId !== 'function') return null;
            const gid = gameWV.getWebContentsId();
            if (!gid) return null;
            return remote.webContents.fromId(gid) || null;
        } catch (e) {
            return null;
        }
    };

    const updateBrowserViewBounds = () => {
        if (!devToolsBV || !remote) return;
        const container = devtoolsView.value as any;
        if (!container) return;

        const rect = container.getBoundingClientRect();
        let targetX = rect.left;
        let targetY = rect.top;
        let targetWidth = rect.width;
        let targetHeight = rect.height;

        // 【核心修正】由于当前项目借助 CSS `zoom` 实现面板缩放，
        // 在 Chromium 59 中，如果元素有 zoom（或者处于有 zoom 的容器内），
        // 它的 getBoundingClientRect() 所返回的是 **逆向缩放后的 CSS 虚幻绝对坐标**。
        // 即：真正的物理尺寸 = rect.X * zoom。
        if (globalState.uiScale && globalState.uiScale !== 1) {
            targetX = rect.left * globalState.uiScale;
            targetY = rect.top * globalState.uiScale;
            targetWidth = rect.width * globalState.uiScale;
            targetHeight = rect.height * globalState.uiScale;
        }

        try {
            devToolsBV.setBounds({
                x: Math.round(targetX),
                y: Math.round(targetY),
                width: Math.round(targetWidth),
                height: Math.round(targetHeight)
            });
        } catch (e) { }
    };

    const stopAttachRetry = () => {
        if (attachTimer) {
            clearInterval(attachTimer);
            attachTimer = null;
        }
    };

    /** 拆掉托管 DevTools 的 BrowserView（必须先 closeDevTools 再销毁，否则 Electron 会报占用） */
    const destroyDevToolsView = () => {
        if (!devToolsBV) return;
        try { remote.getCurrentWindow().removeBrowserView(devToolsBV); } catch (e) { }
        try { (devToolsBV.webContents as any).destroy(); } catch (e) { }
        devToolsBV = null;
    };

    /**
     * 建立内嵌 DevTools。
     * 注意 setDevToolsWebContents 要求 devToolsWebContents **没有发生过任何导航**，
     * 所以每次（重新）挂载都必须新建一个 BrowserView，不能复用关闭前的那个。
     */
    const attachDevTools = (): boolean => {
        if (!remote || !BrowserView) return false;
        if (isDevToolsSetup) return true;
        if (globalState.debugYield) return false; // 让位期间绝不挂

        const gWC = getGameWebContents();
        if (!gWC) return false;

        try {
            const currentWindow = remote.getCurrentWindow();
            devToolsBV = new BrowserView({
                webPreferences: {
                    nodeIntegration: true,
                    contextIsolation: false
                }
            });
            currentWindow.addBrowserView(devToolsBV);
            const bvWC = devToolsBV.webContents;
            gWC.setDevToolsWebContents(bvWC);
            gWC.openDevTools();

            updateBrowserViewBounds();
            // v-show 的切换发生在本次渲染之后，补一次边距计算，避免 BrowserView 尺寸为 0
            nextTick(() => {
                updateBrowserViewBounds();
                setTimeout(updateBrowserViewBounds, 20);
            });

            isDevToolsSetup = true;
            globalState.devToolsError = null;
            return true;
        } catch (e: any) {
            if (typeof Editor !== 'undefined') Editor.error('[Bridge] DevTools 挂载异常: ' + e.message);
            globalState.devToolsError = 'DevTools 挂载失败: ' + (e && e.message);
            destroyDevToolsView();
            isDevToolsSetup = false;
            return false;
        }
    };

    /** 面板刚挂载时游戏 webview 可能还没拿到 webContentsId，轮询等它就绪 */
    const startAttachRetry = () => {
        if (!remote || !BrowserView) return;
        if (globalState.debugYield || isDevToolsSetup || attachTimer) return;
        let attempts = 0;
        attachTimer = setInterval(() => {
            attempts++;
            if (isDevToolsSetup || globalState.debugYield) {
                stopAttachRetry();
                return;
            }
            if (attempts > 150) {
                stopAttachRetry();
                globalState.devToolsError = 'BrowserView: 游戏 WebContents 获取超时';
                return;
            }
            if (attachDevTools()) stopAttachRetry();
        }, 20);
    };

    /**
     * 真正断开内置 DevTools —— 这是「调试让位」的核心动作。
     * 只切走 tab（removeBrowserView）是不够的：那只是不显示，DevTools 前端仍然 attach 在
     * 游戏 webContents 上，VSCode 那边的连环 pause/resume 照旧发生。
     */
    const detachDevTools = () => {
        stopAttachRetry();
        const gWC = getGameWebContents();
        if (gWC && typeof gWC.isDevToolsOpened === 'function' && gWC.isDevToolsOpened()) {
            try { gWC.closeDevTools(); } catch (e) { }
        }
        destroyDevToolsView();
        isDevToolsSetup = false;
        externalDevToolsWinId = null;
        wasExternalDevToolsOpened = false;
    };

    const applyDebugYield = (yielded: boolean) => {
        if (yielded) {
            detachDevTools();
        } else if (activeTab.value === 1 && !isDevToolsSetup) {
            startAttachRetry();
        }
    };

    /** UI 唯一入口：勾选 = 让位（关 DevTools），取消 = 恢复 */
    const setDebugYield = (yielded: boolean) => {
        globalState.debugYield = !!yielded;
        try { window.localStorage.setItem(YIELD_STORAGE_KEY, yielded ? '1' : '0'); } catch (e) { }
    };

    const setupDevToolsWatchers = () => {
        const { watch } = require('vue');

        // 恢复上次的让位状态（面板重载 / 切工程后不应擅自把调试客户端挂回去）
        try {
            globalState.debugYield = window.localStorage.getItem(YIELD_STORAGE_KEY) === '1';
        } catch (e) { }
        // watch 只会响应"之后的变化"，重载前就处于让位状态时要主动清一次残留的 DevTools 会话
        if (globalState.debugYield) detachDevTools();

        watch(rightPanelWidth, () => {
            if (activeTab.value === 1 && devToolsBV) {
                updateBrowserViewBounds();
            }
        });

        watch(activeTab, async (newVal: number) => {
            if (newVal === 1 && !isDevToolsSetup && !globalState.debugYield) {
                await nextTick();
                startAttachRetry();
            }

            if (devToolsBV) {
                const currentWindow = remote.getCurrentWindow();
                if (newVal === 1) {
                    if (globalState.debugYield) return; // 让位中：不往窗口里加回去
                    try {
                        currentWindow.removeBrowserView(devToolsBV);
                        currentWindow.addBrowserView(devToolsBV);
                    } catch (e) { }
                    await nextTick();
                    updateBrowserViewBounds();
                } else {
                    try {
                        currentWindow.removeBrowserView(devToolsBV);
                    } catch (e) { }
                }
            }
        });

        watch(() => globalState.debugYield, (yielded: boolean) => {
            applyDebugYield(!!yielded);
        });

        window.addEventListener('resize', () => {
            if (activeTab.value === 1 && devToolsBV) {
                nextTick().then(updateBrowserViewBounds);
            }
        });

        window.addEventListener('panel-hide', _onPanelHide);
        window.addEventListener('panel-show', _onPanelShow);
        window.addEventListener('panel-close', _onPanelClose);
        window.addEventListener('panel-visibility-change', _onVisibilityChange);

        onUnmounted(() => {
            window.removeEventListener('panel-hide', _onPanelHide);
            window.removeEventListener('panel-show', _onPanelShow);
            window.removeEventListener('panel-close', _onPanelClose);
            window.removeEventListener('panel-visibility-change', _onVisibilityChange);
            stopAttachRetry();
        });
    };

    const openDevToolsExternal = () => {
        // 让位期间开独立窗口 = 又把第二个调试客户端挂回去，直接拒绝
        if (globalState.debugYield) {
            if (typeof Editor !== 'undefined') Editor.log('[Bridge] 调试让位中，已忽略「独立窗口打开 DevTools」');
            return;
        }
        try {
            const gameViewEl: any = gameView.value;
            if (gameViewEl) {
                const gid = gameViewEl.getWebContentsId();
                const gWC = remote.webContents.fromId(gid);
                if (gWC) {
                    gWC.openDevTools({ mode: 'undocked' });
                }
            }
        } catch (err: any) {
            if (typeof Editor !== 'undefined') Editor.error('[Bridge] 独立窗口 DevTools 也无法打开:', err.message);
        }
    };

    const _onPanelHide = () => {
        if (devToolsBV) {
            try {
                const currentWindow = remote.getCurrentWindow();
                currentWindow.removeBrowserView(devToolsBV);
            } catch (e) { }
        }
        try {
            const gameViewEl: any = gameView.value;
            if (gameViewEl) {
                const gid = gameViewEl.getWebContentsId();
                if (gid) {
                    const gWC = remote.webContents.fromId(gid);
                    if (gWC && gWC.isDevToolsOpened()) {
                        const devToolsWC = gWC.devToolsWebContents;
                        if (devToolsWC) {
                            const dtWin = remote.BrowserWindow.fromWebContents(devToolsWC);
                            if (dtWin) {
                                externalDevToolsWinId = dtWin.id;
                                dtWin.hide();
                                return;
                            }
                        }
                        wasExternalDevToolsOpened = true;
                        gWC.closeDevTools();
                    }
                }
            }
        } catch (err) { }
    };

    const _onPanelShow = () => {
        if (globalState.debugYield) return; // 让位中：别把外部 DevTools 又开回来

        if (activeTab.value === 1 && devToolsBV) {
            try {
                const currentWindow = remote.getCurrentWindow();
                currentWindow.removeBrowserView(devToolsBV);
                currentWindow.addBrowserView(devToolsBV);
                nextTick(updateBrowserViewBounds);
            } catch (e) { }
        }
        if (externalDevToolsWinId !== null) {
            try {
                const dtWin = remote.BrowserWindow.fromId(externalDevToolsWinId);
                if (dtWin) {
                    dtWin.show();
                } else {
                    openDevToolsExternal();
                }
            } catch (e) {
                openDevToolsExternal();
            }
            externalDevToolsWinId = null;
        } else if (wasExternalDevToolsOpened) {
            wasExternalDevToolsOpened = false;
            openDevToolsExternal();
        }
    };

    const _onPanelClose = () => {
        _onPanelHide();
        if (globalState.debugYield) {
            detachDevTools();
            return;
        }
        if (devToolsBV) {
            try {
                (devToolsBV.webContents as any).destroy();
            } catch (e) { }
            devToolsBV = null;
            isDevToolsSetup = false;
        }
    };

    const _onVisibilityChange = (e: any) => {
        if (e.detail && e.detail.hidden) {
            _onPanelHide();
        } else {
            _onPanelShow();
        }
    };

    return {
        setupDevToolsWatchers,
        openDevToolsExternal,
        updateBrowserViewBounds,
        setDebugYield,
        attachDevTools,
        detachDevTools
    };
}
