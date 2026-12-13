/**
 * bpy Python 子进程的守护者：启动、NDJSON 请求/响应、超时、崩溃检测与重启预算。
 * 本模块不依赖 Electron，可同时被 electron/src/workers/blenderWorker.ts 与测试直接使用。
 *
 * 取消/超时策略：bpy 的渲染与 exec 都阻塞在 C 层或用户代码里，Python 主循环无法响应
 * cancel 帧，因此超时或取消时先发 cancel，再在 grace 之后直接终止 Python 进程，
 * 下一次请求会按需重启（进程内场景随之丢失）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import {
    BLENDER_ERROR_CODES,
    BLENDER_MAX_MESSAGE_BYTES,
    BLENDER_PROTOCOL_VERSION,
    BlenderToolError,
    isBlenderPythonOperation,
    isBlenderWorkerMessage,
    resolveBlenderPythonReadyTimeoutMs,
    type BlenderPythonOperation,
    type BlenderWorkerMessage,
} from './blenderProtocol.js';
import { NdjsonLineDecoder, encodeNdjsonLine } from './ndjson.js';

export interface BlenderPythonReady {
    pid: number;
    runtime: string;
    bpyVersion?: string;
    protocolVersion: number;
}

export interface BlenderPythonProcessOptions {
    /** venv 里的 python 可执行文件。 */
    pythonPath: string;
    /** bpy_worker.py 的绝对路径。 */
    scriptPath: string;
    /** 受限工作目录：作为子进程 cwd，也是 Python 侧写操作的边界。 */
    workDir: string;
    args?: string[];
    env?: NodeJS.ProcessEnv;
    /** 从 spawn 到收到 Python 侧 ready 的上限（含 import bpy）。 */
    readyTimeoutMs?: number;
    /** stop() 等待 Python 自行退出的时间，超时后强杀。 */
    stopGraceMs?: number;
    /** 超时/取消时发完 cancel 到强杀之间的等待。 */
    cancelGraceMs?: number;
    maxRestartsInWindow?: number;
    restartWindowMs?: number;
    onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface PendingRequest {
    finish: (error?: Error, value?: unknown) => void;
    timer?: NodeJS.Timeout;
    onAbort?: () => void;
    /** 请求所属子进程：旧进程迟到的 exit 只能拒绝它自己的 pending，不能误伤重启后的新请求。 */
    child?: import('node:child_process').ChildProcessWithoutNullStreams;
}

const DEFAULT_STOP_GRACE_MS = 1_500;
const DEFAULT_CANCEL_GRACE_MS = 300;
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_RESTART_WINDOW_MS = 60_000;
const STDERR_TAIL_CHARS = 8_000;

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
}

export class BlenderPythonProcess {
    private readonly options: Required<Pick<BlenderPythonProcessOptions,
        'readyTimeoutMs' | 'stopGraceMs' | 'cancelGraceMs' | 'maxRestartsInWindow' | 'restartWindowMs'>> &
        Pick<BlenderPythonProcessOptions, 'pythonPath' | 'scriptPath' | 'workDir' | 'args' | 'env' | 'onLog'>;
    private child?: ChildProcessWithoutNullStreams;
    private startPromise?: Promise<BlenderPythonReady>;
    private readyInfo?: BlenderPythonReady;
    private stopPromise?: Promise<void>;
    private stopping = false;
    private sequence = 0;
    private readonly pending = new Map<number, PendingRequest>();
    private restarts: number[] = [];
    private stderrTail = '';
    private killTimer?: NodeJS.Timeout;

    constructor(options: BlenderPythonProcessOptions) {
        this.options = {
            readyTimeoutMs: options.readyTimeoutMs ?? resolveBlenderPythonReadyTimeoutMs(),
            stopGraceMs: options.stopGraceMs
                ?? readEnvInt('BLENDER_PYTHON_STOP_GRACE_MS', DEFAULT_STOP_GRACE_MS, 0, 60_000),
            cancelGraceMs: options.cancelGraceMs
                ?? readEnvInt('BLENDER_PYTHON_CANCEL_GRACE_MS', DEFAULT_CANCEL_GRACE_MS, 0, 10_000),
            maxRestartsInWindow: options.maxRestartsInWindow ?? DEFAULT_MAX_RESTARTS,
            restartWindowMs: options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS,
            pythonPath: options.pythonPath,
            scriptPath: options.scriptPath,
            workDir: options.workDir,
            args: options.args,
            env: options.env,
            onLog: options.onLog,
        };
    }

