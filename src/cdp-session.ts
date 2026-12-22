/**
 * cdp-session.ts
 * ------------------------------------------------------------------
 * 对"预览 webview"的 CDP 会话做单例封装。
 *
 * 为什么需要它：
 *   编辑器主进程本来就长期 attach 预览 webContents 收控制台日志（cdp-log-listener），
 *   而录制要再用 Profiler / Network / Page 域。一个 webContents 同一时刻只能有一个
 *   CDP 客户端，所以两者必须共用一个 attach，而不是各自 attach 一次。
 *
 * 职责：
 *   - 找到预览 target（URL 匹配 localhost，排除 inspector / 扩展页 / about:blank）
 *   - attach / 复用 / detach
 *   - sendCommand 与事件多播
 *   - 域（Runtime / Profiler / Network）引用计数式 enable/disable
 */
declare const Editor: any;

type CdpHandler = (params: any) => void;

let _target: any = null;
let _attachedByUs = false;
let _seq = 1;
let _lastAttachError: any = null;

const _messageHandlers = new Map<string, CdpHandler[]>();
const _detachHandlers: Array<(reason: string) => void> = [];
const _domains = new Map<string, number>();

function safeDestroyed(wc: any): boolean {
    try { return !wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()); } catch (e) { return true; }
}

/** 预览页 URL 判定：与 cdp-log-listener 原规则保持一致 */
export function isPreviewUrl(url: string): boolean {
    if (!url) return false;
    if (url.includes('inspector') || url.startsWith('chrome-extension') || url === 'about:blank') return false;
    return /https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(url);
}

/** 找到当前的预览 webContents */
export function findPreviewTarget(): any | null {
    try {
        const { webContents } = require('electron');
        const all = webContents.getAllWebContents();
        return all.find((w: any) => {
            if (safeDestroyed(w)) return false;
            let url = '';
            try { url = w.getURL() || ''; } catch (e) { return false; }
            return isPreviewUrl(url);
        }) || null;
    } catch (e) {
        return null;
    }
}

export function getTarget(): any | null {
    return _target;
}

export function getLastAttachError(): any {
    return _lastAttachError;
}

export function isAttached(): boolean {
    try {
        if (!_target || safeDestroyed(_target)) return false;
        return !!(_target.debugger && _target.debugger.isAttached && _target.debugger.isAttached());
    } catch (e) {
        return false;
    }
}

function _onMessage(_event: any, method: string, params: any): void {
    const list = _messageHandlers.get(method);
    if (!list || list.length === 0) return;
    for (let i = 0; i < list.length; i++) {
        try { list[i](params); } catch (e) { /* 单个监听器异常不影响其它 */ }
    }
}

function _onDetach(_event: any, reason: string): void {
    _target = null;
    _attachedByUs = false;
    _domains.clear();
    for (let i = 0; i < _detachHandlers.length; i++) {
        try { _detachHandlers[i](reason || 'unknown'); } catch (e) { }
    }
}

function _onDestroyed(): void {
    _onDetach(null, 'destroyed');
}

/**
 * 确保已 attach（幂等）。失败返回 false，原因见 getLastAttachError()。
 * 注意：若 DevTools 已打开或 VSCode 经 CDP 代理占用了该 target，attach 会失败。
 */
export function ensureAttached(): boolean {
    if (isAttached()) return true;
    const t = findPreviewTarget();
    if (!t) {
        _lastAttachError = new Error('NO_PREVIEW_TARGET');
        return false;
    }
    try {
        t.debugger.attach('1.3');
    } catch (e: any) {
        _lastAttachError = e;
        return false;
    }
    _target = t;
    _attachedByUs = true;
    _lastAttachError = null;
    try {
        t.debugger.on('message', _onMessage);
        t.debugger.on('detach', _onDetach);
        t.once('destroyed', _onDestroyed);
    } catch (e) { }
    return true;
}

/** 主动 detach（只在我们持有时） */
export function detach(): void {
    if (!_target) return;
    try {
        if (_target.debugger && _target.debugger.isAttached && _target.debugger.isAttached()) {
            _target.debugger.detach();
        }
    } catch (e) { }
    _target = null;
    _attachedByUs = false;
    _domains.clear();
}

function _cdpTimeout(): number {
    return 8000;
}

export function send(method: string, params: any = {}): Promise<any> {
    if (!ensureAttached() || !_target) {
        return Promise.reject(new Error('CDP_NOT_ATTACHED'));
    }
    const wc = _target;
    const id = _seq++;
    return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            reject(new Error('CDP_TIMEOUT: ' + method));
        }, _cdpTimeout());
        try {
            const p = wc.debugger.sendCommand(method, params);
            if (p && typeof p.then === 'function') {
                p.then((r: any) => { if (done) return; done = true; clearTimeout(timer); resolve(r); },
                    (e: any) => { if (done) return; done = true; clearTimeout(timer); reject(e); });
            } else {
                done = true;
                clearTimeout(timer);
                resolve(p);
            }
        } catch (e) {
            done = true;
            clearTimeout(timer);
            reject(e);
        }
    });
}

/** 订阅 CDP 事件（同一函数重复注册会被去重） */
export function on(method: string, cb: CdpHandler): void {
    let list = _messageHandlers.get(method);
    if (!list) { list = []; _messageHandlers.set(method, list); }
    if (list.indexOf(cb) === -1) list.push(cb);
}

export function off(method: string, cb: CdpHandler): void {
    const list = _messageHandlers.get(method);
    if (!list) return;
    const idx = list.indexOf(cb);
    if (idx !== -1) list.splice(idx, 1);
}

/** 订阅 detach（会话被抢/目标销毁） */
export function onDetach(cb: (reason: string) => void): void {
    if (_detachHandlers.indexOf(cb) === -1) _detachHandlers.push(cb);
}

/** 引用计数式启用域 */
export async function enableDomain(name: string): Promise<void> {
    const cur = _domains.get(name) || 0;
    _domains.set(name, cur + 1);
    if (cur > 0) return;
    try { await send(name + '.enable'); } catch (e) { _domains.set(name, cur); throw e; }
}

export async function disableDomain(name: string): Promise<void> {
    const cur = _domains.get(name) || 0;
    if (cur <= 1) {
        _domains.delete(name);
        try { await send(name + '.disable'); } catch (e) { }
        return;
    }
    _domains.set(name, cur - 1);
}

/** 在预览页执行表达式（只读优先） */
export async function evaluate(expression: string): Promise<any> {
    const res = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: false,
        silent: true,
    });
    if (res && res.exceptionDetails) {
        throw new Error('EVAL_ERROR: ' + (res.exceptionDetails.text || 'unknown'));
    }
    return res && res.result ? res.result.value : undefined;
}
