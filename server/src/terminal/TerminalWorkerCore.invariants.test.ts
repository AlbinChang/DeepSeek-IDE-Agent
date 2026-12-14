/**
 * TerminalWorkerCore 不变式回归（第 82 轮）。
 *
 * 本轮检视终端 PTY 生命周期时核实了三条此前无独立用例的行为：
 * ① snapshot 必须返回输出缓冲的克隆（调用方改返回对象不能污染回放缓存）；
 * ② 空闲清理必须尊重「最近一次输入/输出」，不能把仍在使用的会话杀掉；
 * ③ 同 sessionId 重建会话时，旧 PTY 的迟到数据/退出不能作用到新会话上。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalWorkerCore, type TerminalPtyProcess } from './TerminalWorkerCore';
import type { MainToTerminalWorkerMessage, TerminalWorkerToMainMessage } from './terminalWorkerProtocol';

class FakePty implements TerminalPtyProcess {
    public readonly writes: string[] = [];
    public killed = false;
    private dataListener?: (data: string) => void;
    private exitListener?: (event: { exitCode: number }) => void;

    constructor(public readonly pid: number) {}
    onData(listener: (data: string) => void): void { this.dataListener = listener; }
    onExit(listener: (event: { exitCode: number }) => void): void { this.exitListener = listener; }
    write(data: string): void { this.writes.push(data); }
    resize(): void { /* not needed */ }
    kill(): void { this.killed = true; }
    emitData(data: string): void { this.dataListener?.(data); }
    emitExit(exitCode = 0): void { this.exitListener?.({ exitCode }); }
}

const activeHosts: TerminalWorkerCore[] = [];
afterEach(() => {
    while (activeHosts.length) activeHosts.pop()?.dispose();
    vi.useRealTimers();
});

function setup(options: { sessionTimeoutMs?: number } = {}) {
    const ptys: FakePty[] = [];
    const sent: TerminalWorkerToMainMessage[] = [];
    const host = new TerminalWorkerCore({
        send: (message) => sent.push(message),
        defaultWorkDir: process.cwd(),
        platform: 'win32',
        outputBatchMs: 0,
        sessionTimeoutMs: options.sessionTimeoutMs,
        loadPty: async () => ({
            spawn: () => {
                const pty = new FakePty(4000 + ptys.length);
                ptys.push(pty);
                return pty;
            },
        }),
    });
    activeHosts.push(host);
    return { host, ptys, sent };
}

function createMessage(sessionId: string): MainToTerminalWorkerMessage {
    return { type: 'terminal.create', requestId: `req-${sessionId}`, params: { sessionId, userId: 'u', workDir: process.cwd() } };
}

function snapshot(host: TerminalWorkerCore, sessionId: string): any {
    const sent: TerminalWorkerToMainMessage[] = [];
    const original = (host as any).options.send;
    (host as any).options.send = (message: TerminalWorkerToMainMessage) => sent.push(message);
    try {
        host.handleMessage({ type: 'terminal.snapshot', requestId: 'snap', sessionId } as any);
    } finally {
        (host as any).options.send = original;
    }
    return sent.find((item) => item.type === 'terminal.snapshot.result') as any;
}

describe('TerminalWorkerCore 不变式（第 82 轮）', () => {
    it('snapshot 返回输出缓冲副本，调用方修改不影响回放缓存', async () => {
        const { host, ptys } = setup();
        await host.handleMessage(createMessage('s-copy'));
        ptys[0].emitData('hello-world');

        const first = snapshot(host, 's-copy');
        expect(first.result.success).toBe(true);
        expect(first.result.outputBuffer).toHaveLength(1);
        first.result.outputBuffer[0].data = '<mutated>';

        const second = snapshot(host, 's-copy');
        expect(second.result.outputBuffer[0].data).toBe('hello-world');
    });

    it('空闲清理尊重最近输入：仍在写入的会话不会被 60s 清理杀掉', async () => {
        vi.useFakeTimers();
        const { host, ptys } = setup({ sessionTimeoutMs: 90_000 });
        await host.handleMessage(createMessage('s-idle'));
        expect(ptys).toHaveLength(1);

        // t=50s 用户仍在输入 → lastActivity 刷新
        await vi.advanceTimersByTimeAsync(50_000);
        await host.handleMessage({ type: 'terminal.input', sessionId: 's-idle', data: 'x' } as any);

        // t=120s：清理已跑过（60s 一次），但距最近活动只有 70s < 90s → 不能杀
        await vi.advanceTimersByTimeAsync(70_000);
        expect(ptys[0].killed).toBe(false);
        expect(snapshot(host, 's-idle').result.success).toBe(true);

        // t=240s：距最近活动 190s > 90s → 清理应销毁会话并 kill PTY
        await vi.advanceTimersByTimeAsync(120_000);
        expect(ptys[0].killed).toBe(true);
        expect(snapshot(host, 's-idle').result.success).toBe(false);
    });

    it('同 sessionId 重建后，旧 PTY 的迟到数据与退出不影响新会话', async () => {
        const { host, ptys } = setup();
        await host.handleMessage(createMessage('s-recreate'));
        ptys[0].emitData('old-output');
        await host.handleMessage(createMessage('s-recreate'));

        expect(ptys).toHaveLength(2);
        expect(ptys[0].killed).toBe(true);

        // 旧 PTY 迟到的事件
        ptys[0].emitData('late-from-old');
        ptys[0].emitExit(0);

        const snap = snapshot(host, 's-recreate');
        expect(snap.result.success).toBe(true);
        expect(snap.result.outputBuffer).toHaveLength(0);
        expect(ptys[1].killed).toBe(false);
    });
});