    public isRunning(): boolean {
        return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
    }
    public pid(): number | undefined { return this.child?.pid; }
    public ready(): BlenderPythonReady | undefined { return this.readyInfo; }
    public stderr(): string { return this.stderrTail; }

    /** 启动（幂等）。已有进程时复用同一个启动 Promise。 */
    public async start(): Promise<BlenderPythonReady> {
        if (this.stopPromise) await this.stopPromise;
        if (this.child && this.startPromise) return this.startPromise;
        if (!this.startPromise) {
            this.startPromise = this.spawnProcess().catch((error) => {
                this.startPromise = undefined;
                throw error;
            });
        }
        return this.startPromise;
    }

    /**
     * 向 Python 发送一条请求并等待响应。调用方应串行调用：Python 主循环同步处理，
     * 排队中的请求会算进各自的超时。
     */
    public async request(
        op: BlenderPythonOperation,
        payload: Record<string, unknown>,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<unknown> {
        if (!isBlenderPythonOperation(op)) {
            throw new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `不支持的 Blender 操作：${String(op)}`);
        }
        if (signal?.aborted) {
            throw new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。');
        }
        await this.start();
        if (signal?.aborted) {
            throw new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。');
        }
        const child = this.child;
        if (!child) {
            throw new BlenderToolError(
                BLENDER_ERROR_CODES.workerExited,
                'Blender Python 进程未运行。',
                this.stderrTail.slice(-2_000),
            );
        }
        const id = ++this.sequence;
        return new Promise<unknown>((resolve, reject) => {
            const finish = (error?: Error, value?: unknown) => {
                if (entry.timer) clearTimeout(entry.timer);
                this.pending.delete(id);
                if (signal && entry.onAbort) signal.removeEventListener('abort', entry.onAbort);
                if (error) reject(error); else resolve(value);
            };
            const abort = (error: BlenderToolError) => {
                this.write({ type: 'cancel', id });
                // Python 无法在阻塞的 C 调用或 exec 中响应 cancel：宽限期后强杀。
                // 必须在 finish 之后排程，否则待强杀会被 finish 的清理逻辑取消。
                finish(error);
                this.scheduleKill();
            };
            const entry: PendingRequest = { finish, child: this.child };
            entry.timer = setTimeout(() => abort(new BlenderToolError(
                BLENDER_ERROR_CODES.timeout,
                `Blender ${op} 超时（${Math.round(timeoutMs / 1000)}s），已终止 Python 进程。`,
                this.stderrTail.slice(-2_000),
            )), timeoutMs);
            entry.timer.unref?.();
            entry.onAbort = () => abort(new BlenderToolError(
                BLENDER_ERROR_CODES.cancelled,
                'Blender 请求已取消，已终止 Python 进程。',
            ));
            if (signal) signal.addEventListener('abort', entry.onAbort, { once: true });
            this.pending.set(id, entry);
            if (!this.write({ id, op, payload, timeoutMs })) {
                finish(new BlenderToolError(
                    BLENDER_ERROR_CODES.workerExited,
                    'Blender Python 进程管道已关闭。',
                    this.stderrTail.slice(-2_000),
                ));
            }
        });
    }

