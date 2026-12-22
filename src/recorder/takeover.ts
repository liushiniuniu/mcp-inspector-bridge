/**
 * recorder/takeover.ts
 * 抢占被 VSCode 占用的 CDP 通道。
 *
 * 背景：VSCode 的 js-debug 经 `scripts/cdp-webview-bridge.js`（127.0.0.1:9223）
 * 以"浏览器级 CDP 客户端"身份 attach 到预览 webview。一个 target 同时只能有一个
 * 调试客户端，所以录制开始前必须把下游客户端断开。
 *
 * 优先用桥新增的控制端点（干净、可恢复）；老版本桥没有该端点时退化为结束桥进程，
 * 桥由 launchd / VSCode 任务托管时会自起，否则由我们重新拉起一个。
 */
import * as http from 'http';
import * as path from 'path';
import * as fs from 'fs';

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = 9223;

function request(method: 'GET' | 'POST', urlPath: string, timeoutMs = 1500): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: BRIDGE_HOST,
            port: BRIDGE_PORT,
            path: urlPath,
            method: method,
            timeout: timeoutMs,
        }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => {
                let parsed: any = null;
                try { parsed = JSON.parse(body); } catch (e) { parsed = body; }
                resolve({ status: res.statusCode || 0, body: parsed });
            });
        });
        req.on('timeout', () => req.destroy(new Error('bridge timeout')));
        req.on('error', reject);
        req.end();
    });
}

export interface BridgeStatus {
    reachable: boolean;
    clients: number;
    editorReachable: boolean;
}

export async function bridgeStatus(): Promise<BridgeStatus> {
    try {
        const r = await request('GET', '/control/status', 1200);
        if (r.status === 200 && r.body && typeof r.body === 'object') {
            return {
                reachable: true,
                clients: Number(r.body.clients) || 0,
                editorReachable: !!r.body.editorReachable,
            };
        }
        throw new Error('no control/status');
    } catch (e) {
        // 老版本桥：只有 /json/version
        try {
            const r = await request('GET', '/json/version', 1200);
            if (r.status === 200 && r.body && typeof r.body === 'object') {
                return {
                    reachable: true,
                    clients: Number(r.body['bridge.clients']) || 0,
                    editorReachable: r.body['bridge.editorReachable'] !== false,
                };
            }
        } catch (e2) { }
        return { reachable: false, clients: 0, editorReachable: false };
    }
}

function bridgeScriptPath(): string {
    return path.join(__dirname, '..', '..', 'scripts', 'cdp-webview-bridge.js');
}

function killBridgeProcess(): number {
    const { execSync, spawn } = require('child_process');
    let pids: number[] = [];
    try {
        const out = execSync('lsof -ti tcp:' + BRIDGE_PORT, { encoding: 'utf-8', timeout: 3000 });
        pids = out.split(/\s+/).map((x: string) => Number(x)).filter((n: number) => n > 0);
    } catch (e) {
        try {
            const out = execSync('netstat -ano | findstr :' + BRIDGE_PORT, { encoding: 'utf-8', timeout: 3000 });
            const matches = out.match(/\d+$/gm) || [];
            pids = matches.map((x: string) => Number(x)).filter((n: number) => n > 0);
        } catch (e2) { }
    }
    let killed = 0;
    for (let i = 0; i < pids.length; i++) {
        try { process.kill(pids[i], 'SIGTERM'); killed++; } catch (e) { }
    }
    // 桥被 launchd / VSCode 任务托管时会自起；没起就自己拉一个，保证后续 VSCode 还能 attach
    setTimeout(() => {
        bridgeStatus().then((st) => {
            if (st.reachable) return;
            const script = bridgeScriptPath();
            if (!fs.existsSync(script)) return;
            try {
                const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore', cwd: path.dirname(script) });
                child.unref();
            } catch (e) { }
        }).catch(() => { });
    }, 800);
    return killed;
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

/**
 * 断开桥上的所有下游客户端（= 断开 VSCode 的调试连接）。
 * 返回 closed 数量与使用的方式，供 UI 提示。
 */
export async function detachExternalClients(): Promise<{ closed: number; via: 'control' | 'kill' | 'none' }> {
    // 1) 新桥：控制端点
    try {
        const r = await request('POST', '/control/detach-clients', 2500);
        if (r.status === 200 && r.body && typeof r.body === 'object') {
            return { closed: Number(r.body.closed) || 0, via: 'control' };
        }
    } catch (e) { }

    // 2) 老桥：结束进程（launchd 会自起；否则上面 setTimeout 里重建）
    const st = await bridgeStatus();
    if (!st.reachable) return { closed: 0, via: 'none' };
    const killed = killBridgeProcess();
    await sleep(500);
    return { closed: killed, via: killed > 0 ? 'kill' : 'none' };
}
