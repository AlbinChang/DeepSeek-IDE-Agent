import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { ChildProcessPlaywrightSpawner } from '@/services/childProcessPlaywrightSpawner.js';
import type {
    PlaywrightWorkerHandle,
    WorkerToMainMessage,
} from '@/services/playwrightWorkerProtocol.js';

const entry = path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'playwrightMcpWorker.cjs');

function waitForMessage(
    handle: PlaywrightWorkerHandle,
    predicate: (message: WorkerToMainMessage) => boolean,
    timeoutMs = 10_000,
): Promise<WorkerToMainMessage> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            offMessage();
            offExit();
            reject(new Error('Timed out waiting for Playwright worker message'));
        }, timeoutMs);
        const offMessage = handle.onMessage((message) => {
            if (!predicate(message)) return;
            clearTimeout(timer);
            offMessage();
            offExit();
            resolve(message);
        });
        const offExit = handle.onExit((code) => {
            clearTimeout(timer);
            offMessage();
            offExit();
            reject(new Error(`Playwright worker exited before message (code=${code})`));
        });
    });
}

function waitForExit(handle: PlaywrightWorkerHandle, timeoutMs = 5_000): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            off();
            resolve();
        }, timeoutMs);
        const off = handle.onExit(() => {
            clearTimeout(timer);
            off();
            resolve();
        });
    });
}

async function stop(handle: PlaywrightWorkerHandle): Promise<void> {
    const exited = waitForExit(handle);
    handle.kill();
    await exited;
}

describe.skipIf(!existsSync(entry))('ChildProcessPlaywrightSpawner real process isolation', () => {
    it('uses different PIDs per session and keeps B responsive after A is killed', async () => {
        const spawner = new ChildProcessPlaywrightSpawner({ entry, env: process.env });
        const base = { userId: 'u1', workspaceRoot: process.cwd(), scopeKind: 'session' as const };
        const workerA = spawner.spawn({ ...base, sessionId: 'session-a', sessionDir: path.resolve('a') });
        const workerB = spawner.spawn({ ...base, sessionId: 'session-b', sessionDir: path.resolve('b') });
        try {
            const [readyA, readyB] = await Promise.all([
                waitForMessage(workerA, (message) => message.type === 'worker.ready'),
                waitForMessage(workerB, (message) => message.type === 'worker.ready'),
            ]);
            expect(readyA).toMatchObject({
                type: 'worker.ready', sessionId: 'session-a', sessionDir: path.resolve('a'), pid: workerA.pid,
            });
            expect(readyB).toMatchObject({
                type: 'worker.ready', sessionId: 'session-b', sessionDir: path.resolve('b'), pid: workerB.pid,
            });
            expect(workerA.pid).toBeTypeOf('number');
            expect(workerB.pid).toBeTypeOf('number');
            expect(workerA.pid).not.toBe(workerB.pid);

            const exitedA = waitForExit(workerA);
            workerA.kill();
            await exitedA;

            const pong = waitForMessage(workerB, (message) => (
                message.type === 'worker.pong' && message.seq === 42
            ));
            workerB.postMessage({ type: 'worker.ping', seq: 42 });
            await pong;
        } finally {
            await Promise.all([stop(workerA), stop(workerB)]);
        }
    }, 30_000);

    it('rejects mismatched connect/call/cancel/dispose without executing them', async () => {
        const spawner = new ChildProcessPlaywrightSpawner({ entry, env: process.env });
        const worker = spawner.spawn({
            sessionId: 'session-a', scopeKind: 'session', userId: 'u1', workspaceRoot: process.cwd(),
        });
        try {
            await waitForMessage(worker, (message) => message.type === 'worker.ready');
            const requests = [
                {
                    type: 'mcp.connect', requestId: 'wrong-connect', sessionId: 'session-b',
                    config: { command: process.execPath, args: [], cwd: process.cwd(), env: {} },
                },
                {
                    type: 'mcp.call', requestId: 'wrong-call', sessionId: 'session-b',
                    name: 'browser_snapshot', args: {}, timeoutMs: 1000,
                },
                {
                    type: 'mcp.cancel', requestId: 'wrong-cancel', sessionId: 'session-b',
                    targetRequestId: 'local-call',
                },
                { type: 'mcp.dispose', requestId: 'wrong-dispose', sessionId: 'session-b' },
            ];
            for (const request of requests) {
                const resultPromise = waitForMessage(worker, (message) => (
                    message.type === 'mcp.result' && message.requestId === request.requestId
                ));
                worker.postMessage(request as any);
                await expect(resultPromise).resolves.toMatchObject({
                    ok: false,
                    code: 'session_scope_mismatch',
                    error: expect.stringContaining('操作未执行'),
                });
            }

            // 错配 cancel 不得取消本 Worker 中同名 requestId；未连接错误证明 call 进入了本 session 的常规校验。
            const localCall = waitForMessage(worker, (message) => (
                message.type === 'mcp.result' && message.requestId === 'local-call'
            ));
            worker.postMessage({
                type: 'mcp.call', requestId: 'local-call', sessionId: 'session-a',
                name: 'browser_snapshot', args: {}, timeoutMs: 1000,
            });
            await expect(localCall).resolves.toMatchObject({ ok: false, code: 'mcp_not_connected' });

            const pong = waitForMessage(worker, (message) => message.type === 'worker.pong');
            worker.postMessage({ type: 'worker.ping', seq: 7 });
            await pong;
        } finally {
            await stop(worker);
        }
    }, 30_000);

    it('exits nonzero when both session env variables are missing', async () => {
        const env = { ...process.env, PLAYWRIGHT_SESSION_ID: '', AGENT_SESSION_ID: '' };
        const child = fork(entry, [], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        const exitCode = await new Promise<number | null>((resolve, reject) => {
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                reject(new Error('Worker did not exit after session env validation failed'));
            }, 10_000);
            child.once('error', (error) => {
                clearTimeout(timer);
                reject(error);
            });
            child.once('exit', (code) => {
                clearTimeout(timer);
                resolve(code);
            });
        });
        expect(exitCode).not.toBe(0);
        expect(exitCode).not.toBeNull();
    }, 15_000);
});
