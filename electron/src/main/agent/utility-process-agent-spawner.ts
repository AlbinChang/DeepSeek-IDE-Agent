import { utilityProcess } from 'electron';
import { spawn } from 'node:child_process';
import type {
    AgentMainToWorkerMessage,
    AgentWorkerHandle,
    AgentWorkerSpawnRequest,
    AgentWorkerSpawner,
    AgentWorkerToMainMessage,
} from '@/session/workerProtocol.js';

const KILL_STEP_TIMEOUT_MS = 2_000;

export class UtilityProcessAgentSpawner implements AgentWorkerSpawner {
    private readonly handles = new Set<UtilityAgentWorkerHandle>();

    constructor(private readonly options: { entry: string; env?: NodeJS.ProcessEnv }) {}

    public spawn(request: AgentWorkerSpawnRequest): AgentWorkerHandle {
        const workerId = `agent-${request.session.sessionId}`;
        const child = utilityProcess.fork(this.options.entry, [], {
            serviceName: workerId,
            stdio: 'pipe',
            env: {
                ...Object.fromEntries(Object.entries(this.options.env || process.env).filter(([, value]) => typeof value === 'string')),
                AGENT_SESSION_ID: request.session.sessionId,
                AGENT_SESSION_DIR: request.sessionDir,
                SERVER_ROOT: request.paths.serverRoot,
                PROJECT_ROOT: request.paths.projectRoot,
                CONFIG_ROOT: request.paths.configRoot,
            } as Record<string, string>,
        });
        const handle = new UtilityAgentWorkerHandle(child, workerId);
        this.handles.add(handle);
        handle.onExit(() => this.handles.delete(handle));
        return handle;
    }

    public async shutdown(): Promise<void> {
        await Promise.all([...this.handles].map((handle) => handle.kill()));
        this.handles.clear();
    }
}

class UtilityAgentWorkerHandle implements AgentWorkerHandle {
    public readonly workerId: string;
    public pid?: number;
    private readonly messageListeners = new Set<(message: AgentWorkerToMainMessage) => void>();
    private readonly exitListeners = new Set<(code: number | null) => void>();
    private readonly exited: Promise<number | null>;
    private exitCode: number | null | undefined;
    private killPromise?: Promise<void>;
    private logTail = '';

    constructor(private readonly child: Electron.UtilityProcess, serviceName: string) {
        this.workerId = serviceName;
        this.pid = child.pid;
        this.exited = new Promise((resolve) => {
            child.on('exit', (code: number) => {
                this.exitCode = code;
                for (const listener of this.exitListeners) listener(code);
                resolve(code);
            });
        });
        child.on('spawn', () => { this.pid = child.pid; });
        child.on('message', (message: AgentWorkerToMainMessage) => {
            if (!message || (message.type !== 'response' && message.type !== 'event')) return;
            for (const listener of this.messageListeners) listener(message);
        });
        child.stdout?.on('data', (chunk) => { this.logTail = `${this.logTail}${String(chunk)}`.slice(-8000); });
        child.stderr?.on('data', (chunk) => { this.logTail = `${this.logTail}${String(chunk)}`.slice(-8000); });
    }

    public postMessage(message: AgentMainToWorkerMessage): void {
        this.child.postMessage(message);
    }

    public kill(): Promise<void> {
        if (this.exitCode !== undefined) return Promise.resolve();
        if (this.killPromise) return this.killPromise;
        this.killPromise = this.killAndWait();
        return this.killPromise;
    }

    private async killAndWait(): Promise<void> {
        if (this.pid && process.platform === 'win32') {
            try {
                const killer = spawn('taskkill', ['/PID', String(this.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                const taskkillDone = new Promise<void>((resolve, reject) => {
                    killer.once('error', reject);
                    killer.once('exit', () => resolve());
                });
                await withTimeout(taskkillDone, KILL_STEP_TIMEOUT_MS, 'taskkill');
            } catch {
                // child.kill below is the fallback when taskkill is unavailable or hangs.
            }
        }
        if (this.exitCode === undefined) {
            try { this.child.kill(); } catch { /* already exited */ }
        }
        if (await settles(withTimeout(this.exited, KILL_STEP_TIMEOUT_MS, 'worker exit'))) return;
        // A second kill is the final fallback. Never report success until Electron emits exit:
        // callers remove session directories only after this promise resolves.
        try { this.child.kill(); } catch { /* already exited */ }
        await withTimeout(this.exited, KILL_STEP_TIMEOUT_MS, 'worker exit after fallback kill');
    }

    public onMessage(listener: (message: AgentWorkerToMainMessage) => void): () => void {
        this.messageListeners.add(listener);
        return () => this.messageListeners.delete(listener);
    }

    public onExit(listener: (code: number | null) => void): () => void {
        this.exitListeners.add(listener);
        if (this.exitCode !== undefined) queueMicrotask(() => listener(this.exitCode ?? null));
        return () => this.exitListeners.delete(listener);
    }

    public getLogTail(): string {
        return this.logTail;
    }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
}

async function settles(promise: Promise<unknown>): Promise<boolean> {
    try { await promise; return true; } catch { return false; }
}
