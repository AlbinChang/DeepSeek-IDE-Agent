import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';

interface Scope { sessionId: string; sessionDir: string }
interface Case { name: string; entry: string; protocolVersion: number; mismatchCode: string }

const repoRoot = path.resolve(process.cwd(), '..');
const cases: Case[] = [
    {
        name: 'DuckDB',
        entry: path.join(repoRoot, 'electron', 'dist', 'workers', 'duckdbWorker.cjs'),
        protocolVersion: 1,
        mismatchCode: 'AGENT_SESSION_MISMATCH',
    },
    {
        name: 'PostgreSQL',
        entry: path.join(repoRoot, 'electron', 'dist', 'workers', 'pgWorker.cjs'),
        protocolVersion: 1,
        mismatchCode: 'AGENT_SESSION_MISMATCH',
    },
    {
        name: 'ESB TCP',
        entry: path.join(repoRoot, 'electron', 'dist', 'workers', 'esbTcpWorker.cjs'),
        protocolVersion: 1,
        mismatchCode: 'E-SESSION-003',
    },
];

class RealWorker {
    private sequence = 0;
    private readonly messages: any[] = [];
    private readonly waiters = new Set<() => void>();
    public readonly child: ChildProcessWithoutNullStreams;
    public stderr = '';

    constructor(entry: string, root: string, private readonly scope: Scope, withScope = true) {
        this.child = spawn(process.execPath, [entry], {
            cwd: root,
            env: {
                ...process.env,
                ...(withScope ? {
                    AGENT_SESSION_ID: scope.sessionId,
                    AGENT_SESSION_DIR: scope.sessionDir,
                } : { AGENT_SESSION_ID: '', AGENT_SESSION_DIR: '' }),
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        }) as ChildProcessWithoutNullStreams;
        const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
        lines.on('line', (line) => {
            this.messages.push(JSON.parse(line));
            this.notify();
        });
        this.child.stderr.setEncoding('utf8');
        this.child.stderr.on('data', (chunk) => { this.stderr += String(chunk); });
    }

    private notify(): void {
        for (const wake of this.waiters) wake();
    }

    private async next(predicate: (message: any) => boolean, timeoutMs = 15_000): Promise<any> {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const index = this.messages.findIndex(predicate);
            if (index >= 0) return this.messages.splice(index, 1)[0];
            if (Date.now() >= deadline) throw new Error(`Worker message timeout; stderr=${this.stderr}`);
            await new Promise<void>((resolve) => {
                const wake = (): void => { clearTimeout(timer); this.waiters.delete(wake); resolve(); };
                const timer = setTimeout(wake, Math.min(250, deadline - Date.now()));
                this.waiters.add(wake);
            });
        }
    }

    public async ready(protocolVersion: number): Promise<any> {
        return await this.next((message) => message.type === 'ready' && message.protocolVersion === protocolVersion);
    }

    public async ping(scope = this.scope): Promise<any> {
        const id = ++this.sequence;
        this.child.stdin.write(`${JSON.stringify({
            id, op: 'ping', payload: {},
            agentSessionId: scope.sessionId, agentSessionDir: scope.sessionDir,
        })}\n`);
        return await this.next((message) => message.id === id);
    }

    public async mismatchedCancel(scope: Scope): Promise<any> {
        const id = ++this.sequence;
        this.child.stdin.write(`${JSON.stringify({
            type: 'cancel', id,
            agentSessionId: scope.sessionId, agentSessionDir: scope.sessionDir,
        })}\n`);
        return await this.next((message) => message.id === id);
    }

    public async stop(): Promise<void> {
        if (this.child.exitCode !== null || this.child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => this.child.once('exit', () => resolve()));
        this.child.stdin.end();
        const timer = setTimeout(() => this.child.kill(), 1_000);
        timer.unref?.();
        await exited.finally(() => clearTimeout(timer));
    }
}

const running: RealWorker[] = [];
let root: string;

afterEach(async () => {
    await Promise.all(running.splice(0).map((worker) => worker.stop().catch(() => undefined)));
    if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('real Agent tool Worker session handshake', () => {
    for (const item of cases) {
        it.skipIf(!existsSync(item.entry))(`${item.name}: same-scope reuse, cross-scope PID isolation and request rejection`, async () => {
            root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-session-real-worker-'));
            const scopeA = { sessionId: 'agent-a', sessionDir: path.join(root, 'sessions', 'a') };
            const scopeB = { sessionId: 'agent-b', sessionDir: path.join(root, 'sessions', 'b') };
            const workerA = new RealWorker(item.entry, root, scopeA);
            const workerB = new RealWorker(item.entry, root, scopeB);
            running.push(workerA, workerB);

            const readyA = await workerA.ready(item.protocolVersion);
            const readyB = await workerB.ready(item.protocolVersion);
            expect(readyA).toMatchObject({ agentSessionId: 'agent-a', agentSessionDir: scopeA.sessionDir });
            expect(readyB).toMatchObject({ agentSessionId: 'agent-b', agentSessionDir: scopeB.sessionDir });
            expect(readyA.pid).not.toBe(readyB.pid);

            const first = await workerA.ping();
            expect(first.ok).toBe(true);
            expect(first.result).toMatchObject({ agentSessionId: 'agent-a' });
            expect(first.result.pid ?? first.result.workerPid).toBe(readyA.pid);
            const repeated = await workerA.ping();
            expect(repeated.result.pid ?? repeated.result.workerPid).toBe(readyA.pid);

            const wrong = await workerA.ping(scopeB);
            expect(wrong).toMatchObject({ ok: false, error: { code: item.mismatchCode } });
            expect(await workerA.mismatchedCancel(scopeB)).toMatchObject({
                ok: false, error: { code: item.mismatchCode },
            });

            await workerA.stop();
            const survivor = await workerB.ping();
            expect(survivor.ok).toBe(true);
            expect(survivor.result.pid ?? survivor.result.workerPid).toBe(readyB.pid);
        }, 30_000);

        it.skipIf(!existsSync(item.entry))(`${item.name}: missing Agent scope fails at startup`, async () => {
            root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-session-required-'));
            const scope = { sessionId: 'agent-a', sessionDir: path.join(root, 'a') };
            const worker = new RealWorker(item.entry, root, scope, false);
            running.push(worker);
            const code = await new Promise<number | null>((resolve) => worker.child.once('exit', resolve));
            expect(code).not.toBe(0);
            expect(worker.stderr).toContain('AGENT_SESSION_ID and AGENT_SESSION_DIR are required');
        }, 15_000);
    }
});
