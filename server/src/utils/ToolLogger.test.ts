import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolLogger } from '@/utils/ToolLogger.js';

const tempDirs: string[] = [];

function makeWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-logger-'));
    tempDirs.push(dir);
    return dir;
}

function readEntries(workspace: string): any[] {
    return fs.readFileSync(path.join(workspace, '.tools', 'tools.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
}

afterEach(async () => {
    await ToolLogger.flush();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('ToolLogger', () => {
    it('clamps oversized payloads so one 5MB write does not bloat the log', async () => {
        const workspace = makeWorkspace();
        ToolLogger.log(workspace, {
            userId: 'u',
            toolName: 'write_file',
            args: { path: 'a.txt', content: 'x'.repeat(200_000) },
            result: { status: 'success' },
            traceId: 't1',
        });
        await ToolLogger.flush(workspace);

        const [entry] = readEntries(workspace);
        expect(entry.args).toContain('日志省略');
        expect(JSON.stringify(entry).length).toBeLessThan(140_000);
        // 小字段原样保留，便于排查
        expect(entry.result).toEqual({ status: 'success' });
    });

    it('records durationMs so slow tools can be measured later', async () => {
        // 旧日志没有耗时字段，只能靠时间戳差分（混入模型思考时间），无法定位慢工具
        const workspace = makeWorkspace();
        ToolLogger.log(workspace, {
            userId: 'u',
            toolName: 'run_powershell_command',
            args: { command: 'echo hi' },
            result: { status: 'success', code: 0 },
            traceId: 't-duration',
            durationMs: 1234,
        });
        await ToolLogger.flush(workspace);

        const [entry] = readEntries(workspace);
        expect(entry.durationMs).toBe(1234);
    });

    it('keeps at most 100 rotated log files', async () => {
        const workspace = makeWorkspace();
        const logDir = path.join(workspace, '.tools');
        fs.mkdirSync(logDir, { recursive: true });
        for (let i = 0; i < 105; i += 1) {
            const name = `tools.2026-01-01T00-00-${String(i).padStart(2, '0')}-000.log`;
            fs.writeFileSync(path.join(logDir, name), 'x');
            const mtime = new Date(2026, 0, 1, 0, 0, i);
            fs.utimesSync(path.join(logDir, name), mtime, mtime);
        }
        fs.writeFileSync(path.join(logDir, 'tools.log'), 'y'.repeat(1024 * 1024));

        ToolLogger.log(workspace, { userId: 'u', toolName: 'read_file', args: {}, traceId: 't2' });
        await ToolLogger.flush(workspace);

        const rotated = fs.readdirSync(logDir).filter((name) => /^tools\..+\.log$/.test(name));
        expect(rotated.length).toBe(100);
        // 保留最新的，删掉最旧的
        expect(rotated).toContain('tools.2026-01-01T00-00-104-000.log');
        expect(rotated).not.toContain('tools.2026-01-01T00-00-00-000.log');
        expect(readEntries(workspace)[0].traceId).toBe('t2');
    });

    it('serializes 200 writes per workspace without synchronous fs calls', async () => {
        const workspace = makeWorkspace();
        const syncSpies = [
            vi.spyOn(fs, 'appendFileSync'),
            vi.spyOn(fs, 'mkdirSync'),
            vi.spyOn(fs, 'statSync'),
            vi.spyOn(fs, 'renameSync'),
            vi.spyOn(fs, 'readdirSync'),
            vi.spyOn(fs, 'unlinkSync'),
        ];

        for (let index = 0; index < 200; index += 1) {
            ToolLogger.log(workspace, {
                userId: 'u', toolName: 'read_file', args: { index }, traceId: `t-${index}`,
            });
        }
        await ToolLogger.flush(workspace);

        const entries = readEntries(workspace);
        expect(entries).toHaveLength(200);
        expect(entries.map(entry => entry.traceId)).toEqual(
            Array.from({ length: 200 }, (_, index) => `t-${index}`),
        );
        for (const spy of syncSpies) expect(spy).not.toHaveBeenCalled();
    });
});
