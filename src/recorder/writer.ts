/**
 * recorder/writer.ts
 * 流式写盘：录制过程中只 append 不压缩；停止后用异步 gzip 收尾。
 * 禁止对大 buffer 调用 gzipSync（会卡死编辑器主进程）。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

/** JSONL 流式写入器：录制中 append，停止时 gzip */
export class StreamWriter {
    private stream: any = null;
    private closed = false;
    private bytesWritten = 0;
    readonly partPath: string;
    readonly finalPath: string;

    constructor(dir: string, base: string) {
        fs.mkdirSync(dir, { recursive: true });
        this.partPath = path.join(dir, base + '.jsonl.part');
        this.finalPath = path.join(dir, base + '.jsonl.gz');
    }

    append(obj: any): void {
        if (this.closed) return;
        let line = '';
        try { line = JSON.stringify(obj); } catch (e) { return; }
        if (!line) return;
        if (!this.stream) {
            this.stream = fs.createWriteStream(this.partPath, { flags: 'a' });
            this.stream.on('error', () => { });
        }
        this.stream.write(line + '\n');
        this.bytesWritten += Buffer.byteLength(line) + 1;
    }

    get bytes(): number { return this.bytesWritten; }
    get isClosed(): boolean { return this.closed; }

    finalize(): Promise<number> {
        return new Promise((resolve) => {
            if (this.closed) { resolve(this.bytesWritten); return; }
            this.closed = true;
            const done = async () => {
                if (!fs.existsSync(this.partPath)) { resolve(this.bytesWritten); return; }
                try { await gzipFile(this.partPath, this.finalPath); } catch (e) { /* 保留 .part 供修复 */ }
                resolve(this.bytesWritten);
            };
            if (this.stream) {
                try { this.stream.end(() => { done(); }); } catch (e) { done(); }
            } else {
                done();
            }
        });
    }
}

/** 异步 gzip，成功后删除源文件；返回压缩后字节数 */
export function gzipFile(src: string, dest: string): Promise<number> {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(src)) { resolve(0); return; }
        const input = fs.createReadStream(src);
        const output = fs.createWriteStream(dest);
        const gz = zlib.createGzip({ level: 6 });
        let settled = false;
        const fail = (err: any) => {
            if (settled) return;
            settled = true;
            try { output.destroy(); } catch (e) { }
            reject(err);
        };
        input.on('error', fail);
        output.on('error', fail);
        output.on('finish', () => {
            if (settled) return;
            settled = true;
            try { fs.unlinkSync(src); } catch (e) { }
            try { resolve(fs.statSync(dest).size); } catch (e) { resolve(0); }
        });
        input.pipe(gz).pipe(output);
    });
}

/** 同步写 JSON 文件（小数据用） */
export function writeJson(file: string, data: any): number {
    const text = JSON.stringify(data);
    fs.writeFileSync(file, text, 'utf-8');
    return Buffer.byteLength(text);
}

export function writeBuffer(file: string, buf: Buffer): number {
    fs.writeFileSync(file, buf);
    return buf.length;
}

export function readJson<T = any>(file: string, fallback: T): T {
    try {
        if (!fs.existsSync(file)) return fallback;
        return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
    } catch (e) {
        return fallback;
    }
}

/** 读取 JSONL / .jsonl.gz / .json.gz，最多 limit 行 */
export function readRecords(file: string, limit = 5000): any[] {
    try {
        if (!fs.existsSync(file)) return [];
        let text = '';
        if (file.endsWith('.gz')) {
            // 同步解压仅用于详情回看（中等体积），录制路径禁止走这里
            text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf-8');
        } else {
            text = fs.readFileSync(file, 'utf-8');
        }
        const out: any[] = [];
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && out.length < limit; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            try { out.push(JSON.parse(line)); } catch (e) { }
        }
        return out;
    } catch (e) {
        return [];
    }
}

export function fileSize(file: string): number {
    try { return fs.statSync(file).size; } catch (e) { return 0; }
}

export function dirSize(dir: string): number {
    let total = 0;
    try {
        const items = fs.readdirSync(dir);
        for (let i = 0; i < items.length; i++) {
            const p = path.join(dir, items[i]);
            const st = fs.statSync(p);
            total += st.isDirectory() ? dirSize(p) : st.size;
        }
    } catch (e) { }
    return total;
}
