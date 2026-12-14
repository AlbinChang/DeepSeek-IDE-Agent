import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalWorkerCore, type TerminalPtyProcess } from './TerminalWorkerCore';
import type {
    MainToTerminalWorkerMessage,
    TerminalCreateResult,
    TerminalSnapshotResult,
    TerminalWorkerToMainMessage,
} from './terminalWorkerProtocol';

class FakePty implements TerminalPtyProcess {
    public readonly writes: string[] = [];
    public readonly resizes: Array<[number, number]> = [];
    public killed = false;
    private dataListener?: (data: string) => void;
    private exitListener?: (event: { exitCode: number }) => void;

    constructor(public readonly pid: number) {}
    onData(listener: (data: string) => void): void { this.dataListener = listener; }
    onExit(listener: (event: { exitCode: number }) => void): void { this.exitListener = listener; }
    write(data: string): void { this.writes.push(data); }
    resize(cols: number, rows: number): void { this.resizes.push([cols, rows]); }
    kill(): void { this.killed = true; }
    emitData(data: string): void { this.dataListener?.(data); }
    emitExit(exitCode = 0): void { this.exitListener?.({ exitCode }); }
}

const activeHosts: TerminalWorkerCore[] = [];
afterEach(() => {
    while (activeHosts.length) activeHosts.pop()?.dispose();
    vi.useRealTimers();
});

function setup(options: {
    platform?: NodeJS.Platform;
    outputBatchMs?: number;
    maxOutputBufferEntries?: number;
    maxOutputBufferChars?: number;
    loadError?: Error;
} = {}) {
    const ptys: FakePty[] = [];
    const sent: TerminalWorkerToMainMessage[] = [];
    const host = new TerminalWorkerCore({
        send: (message) => sent.push(message),
        defaultWorkDir: process.cwd(),
        platform: options.platform || 'win32',
        outputBatchMs: options.outputBatchMs ?? 0,
        maxOutputBufferEntries: options.maxOutputBufferEntries,
        maxOutputBufferChars: options.maxOutputBufferChars,
        loadPty: async () => {
            if (options.loadError) throw options.loadError;
            return {
                spawn: () => {
                    const pty = new FakePty(4000 + ptys.length);
                    ptys.push(pty);
                    return pty;
                },
            };
        },
    });
    activeHosts.push(host);
    return { host, ptys, sent };
}

function createMessage(sessionId: string, userId = 'user', workDir = process.cwd()): MainToTerminalWorkerMessage {
    return { type: 'terminal.create', requestId: `req-${sessionId}`, params: { sessionId, userId, workDir } };
}

function createResult(sent: TerminalWorkerToMainMessage[]): TerminalCreateResult {
    const message = sent.find((item) => item.type === 'terminal.create.result');
    if (!message) throw new Error('missing create result');
    return message.result;
}

async function snapshot(host: TerminalWorkerCore, sent: TerminalWorkerToMainMessage[], sessionId: string): Promise<TerminalSnapshotResult> {
    await host.handleMessage({ type: 'terminal.snapshot', requestId: `snapshot-${sessionId}`, sessionId });
    const message = sent.findLast((item) => item.type === 'terminal.snapshot.result' && item.requestId === `snapshot-${sessionId}`);
    if (!message) throw new Error('missing snapshot result');
    return message.result;
}

