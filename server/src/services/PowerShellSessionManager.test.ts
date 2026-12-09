import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, describe, expect, it } from 'vitest';
import {
    buildHostScript,
    PowerShellSessionManager,
    type PowerShellSessionScope,
} from '@/services/PowerShellSessionManager.js';

const manager = PowerShellSessionManager.getInstance();
const isWindows = process.platform === 'win32';
const uniqueUser = () => `ps-session-test-${Math.random().toString(36).slice(2)}`;
const scopeFor = (id: string) => ({ sessionId: id, sessionDir: path.join(tmpdir(), `${id}-dir`) });

interface RawHostResult {
    stdout: string[];
    stderr: string[];
    code: number;
}

async function startRawHost(scope: PowerShellSessionScope, nonce: string) {
    const script = buildHostScript(nonce);
    const child = spawn(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        {
            env: { ...process.env, AGENT_SESSION_ID: scope.sessionId, AGENT_SESSION_DIR: scope.sessionDir },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        },
    );
    const lines = createInterface({ input: child.stdout });
    let current: {
        id: string;
        result: RawHostResult;
        resolve: (result: RawHostResult) => void;
        timer: NodeJS.Timeout;
    } | null = null;
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
    });
    child.once('error', readyReject);
    lines.on('line', (line) => {
        if (line === `<<<AGENT_PS_READY:${nonce}>>>`) {
            readyResolve();
            return;
        }
        if (!current) return;
        const errorPrefix = `<<<AGENT_PS_E64:${nonce}:${current.id}:`;
        if (line.startsWith(errorPrefix) && line.endsWith('>>>')) {
            current.result.stderr.push(Buffer.from(line.slice(errorPrefix.length, -3), 'base64').toString('utf8'));
            return;
        }
        const endPrefix = `<<<AGENT_PS_END:${nonce}:${current.id}:`;
        if (line.startsWith(endPrefix) && line.endsWith('>>>')) {
            clearTimeout(current.timer);
            current.result.code = Number(line.slice(endPrefix.length, -3));
            const done = current;
            current = null;
            done.resolve(done.result);
            return;
        }
        if (line !== `<<<AGENT_PS_BEGIN:${nonce}:${current.id}>>>`) current.result.stdout.push(line);
    });
    await ready;
    return {
        send(payload: Record<string, unknown>): Promise<RawHostResult> {
            if (current) throw new Error('Raw host command already in flight');
            const id = String(payload.id);
            return new Promise<RawHostResult>((resolve, reject) => {
                const timer = setTimeout(() => {
                    current = null;
                    child.kill();
                    reject(new Error(`Raw host command timed out: ${id}`));
                }, 30_000);
                current = { id, result: { stdout: [], stderr: [], code: -1 }, resolve, timer };
                const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
                child.stdin.write(encoded + '\n', (error) => {
                    if (error) {
                        clearTimeout(timer);
                        current = null;
                        reject(error);
                    }
                });
            });
        },
        dispose() {
            child.kill();
        },
    };
}