    /** 取消当前在途请求（worker 侧按父请求 id 命中时调用）。 */
    public cancelAll(reason = 'Blender 请求已取消，已终止 Python 进程。'): void {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) {
            if (entry.timer) clearTimeout(entry.timer);
            entry.finish(new BlenderToolError(BLENDER_ERROR_CODES.cancelled, reason, this.stderrTail.slice(-2_000)));
        }
        if (entries.length > 0) this.scheduleKill();
    }

    public async stop(): Promise<void> {
        if (this.stopPromise) return this.stopPromise;
        const child = this.child;
        if (!child) {
            this.startPromise = undefined;
            return;
        }
        this.stopping = true;
        this.stopPromise = (async () => {
            this.clearKillTimer();
            if (child.exitCode === null && child.signalCode === null) {
                // 先请求干净退出，宽限期后强杀。
                this.write({ id: ++this.sequence, op: 'shutdown' });
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(() => {
                        this.terminate(child);
                        resolve();
                    }, this.options.stopGraceMs);
                    timer.unref?.();
                    child.once('exit', () => { clearTimeout(timer); resolve(); });
                    child.once('error', () => { clearTimeout(timer); resolve(); });
                });
                this.terminate(child);
            }
            // 宽限到期先返回时旧进程可能仍在退出：立即脱钩并拒绝它的在途请求，
            // 保证下一次 start() 启动新进程，而不是把请求写给垂死进程后被旧 exit 拒绝。
            if (this.child === child) {
                this.child = undefined;
                this.startPromise = undefined;
                this.readyInfo = undefined;
            }
            this.rejectFor(child, new BlenderToolError(
                BLENDER_ERROR_CODES.workerExited,
                'Blender Python 进程已停止。下次请求会自动重启。',
                this.stderrTail.slice(-2_000),
            ));
        })().finally(() => { this.stopPromise = undefined; });
        return this.stopPromise;
    }

    private async spawnProcess(): Promise<BlenderPythonReady> {
        this.stopping = false;
        const now = Date.now();
        this.restarts = this.restarts.filter((timestamp) => now - timestamp < this.options.restartWindowMs);
        if (this.restarts.length >= this.options.maxRestartsInWindow) {
            throw new BlenderToolError(
                BLENDER_ERROR_CODES.unavailable,
                'Blender Python 进程崩溃过于频繁，已暂停重启。',
                this.stderrTail.slice(-2_000),
            );
        }
        for (const [label, target] of [
            ['Blender 专用 Python', this.options.pythonPath],
            ['bpy Worker 脚本', this.options.scriptPath],
            ['受限工作目录', this.options.workDir],
        ] as const) {
            if (!fs.existsSync(target)) {
                throw new BlenderToolError(BLENDER_ERROR_CODES.unavailable, `未找到${label}：${target}`);
            }
        }

        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(this.options.env || {}),
            PYTHONUNBUFFERED: '1',
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
            BLENDER_WORKER_PROTOCOL_VERSION: String(BLENDER_PROTOCOL_VERSION),
        };
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(
                this.options.pythonPath,
                ['-u', ...(this.options.args || []), this.options.scriptPath],
                { cwd: this.options.workDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
            );
        } catch (error) {
            throw new BlenderToolError(
                BLENDER_ERROR_CODES.unavailable,
                `启动 Blender Python 进程失败：${(error as Error)?.message || String(error)}`,
                String((error as Error)?.stack || ''),
            );
        }
        this.child = child;
        this.readyInfo = undefined;
        this.stderrTail = '';
        this.appendStderr(`spawn pid=${child.pid ?? 'unknown'} python=${this.options.pythonPath}\n`);

        child.stderr.on('data', (chunk: Buffer) => { this.appendStderr(chunk.toString('utf8')); });
        // stdin 在子进程退出后会抛 EPIPE；没有监听会变成未捕获异常。
        child.stdin.on('error', () => { /* pipe closed */ });
        child.on('error', (error) => {
            this.appendStderr(`\nchild error: ${error.message}\n`);
            this.rejectAll(new BlenderToolError(
                BLENDER_ERROR_CODES.unavailable,
                `Blender Python 进程启动失败：${error.message}`,
                this.stderrTail.slice(-2_000),
            ));
        });

        const decoder = new NdjsonLineDecoder({ maxLineBytes: BLENDER_MAX_MESSAGE_BYTES });
        child.stdout.on('data', (chunk: Buffer) => {
            for (const item of decoder.push(chunk)) {
                if (!item.ok) {
                    this.options.onLog?.('warn', `dropped ${item.reason} Python IPC line${item.raw ? `: ${item.raw.slice(0, 300)}` : ''}`);
                    continue;
                }
                if (isBlenderWorkerMessage(item.value)) this.handleMessage(item.value);
                else this.options.onLog?.('warn', 'dropped Python IPC message with invalid shape');
            }
        });

        const ready = new Promise<BlenderPythonReady>((resolve, reject) => {
            const timer = setTimeout(() => reject(new BlenderToolError(
                BLENDER_ERROR_CODES.timeout,
                `Blender Python 进程启动超时（${this.options.readyTimeoutMs}ms）。`,
                this.stderrTail.slice(-2_000),
            )), this.options.readyTimeoutMs);
            timer.unref?.();
            this.readyResolve = (info) => { clearTimeout(timer); resolve(info); };
            this.readyReject = (error) => { clearTimeout(timer); reject(error); };
        });

        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
            if (this.child !== child) return;
            this.child = undefined;
            this.startPromise = undefined;
            this.readyInfo = undefined;
            this.clearKillTimer();
            this.readyReject?.(new BlenderToolError(
                BLENDER_ERROR_CODES.unavailable,
                `Blender Python 进程在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）。`,
                this.stderrTail.slice(-2_000),
            ));
            this.readyResolve = undefined;
            this.readyReject = undefined;
            if (!this.stopping) this.restarts.push(Date.now());
            // 只拒绝绑定该进程的请求：stop() 宽限到期后可能已启动新进程，旧 exit 不得误伤新请求。
            this.rejectFor(child, new BlenderToolError(
                BLENDER_ERROR_CODES.workerExited,
                `Blender Python 进程退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）。下次请求会自动重启。`,
                this.stderrTail.slice(-2_000),
            ));
        };
        child.once('exit', onExit);
        child.once('close', (code, signal) => {
            // spawn 失败时可能只有 close 没有 exit。
            if (this.child === child) onExit(code, signal);
        });

        try {
            return await ready;
        } catch (error) {
            this.terminate(child);
            throw error;
        }
    }

    private readyResolve?: (info: BlenderPythonReady) => void;
    private readyReject?: (error: BlenderToolError) => void;

    private handleMessage(message: BlenderWorkerMessage): void {
        if ('type' in message) {
            if (message.type === 'ready') {
                const info: BlenderPythonReady = {
                    pid: message.pid,
                    runtime: message.runtime,
                    bpyVersion: message.bpyVersion,
                    protocolVersion: message.protocolVersion,
                };
                this.readyInfo = info;
                this.readyResolve?.(info);
                this.readyResolve = undefined;
                this.readyReject = undefined;
                return;
            }
            // progress 只在 worker → 父进程方向使用，Python 侧不会发送；收到即忽略。
            if (message.type === 'progress') return;
            this.appendStderr(`[bpy-worker ${message.level}] ${message.message}\n`);
            this.options.onLog?.(message.level, message.message);
            return;
        }
        const entry = this.pending.get(message.id);
        if (!entry) return;
        if (message.ok) {
            entry.finish(undefined, message.result);
        } else {
            entry.finish(new BlenderToolError(
                message.error?.code || BLENDER_ERROR_CODES.error,
                message.error?.message || 'Blender 执行失败。',
                message.error?.detail ? String(message.error.detail) : undefined,
            ));
        }
        // Python 在宽限期内回了包（说明它没有卡死），取消待执行的强杀。
        if (this.pending.size === 0) this.clearKillTimer();
    }

    private appendStderr(text: string): void {
        this.stderrTail = `${this.stderrTail}${text}`.slice(-STDERR_TAIL_CHARS);
    }

    private rejectAll(error: BlenderToolError): void {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) entry.finish(error);
    }

    /** 只拒绝绑定到指定子进程的请求：旧进程迟到的 exit 不能波及重启后的新进程请求。 */
    private rejectFor(child: import('node:child_process').ChildProcessWithoutNullStreams, error: BlenderToolError): void {
        for (const [id, entry] of Array.from(this.pending.entries())) {
            if (entry.child !== child) continue;
            this.pending.delete(id);
            entry.finish(error);
        }
    }

    private write(message: Record<string, unknown>): boolean {
        const child = this.child;
        if (!child || child.stdin.destroyed || !child.stdin.writable) return false;
        try {
            child.stdin.write(encodeNdjsonLine(message));
            return true;
        } catch {
            return false;
        }
    }

    private scheduleKill(): void {
        this.clearKillTimer();
        const child = this.child;
        if (!child) return;
        this.killTimer = setTimeout(() => {
            this.killTimer = undefined;
            this.terminate(child);
        }, this.options.cancelGraceMs);
        this.killTimer.unref?.();
        // 超时/取消已决定强杀：立即脱钩，下一次 start() 会启动新进程；
        // 否则重试会被写进垂死进程，随后被旧 exit 以 WORKER_EXITED 拒绝。
        if (this.child === child) {
            this.child = undefined;
            this.startPromise = undefined;
            this.readyInfo = undefined;
        }
    }

    private clearKillTimer(): void {
        if (this.killTimer) clearTimeout(this.killTimer);
        this.killTimer = undefined;
    }

    private terminate(child: ChildProcessWithoutNullStreams): void {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
            if (process.platform === 'win32' && child.pid) {
                const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                    windowsHide: true, stdio: 'ignore',
                });
                killer.on('error', () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
            } else {
                child.kill('SIGKILL');
            }
        } catch { /* already exited */ }
    }
}