describe('TerminalWorkerCore', () => {
    it('在 Worker 创建 PowerShell，并透传输入和 resize', async () => {
        const { host, ptys, sent } = setup();
        await host.handleMessage(createMessage('a'));
        expect(createResult(sent)).toMatchObject({ success: true, sessionId: 'a', shellPid: 4000 });
        await host.handleMessage({ type: 'terminal.input', sessionId: 'a', data: 'Write-Output ok\r' });
        await host.handleMessage({ type: 'terminal.resize', sessionId: 'a', cols: 120, rows: 40 });
        expect(ptys[0].writes).toEqual(['Write-Output ok\r']);
        expect(ptys[0].resizes).toEqual([[120, 40]]);
        expect(host.getSessionCount()).toBe(1);
    });

    it('微批合并输出且保持顺序，退出前强制刷新', async () => {
        vi.useFakeTimers();
        const { host, ptys, sent } = setup({ outputBatchMs: 10 });
        await host.handleMessage(createMessage('a'));
        ptys[0].emitData('first');
        ptys[0].emitData(' second');
        expect(sent.filter((item) => item.type === 'terminal.output')).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(10);
        expect(sent.filter((item) => item.type === 'terminal.output')).toEqual([
            { type: 'terminal.output', sessionId: 'a', data: 'first second' },
        ]);
        ptys[0].emitData('tail');
        ptys[0].emitExit(7);
        expect(sent.slice(-2)).toEqual([
            { type: 'terminal.output', sessionId: 'a', data: 'tail' },
            { type: 'terminal.exit', sessionId: 'a', exitCode: 7 },
        ]);
    });

    it('主动销毁不发出 exit，也不会误重连', async () => {
        const { host, ptys, sent } = setup();
        await host.handleMessage(createMessage('a'));
        await host.handleMessage({ type: 'terminal.destroy', sessionId: 'a' });
        ptys[0].emitExit(0);
        expect(ptys[0].killed).toBe(true);
        expect(sent.some((item) => item.type === 'terminal.exit')).toBe(false);
        expect(host.getSessionCount()).toBe(0);
    });

    it('重复创建时旧 PTY 的迟到退出不能删除新会话', async () => {
        const { host, ptys, sent } = setup();
        await host.handleMessage(createMessage('same'));
        await host.handleMessage(createMessage('same'));
        expect(ptys[0].killed).toBe(true);
        ptys[0].emitExit(1);
        expect(host.getSessionCount()).toBe(1);
        expect(await snapshot(host, sent, 'same')).toMatchObject({ success: true, sessionId: 'same' });
        expect(sent.some((item) => item.type === 'terminal.exit')).toBe(false);
    });

    it('并发 create 同一 sessionId：先起的 PTY 必须被回收，不能留下无引用进程（第 65 轮 R65-1）', async () => {
        const { host, ptys } = setup();
        // 两条 create 同时下发（模拟前端超时重试：requestId 不同、sessionId 相同）
        const first: MainToTerminalWorkerMessage = {
            type: 'terminal.create',
            requestId: 'req-retry-1',
            params: { sessionId: 'same', userId: 'user', workDir: process.cwd() },
        };
        const second: MainToTerminalWorkerMessage = {
            type: 'terminal.create',
            requestId: 'req-retry-2',
            params: { sessionId: 'same', userId: 'user', workDir: process.cwd() },
        };
        await Promise.all([host.handleMessage(first), host.handleMessage(second)]);

        expect(ptys).toHaveLength(2);
        expect(ptys[0].killed).toBe(true);
        expect(host.getSessionCount()).toBe(1);
    });

    it('保留同用户同目录会话，切换目录时销毁旧目录会话', async () => {
        const { host, ptys } = setup();
        await host.handleMessage(createMessage('a', 'u1', process.cwd()));
        await host.handleMessage(createMessage('b', 'u1', process.cwd()));
        expect(host.getSessionCount()).toBe(2);
        await host.handleMessage(createMessage('c', 'u1', `${process.cwd()}/.`));
        // 字符串口径与原实现一致；规范化路径是否相同由调用方保证。
        expect(ptys[0].killed).toBe(true);
        expect(ptys[1].killed).toBe(true);
        expect(host.getSessionCount()).toBe(1);
    });

    it('回放缓冲同时受条目和字符数约束，并保留最新内容', async () => {
        const { host, ptys, sent } = setup({ maxOutputBufferEntries: 2, maxOutputBufferChars: 5 });
        await host.handleMessage(createMessage('a'));
        ptys[0].emitData('ab');
        ptys[0].emitData('cd');
        ptys[0].emitData('ef');
        expect(await snapshot(host, sent, 'a')).toMatchObject({
            success: true,
            outputBuffer: [{ data: 'cd' }, { data: 'ef' }],
        });
        ptys[0].emitData('0123456789');
        const result = await snapshot(host, sent, 'a');
        expect(result.success && result.outputBuffer.map((chunk) => chunk.data).join('')).toBe('56789');
    });

    it('创建失败返回可见错误，不在 Worker 中抛出未处理异常', async () => {
        const { host, sent } = setup({ loadError: new Error('pty unavailable') });
        await host.handleMessage(createMessage('bad'));
        expect(createResult(sent)).toEqual({ success: false, error: 'pty unavailable' });
        expect(host.getSessionCount()).toBe(0);
    });

    it('未知会话的输入、resize 和销毁是安全空操作', async () => {
        const { host, sent } = setup();
        await host.handleMessage({ type: 'terminal.input', sessionId: 'missing', data: 'x' });
        await host.handleMessage({ type: 'terminal.resize', sessionId: 'missing', cols: 80, rows: 24 });
        await host.handleMessage({ type: 'terminal.destroy', sessionId: 'missing' });
        expect(sent).toEqual([]);
    });

    it('shutdown 释放全部 PTY 和定时器', async () => {
        const { host, ptys } = setup();
        await host.handleMessage(createMessage('a'));
        await host.handleMessage(createMessage('b'));
        await host.handleMessage({ type: 'terminal.shutdown' });
        expect(ptys.every((pty) => pty.killed)).toBe(true);
        expect(host.getSessionCount()).toBe(0);
    });
});