describe.skipIf(!isWindows)('PowerShellSessionManager', () => {
    afterAll(() => manager.disposeAll());

    it('reuses one host across commands and isolates per-command state', async () => {
        const user = uniqueUser();
        const cwd = process.cwd();
        const before = manager.getStats().started;

        const first = await manager.run(scopeFor(user), {
            command: 'Write-Output "one"',
            cwd,
            timeout: 30_000,
        });
        const second = await manager.run(scopeFor(user), {
            command: 'Write-Output "two"',
            cwd,
            timeout: 30_000,
        });
        expect(first.stdout.toString()).toContain('one');
        expect(second.stdout.toString()).toContain('two');
        expect(first.status).toBe('success');
        expect(second.status).toBe('success');

        await manager.run(scopeFor(user), {
            command: '$agentLeak = "leak-value"; Write-Output "set"',
            cwd,
            timeout: 30_000,
        });
        const leak = await manager.run(scopeFor(user), {
            command: 'Write-Output ("leak=" + $agentLeak)',
            cwd,
            timeout: 30_000,
        });
        expect(leak.stdout.toString()).toContain('leak=');
        expect(leak.stdout.toString()).not.toContain('leak-value');

        const location = await manager.run(scopeFor(user), {
            command: '(Get-Location).Path',
            cwd,
            timeout: 30_000,
        });
        expect(location.stdout.toString()).toContain(cwd);

        const dir = await mkdtemp(path.join(tmpdir(), 'agent-ps-cwd-'));
        try {
            await writeFile(path.join(dir, 'probe.txt'), 'cwd-ok', 'utf8');
            const dotnet = await manager.run(scopeFor(user), {
                command: '[System.IO.File]::ReadAllText("probe.txt")',
                cwd: dir,
                timeout: 30_000,
            });
            expect(dotnet.stdout.toString()).toContain('cwd-ok');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }

        // 多条命令、不同 cwd，宿主进程始终只有一个
        expect(manager.getStats().started - before).toBe(1);
        manager.dispose(scopeFor(user));
    });

    it('captures stderr and exit codes, and restores env per command', async () => {
        const user = uniqueUser();

        const failed = await manager.run(scopeFor(user), {
            command: 'Write-Error "boom-error"',
            cwd: process.cwd(),
            timeout: 30_000,
        });
        expect(failed.stderr.toString()).toContain('boom-error');

        const nativeExit = await manager.run(scopeFor(user), {
            command: 'node -e "process.exit(3)"',
            cwd: process.cwd(),
            timeout: 30_000,
        });
        expect(nativeExit.code).toBe(3);
        expect(nativeExit.status).toBe('error');

        const withEnv = await manager.run(scopeFor(user), {
            command: 'Write-Output $env:AGENT_PS_TEST_ENV',
            cwd: process.cwd(),
            timeout: 30_000,
            extraEnv: { AGENT_PS_TEST_ENV: 'env-ok' },
        });
        expect(withEnv.stdout.toString()).toContain('env-ok');

        const withoutEnv = await manager.run(scopeFor(user), {
            command: 'Write-Output ("v=" + $env:AGENT_PS_TEST_ENV)',
            cwd: process.cwd(),
            timeout: 30_000,
        });
        expect(withoutEnv.stdout.toString()).toContain('v=');
        expect(withoutEnv.stdout.toString()).not.toContain('env-ok');

        await manager.run(scopeFor(user), {
            command: '$env:AGENT_PS_LEAK = "leaked"; Write-Output "set"',
            cwd: process.cwd(),
            timeout: 30_000,
        });
        const envLeak = await manager.run(scopeFor(user), {
            command: 'Write-Output ("leak=" + $env:AGENT_PS_LEAK)',
            cwd: process.cwd(),
            timeout: 30_000,
        });
        expect(envLeak.stdout.toString()).toContain('leak=');
        expect(envLeak.stdout.toString()).not.toContain('leaked');
        manager.dispose(scopeFor(user));
    });

    it('prewarms a session without running a command and reuses it', async () => {
        const user = uniqueUser();
        const before = manager.getStats().started;

        expect(await manager.prewarm(scopeFor(user))).toBe(true);
        expect(manager.isReady(scopeFor(user))).toBe(true);

        const result = await manager.run(scopeFor(user), {
            command: 'Write-Output "warm"',
            cwd: process.cwd(),
            timeout: 30_000,
        });
        expect(result.stdout.toString()).toContain('warm');
        expect(manager.getStats().started - before).toBe(1);
        manager.dispose(scopeFor(user));
    });

    it('kills and restarts the host after a timeout', async () => {
        const user = uniqueUser();
        const before = manager.getStats().started;

        const timedOut = await manager.run(scopeFor(user), {
            command: 'Start-Sleep -Seconds 30',
            cwd: process.cwd(),
            timeout: 300,
        });
        expect(timedOut.timedOut).toBe(true);
        expect(timedOut.status).toBe('error');

        const after = await manager.run(scopeFor(user), {
            command: 'Write-Output "alive"',
            cwd: process.cwd(),
            timeout: 30_000,
        });
        expect(after.status).toBe('success');
        expect(after.stdout.toString()).toContain('alive');
        expect(manager.getStats().started - before).toBe(2);
        manager.dispose(scopeFor(user));
    });

    it('honours abort signals and stays usable afterwards', async () => {
        const user = uniqueUser();
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 150);

        const aborted = await manager.run(scopeFor(user), {
            command: 'Start-Sleep -Seconds 30',
            cwd: process.cwd(),
            timeout: 30_000,
            abortSignal: controller.signal,
        });
        expect(aborted.aborted).toBe(true);
        expect(aborted.status).toBe('error');

        const next = await manager.run(scopeFor(user), {
            command: 'Write-Output "after-abort"',
            cwd: process.cwd(),
            timeout: 30_000,
        });
        expect(next.stdout.toString()).toContain('after-abort');
        manager.dispose(scopeFor(user));
    });

    it('binds host PID/env to explicit session scope and disposes only the selected session', async () => {
        const scopeA = scopeFor('powershell-session-a');
        const scopeB = scopeFor('powershell-session-b');
        const before = manager.getStats().started;
        const runAs = async (scope: typeof scopeA) => {
            const result = await manager.run(scope, {
                command: 'Write-Output ($PID.ToString() + "|" + $env:AGENT_SESSION_ID + "|" + $env:AGENT_SESSION_DIR)',
                cwd: process.cwd(),
                timeout: 30_000,
                // 调用方 env 不能覆盖宿主 session 身份。
                extraEnv: { AGENT_SESSION_ID: 'spoofed', AGENT_SESSION_DIR: 'spoofed' },
            });
            expect(result.status).toBe('success');
            return result.stdout.toString().trim().split('|');
        };
        try {
            const first = await runAs(scopeA);
            const second = await runAs(scopeB);
            const firstAgain = await runAs(scopeA);
            expect(Number(first[0])).toBeGreaterThan(0);
            expect(Number(second[0])).toBeGreaterThan(0);
            expect(second[0]).not.toBe(first[0]);
            expect(firstAgain).toEqual(first);
            expect(first.slice(1)).toEqual([scopeA.sessionId, scopeA.sessionDir]);
            expect(second.slice(1)).toEqual([scopeB.sessionId, scopeB.sessionDir]);
            expect(manager.getStats().started - before).toBe(2);

            manager.dispose(scopeA);
            expect(manager.isReady(scopeA)).toBe(false);
            expect(manager.isReady(scopeB)).toBe(true);
            expect((await runAs(scopeB))[0]).toBe(second[0]);
        } finally {
            manager.disposeAll();
        }
    });

    it('real bound hosts reject cross-session frames and isolate output files across dispose', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'agent-ps-bound-hosts-'));
        const scopeA = { sessionId: 'raw-session-a', sessionDir: path.join(root, 'a') };
        const scopeB = { sessionId: 'raw-session-b', sessionDir: path.join(root, 'b') };
        await Promise.all([mkdir(scopeA.sessionDir), mkdir(scopeB.sessionDir)]);
        const hostA = await startRawHost(scopeA, 'raw-a');
        const hostB = await startRawHost(scopeB, 'raw-b');
        const writeOutput = '$dir = Join-Path $env:AGENT_SESSION_DIR ".command"; New-Item -ItemType Directory -Force -Path $dir | Out-Null; $file = Join-Path $dir "output.txt"; Set-Content -LiteralPath $file -Value $env:AGENT_SESSION_ID; Write-Output $file';
        try {
            const mismatch = await hostA.send({
                id: 'cross-session', ...scopeB,
                command: 'Set-Content -LiteralPath (Join-Path $env:AGENT_SESSION_DIR "rejected.txt") -Value "must-not-run"',
                cwd: root, env: {},
            });
            expect(mismatch.code).toBe(1);
            expect(mismatch.stderr.join('\n')).toContain('session scope mismatch');
            await expect(readFile(path.join(scopeA.sessionDir, 'rejected.txt'), 'utf8')).rejects.toThrow();
            await expect(readFile(path.join(scopeB.sessionDir, 'rejected.txt'), 'utf8')).rejects.toThrow();

            const missing = await hostA.send({
                id: 'missing-scope', sessionDir: scopeA.sessionDir,
                command: 'Set-Content -LiteralPath (Join-Path $env:AGENT_SESSION_DIR "missing.txt") -Value "must-not-run"',
                cwd: root, env: {},
            });
            expect(missing.code).toBe(1);
            expect(missing.stderr.join('\n')).toContain('session scope mismatch');
            await expect(readFile(path.join(scopeA.sessionDir, 'missing.txt'), 'utf8')).rejects.toThrow();

            const [normalA, normalB] = await Promise.all([
                hostA.send({ id: 'normal-a', ...scopeA, command: writeOutput, cwd: root, env: {} }),
                hostB.send({ id: 'normal-b', ...scopeB, command: writeOutput, cwd: root, env: {} }),
            ]);
            expect(normalA.code).toBe(0);
            expect(normalB.code).toBe(0);
            const outputA = normalA.stdout.at(-1)?.trim() || '';
            const outputB = normalB.stdout.at(-1)?.trim() || '';
            expect(outputA).toBe(path.join(scopeA.sessionDir, '.command', 'output.txt'));
            expect(outputB).toBe(path.join(scopeB.sessionDir, '.command', 'output.txt'));
            expect(outputA).not.toBe(outputB);
            expect((await readFile(outputA, 'utf8')).trim()).toBe(scopeA.sessionId);
            expect((await readFile(outputB, 'utf8')).trim()).toBe(scopeB.sessionId);

            hostA.dispose();
            const afterDispose = await hostB.send({
                id: 'after-a-dispose', ...scopeB,
                command: 'Write-Output "b-still-alive"', cwd: root, env: {},
            });
            expect(afterDispose.code).toBe(0);
            expect(afterDispose.stdout.join('\n')).toContain('b-still-alive');
        } finally {
            hostA.dispose();
            hostB.dispose();
            await rm(root, { recursive: true, force: true });
        }
    });

    it('rejects missing session scope without a user/default fallback', async () => {
        await expect(manager.run({ sessionId: '', sessionDir: '' }, {
            command: 'Write-Output "must-not-run"',
            cwd: process.cwd(),
            timeout: 30_000,
        })).rejects.toThrow('禁止 user/default 退化');
        expect(() => manager.isReady({ sessionId: 'missing-dir', sessionDir: '' })).toThrow('禁止 user/default 退化');
    });

    it('routes exit statements and .ps1 scripts to one-shot spawn', () => {
        expect(PowerShellSessionManager.shouldUseSession('Get-ChildItem')).toBe(true);
        expect(PowerShellSessionManager.shouldUseSession('exit 1')).toBe(false);
        expect(PowerShellSessionManager.shouldUseSession('if ($x) { exit 2 }')).toBe(false);
        expect(PowerShellSessionManager.shouldUseSession('& .\\build.ps1')).toBe(false);
    });
});
