/**
 * PowerShellSession idle 计时器单元测试（第 70 轮 R70-1）。
 *
 * 不拉起 PowerShell：只验证计时器语义。
 * 旧实现只有在 pump 结束才 touch()，新命令若落在 idle 到点前几毫秒、启动又慢，
 * 计时器会在启动/排队期间触发 dispose('idle')，把命令误判为“会话已释放”。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PowerShellSession } from '@/services/PowerShellSessionManager.js';

const SCOPE = { sessionId: 'ps-idle-test', sessionDir: 'D:/tmp/ps-idle-test' } as any;
const IDLE_MS = 30_000;

function newSession(onDispose: (session: any) => void = () => undefined) {
    return new PowerShellSession('idle-test-key', SCOPE, onDispose as any) as any;
}

describe('PowerShellSession idle 计时器（第 70 轮 R70-1）', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubEnv('AGENT_POWERSHELL_SESSION_IDLE_MS', String(IDLE_MS));
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
    });

    it('空闲到点释放会话', () => {
        const disposedSessions: unknown[] = [];
        const session = newSession((target) => disposedSessions.push(target));
        session.touch();
        expect(session.idleTimer).toBeTruthy();

        vi.advanceTimersByTime(IDLE_MS);
        expect(session.disposed).toBe(true);
        expect(disposedSessions).toHaveLength(1);
    });

    it('入队瞬间撤销 idle 计时器：启动/排队期间不会被 idle 释放', () => {
        const session = newSession();
        session.touch();
        // 用 stub 顶掉 pump，避免真的 spawn PowerShell；只验证计时器被撤销
        session.pump = () => undefined;
        session.enqueue({ command: 'echo hi', timeout: 5_000 } as any).catch(() => undefined);

        expect(session.idleTimer).toBeNull();
        vi.advanceTimersByTime(IDLE_MS);
        expect(session.disposed).toBe(false);
    });

    it('计时器到点时若正忙则延后释放（兜底守卫）', () => {
        const session = newSession();
        session.touch();
        session.current = { fake: true }; // 模拟命令执行中
        vi.advanceTimersByTime(IDLE_MS);
        expect(session.disposed).toBe(false);
        // 忙时不重排计时器；命令结束后由 pump/touch 重新计时
        expect(session.idleTimer).toBeNull();
        session.current = null;
    });
});
