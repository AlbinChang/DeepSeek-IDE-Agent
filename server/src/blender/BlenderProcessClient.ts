/**
 * Blender Worker 调度客户端：只负责队列、IPC、超时兜底与生命周期，不加载 bpy。
 * 当前进程是一会话一 Agent worker，因此本单例也是该会话唯一的 Blender worker。
 *
 * 超时口径：worker 内的 Python 看门狗按 timeoutMs 判定并回 BLENDER_TIMEOUT；
 * 这里的定时器只是 worker 整体卡死时的兜底（timeoutMs + BACKSTOP_SLACK_MS）。
 * worker 上报 progress(python-start) 时，仅对该请求放宽一次，补上 Python 启动（含 import bpy）上限；
 * 热态请求与挂死检测仍按原口径快速判定。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';
import { BLENDER_ERROR_CODES, BLENDER_MAX_MESSAGE_BYTES, BLENDER_PROTOCOL_VERSION, BlenderToolError, isBlenderPythonOperation, isBlenderWorkerMessage, normalizeBlenderTimeout, resolveBlenderPythonReadyTimeoutMs, type BlenderExportGlbRequest, type BlenderExportGlbResult, type BlenderImportAssetRequest, type BlenderImportAssetResult, type BlenderInfoResult, type BlenderPythonOperation, type BlenderRenderAnimationRequest, type BlenderRenderAnimationResult, type BlenderRenderRequest, type BlenderRenderResult, type BlenderRunPythonResult, type BlenderWorkerMessage, } from './blenderProtocol.js';
import { NdjsonLineDecoder, encodeNdjsonLine } from './ndjson.js';
export interface BlenderProcessClientOptions {
    entryPath?: string;
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
    pythonPath?: string;
    scriptPath?: string;
    workDir?: string;
    /** 空闲多久后停止 worker（释放 Python 进程内存）；0 表示常驻。 */
    idleTimeoutMs?: number;
    maxQueueSize?: number;
    readyTimeoutMs?: number;
}
export interface BlenderRequestOptions {
    timeoutMs?: number;
    /** 受限工作目录；省略时取 client 配置或当前目录。 */
    workDir?: string;
    signal?: AbortSignal;
}
interface PendingRequest {
    finish: (error?: Error, value?: unknown) => void;
    timer?: NodeJS.Timeout;
    onAbort?: () => void;
    /** 请求所属子进程：旧进程迟到的 exit 只能拒绝它自己的 pending，不能误伤重启后的新请求。 */
    child?: ChildProcessWithoutNullStreams;
    /** 本请求的操作超时（worker 侧据此判定） */
    timeoutMs: number;
    /** 是否已因 python-start 放宽过兜底（每条请求最多一次） */
    extended: boolean;
    /** 重设兜底定时器 */
    armTimer?: (ms: number) => void;
}
const DEFAULT_IDLE_TIMEOUT_MS = 600000;
const DEFAULT_READY_TIMEOUT_MS = 15000;
const DEFAULT_MAX_QUEUE = 8;
const RESTART_WINDOW_MS = 60000;
const MAX_RESTARTS_IN_WINDOW = 5;
const STOP_GRACE_MS = 1000;
const BACKSTOP_SLACK_MS = 5000;
const STDERR_TAIL_CHARS = 8000;
function readEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw))
        return fallback;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
}
function firstExisting(candidates: string[]): string | null { for (const candidate of candidates) { if (!candidate)
            continue;
        try { if (fs.existsSync(candidate))
                return candidate;
        } catch { continue;
        }
    }
    return null;
}
function projectRoots(): string[] { return [process.env.ELECTRON_PROJECT_ROOT, PROJECT_ROOT, process.cwd()]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
}
export function resolveBlenderWorkerEntry(explicit?: string): string | null { const candidates: string[] = [];
    if (explicit)
        candidates.push(explicit);
    if (process.env.BLENDER_WORKER_ENTRY)
        candidates.push(process.env.BLENDER_WORKER_ENTRY);
    if (process.resourcesPath)
        candidates.push(path.join(process.resourcesPath, 'workers', 'blenderWorker.cjs'));
    for (const root of projectRoots()) {
        candidates.push(path.join(root, 'electron', 'dist', 'workers', 'blenderWorker.cjs'), path.join(root, 'dist', 'workers', 'blenderWorker.cjs'), path.join(root, 'resources', 'workers', 'blenderWorker.cjs'));
    }
    return firstExisting(candidates);
}
export function resolveBlenderPython(explicit?: string): string | null { const candidates: string[] = [];
    if (explicit)
        candidates.push(explicit);
    if (process.env.BLENDER_PYTHON)
        candidates.push(process.env.BLENDER_PYTHON);
    const bin = process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
    for (const root of projectRoots())
        candidates.push(path.join(root, 'tools', 'blender-venv', bin));
    if (process.resourcesPath)
        candidates.push(path.join(process.resourcesPath, 'blender-venv', bin));
    return firstExisting(candidates);
}
export function resolveBlenderWorkerScript(explicit?: string): string | null { const candidates: string[] = [];
    if (explicit)
        candidates.push(explicit);
    if (process.env.BLENDER_WORKER_SCRIPT)
        candidates.push(process.env.BLENDER_WORKER_SCRIPT);
    for (const root of projectRoots())
        candidates.push(path.join(root, 'server', 'src', 'blender', 'bpy_worker.py'));
    if (process.resourcesPath)
        candidates.push(path.join(process.resourcesPath, 'blender', 'bpy_worker.py'));
    return firstExisting(candidates);
}
export class BlenderProcessClient {
    private static instance?: BlenderProcessClient;
    private readonly options: Required<Pick<BlenderProcessClientOptions, 'idleTimeoutMs' | 'maxQueueSize' | 'readyTimeoutMs'>> & Pick<BlenderProcessClientOptions, 'entryPath' | 'nodePath' | 'env' | 'pythonPath' | 'scriptPath' | 'workDir'>;
    private child?: ChildProcessWithoutNullStreams;
    private startPromise?: Promise<void>;
    private stopPromise?: Promise<void>;
    private stopping = false;
    private restarts: number[] = [];
    private sequence = 0;
    private readonly pending = new Map<number, PendingRequest>();
    private queue: Promise<unknown> = Promise.resolve();
    private queuedRequests = 0;
    private stderrTail = '';
    private idleTimer?: NodeJS.Timeout;
    public static getInstance(): BlenderProcessClient { if (!BlenderProcessClient.instance)
            BlenderProcessClient.instance = new BlenderProcessClient();
        return BlenderProcessClient.instance;
    }
    /** 丢弃单例（测试与进程收尾用）。不会等待 worker 退出。 */
    public static resetInstance(): void { const current = BlenderProcessClient.instance;
        BlenderProcessClient.instance = undefined;
        void current?.shutdown().catch(() => undefined);
    }
    constructor(options: BlenderProcessClientOptions = {}) { this.options = { idleTimeoutMs: options.idleTimeoutMs
                ?? readEnvInt('BLENDER_WORKER_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0, 86400000),
            maxQueueSize: options.maxQueueSize
                ?? readEnvInt('BLENDER_WORKER_MAX_QUEUE', DEFAULT_MAX_QUEUE, 1, 128),
            readyTimeoutMs: options.readyTimeoutMs
                ?? readEnvInt('BLENDER_WORKER_READY_TIMEOUT_MS', DEFAULT_READY_TIMEOUT_MS, 1000, 600000),
            entryPath: options.entryPath, nodePath: options.nodePath, env: options.env, pythonPath: options.pythonPath,
            scriptPath: options.scriptPath, workDir: options.workDir, };
    }
    public isRunning(): boolean {
        return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
    }
    public currentPid(): number | undefined { return this.child?.pid; }
    public queuedCount(): number { return this.queuedRequests; }
    public info(options: BlenderRequestOptions & { probeGpu?: boolean;
    } = {}): Promise<BlenderInfoResult> {
        return this.request('info', options.probeGpu ? { probeGpu: true } : {}, options) as Promise<BlenderInfoResult>;
    }
    public runPython(code: string, options: BlenderRequestOptions = {}): Promise<BlenderRunPythonResult> {
        return this.request('run_python', { code }, options) as Promise<BlenderRunPythonResult>;
    }
    public render(payload: BlenderRenderRequest, options: BlenderRequestOptions = {}): Promise<BlenderRenderResult> {
        return this.request('render', payload as unknown as Record<string, unknown>, options) as Promise<BlenderRenderResult>;
    }
    public renderAnimation(payload: BlenderRenderAnimationRequest, options: BlenderRequestOptions = {}): Promise<BlenderRenderAnimationResult> {
        return this.request('render_animation', payload as unknown as Record<string, unknown>, options) as Promise<BlenderRenderAnimationResult>;
    }
    public exportGlb(payload: BlenderExportGlbRequest, options: BlenderRequestOptions = {}): Promise<BlenderExportGlbResult> {
        return this.request('export_glb', payload as unknown as Record<string, unknown>, options) as Promise<BlenderExportGlbResult>;
    }
    public importAsset(payload: BlenderImportAssetRequest, options: BlenderRequestOptions = {}): Promise<BlenderImportAssetResult> {
        return this.request('import_asset', payload as unknown as Record<string, unknown>, options) as Promise<BlenderImportAssetResult>;
    }
    public request(op: BlenderPythonOperation, payload: Record<string, unknown> = {}, options: BlenderRequestOptions = {}): Promise<unknown> {
        if (!isBlenderPythonOperation(op)) {
            return Promise.reject(new BlenderToolError(BLENDER_ERROR_CODES.invalidRequest, `不支持的 Blender 操作：${String(op)}`));
        }
        const signal = options.signal;
        if (signal?.aborted) {
            return Promise.reject(new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。'));
        }
        if (this.queuedRequests >= this.options.maxQueueSize) {
            return Promise.reject(new BlenderToolError(BLENDER_ERROR_CODES.busy, 'Blender 请求队列已满，请稍后重试。'));
        }
        this.queuedRequests += 1;
        let released = false;
        const release = () => { if (!released) {
            released = true;
            this.queuedRequests -= 1;
        } };
        const run = this.queue.then(() => this.requestLocked(op, payload, options)).finally(release);
        this.queue = run.catch(() => undefined);
        if (!signal)
            return run;
        // 排队期间也响应取消：立刻回 BLENDER_CANCELLED 并释放队列名额，不等前一个长渲染结束。
        return new Promise<unknown>((resolve, reject) => { const onAbort = () => {
                release();
                reject(new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            run.then((value) => { signal.removeEventListener('abort', onAbort);
                resolve(value);
            }, (error) => { signal.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
    }
    public async shutdown(): Promise<void> { await this.stop(); }
    private async requestLocked(op: BlenderPythonOperation, payload: Record<string, unknown>, options: BlenderRequestOptions): Promise<unknown> {
        const signal = options.signal;
        if (signal?.aborted) { throw new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。');
        }
        this.cancelIdleTimer();
        try { const python = resolveBlenderPython(this.options.pythonPath);
            if (!python) {
                throw new BlenderToolError(BLENDER_ERROR_CODES.unavailable, '未找到 Blender 专用 Python（tools/blender-venv）。请先创建 venv 并安装 bpy==5.2.2，或设置 BLENDER_PYTHON。');
            }
            await this.ensureStarted();
            // 取消可能发生在 worker 启动期间；启动完成后不能再提交计算。
            if (signal?.aborted) { throw new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。');
            }
            const workDir = path.resolve(options.workDir || this.options.workDir || process.cwd());
            const timeoutMs = normalizeBlenderTimeout(op, options.timeoutMs);
            return await this.send(op, payload, timeoutMs, workDir, signal);
        } finally { this.scheduleIdleStop();
        }
    }
    private async ensureStarted(): Promise<void> { if (this.stopPromise)
            await this.stopPromise;
        if (this.child && this.startPromise) { await this.startPromise;
            return;
        }
        if (!this.startPromise) { this.startPromise = this.start().catch((error) => { this.startPromise = undefined;
                throw error;
            });
        }
        await this.startPromise;
    }
    private async start(): Promise<void> { this.stopping = false;
        const now = Date.now();
        this.restarts = this.restarts.filter((timestamp) => now - timestamp < RESTART_WINDOW_MS);
        if (this.restarts.length >= MAX_RESTARTS_IN_WINDOW) {
            throw new BlenderToolError(BLENDER_ERROR_CODES.unavailable, 'Blender Worker 崩溃过于频繁，已暂停重启。', this.stderrTail.slice(-2000));
        }
        const entry = resolveBlenderWorkerEntry(this.options.entryPath);
        if (!entry) {
            throw new BlenderToolError(BLENDER_ERROR_CODES.unavailable, '未找到 blenderWorker 入口。请运行 `pnpm --dir electron run build:blender-worker`，或设置 BLENDER_WORKER_ENTRY。');
        }
        const execPath = this.options.nodePath || process.env.BLENDER_NODE_PATH || process.execPath;
        const env: NodeJS.ProcessEnv = { ...process.env, ...(this.options.env || {}),
            ...((process.versions as any).electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}), };
        const python = resolveBlenderPython(this.options.pythonPath);
        if (python)
            env.BLENDER_PYTHON = python;
        const script = resolveBlenderWorkerScript(this.options.scriptPath);
        if (script)
            env.BLENDER_WORKER_SCRIPT = script;
        const child = spawn(execPath, [entry], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        this.child = child;
        this.stderrTail = '';
        child.stderr.on('data', (chunk: Buffer) => {
            this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-STDERR_TAIL_CHARS);
        });
        child.stdin.on('error', () => { });
        child.on('error', (error) => {
            this.stderrTail = `${this.stderrTail}\nspawn error: ${error.message}`.slice(-STDERR_TAIL_CHARS);
        });
        const ready = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new BlenderToolError(BLENDER_ERROR_CODES.unavailable, `Blender Worker 启动超时（${this.options.readyTimeoutMs}ms）。`, this.stderrTail.slice(-2000))), this.options.readyTimeoutMs);
            timer.unref?.();
            const decoder = new NdjsonLineDecoder({ maxLineBytes: BLENDER_MAX_MESSAGE_BYTES });
            child.stdout.on('data', (chunk: Buffer) => { for (const item of decoder.push(chunk)) { if (!item.ok) {
                        this.stderrTail = `${this.stderrTail}dropped ${item.reason} worker line\n`.slice(-STDERR_TAIL_CHARS);
                        continue;
                    }
                    if (!isBlenderWorkerMessage(item.value)) {
                        this.stderrTail = `${this.stderrTail}dropped worker message with invalid shape\n`.slice(-STDERR_TAIL_CHARS);
                        continue;
                    }
                    this.handleMessage(item.value, resolve);
                }
            });
            child.once('exit', (code) => { clearTimeout(timer);
                reject(new BlenderToolError(BLENDER_ERROR_CODES.unavailable, `Blender Worker 在就绪前退出（code=${code ?? 'null'}）。`, this.stderrTail.slice(-2000)));
            });
            child.once('error', (error) => { clearTimeout(timer);
                reject(new BlenderToolError(BLENDER_ERROR_CODES.unavailable, `Blender Worker 启动失败：${error.message}`, this.stderrTail.slice(-2000)));
            });
        });
        child.once('exit', (code) => this.handleExit(child, code));
        try { await ready;
        } catch (error) { this.terminate(child);
            throw error;
        }
    }
    private handleMessage(message: BlenderWorkerMessage, onReady?: () => void): void { if ('type' in message) {
            if (message.type === 'ready')
                onReady?.(); else if (message.type === 'progress')
                this.extendForPythonStart(message.id); else
                this.stderrTail = `${this.stderrTail}[worker ${message.level}] ${message.message}\n`.slice(-STDERR_TAIL_CHARS);
            return;
        }
        const entry = this.pending.get(message.id);
        if (!entry)
            return;
        if (message.ok) { entry.finish(undefined, message.result);
            return;
        }
        entry.finish(new BlenderToolError(message.error?.code || BLENDER_ERROR_CODES.error, message.error?.message || 'Blender 执行失败。', message.error?.detail ? String(message.error.detail) : undefined));
    }
    private send(op: BlenderPythonOperation, payload: Record<string, unknown>, timeoutMs: number, workDir: string, signal?: AbortSignal): Promise<unknown> {
        const child = this.child;
        if (!child) {
            return Promise.reject(new BlenderToolError(BLENDER_ERROR_CODES.unavailable, 'Blender Worker 未运行。', this.stderrTail.slice(-2000)));
        }
        const id = ++this.sequence;
        const backstopMs = timeoutMs + BACKSTOP_SLACK_MS;
        return new Promise<unknown>((resolve, reject) => { const finish = (error?: Error, value?: unknown) => {
                if (entry.timer)
                    clearTimeout(entry.timer);
                this.pending.delete(id);
                if (signal)
                    signal.removeEventListener('abort', onAbort);
                if (error)
                    reject(error); else
                    resolve(value);
            };
            const onAbort = () => { this.write({ type: 'cancel', id });
                finish(new BlenderToolError(BLENDER_ERROR_CODES.cancelled, 'Blender 请求已取消。'));
                void this.stop();
            };
            const armTimer = (ms: number) => { if (entry.timer)
                    clearTimeout(entry.timer);
                entry.timer = setTimeout(() => { this.write({ type: 'cancel', id });
                    finish(new BlenderToolError(BLENDER_ERROR_CODES.timeout, `Blender ${op} 超时（Worker 未在 ${Math.round(ms / 1000)}s 内回包），已重启 Worker。`, this.stderrTail.slice(-2000)));
                    void this.stop();
                }, ms);
                entry.timer.unref?.();
            };
            const entry: PendingRequest = { finish, onAbort, timeoutMs, extended: false, armTimer, child };
            if (signal)
                signal.addEventListener('abort', onAbort, { once: true });
            this.pending.set(id, entry);
            armTimer(backstopMs);
            if (!this.write({ id, op, payload, timeoutMs, workDir })) {
                finish(new BlenderToolError(BLENDER_ERROR_CODES.workerExited, 'Blender Worker 管道已关闭。', this.stderrTail.slice(-2000)));
            }
        });
    }
    /** worker 报告正在拉起 Python：仅对该请求放宽一次兜底定时器，热态与挂死检测不受影响。 */
    private extendForPythonStart(id: number): void { const entry = this.pending.get(id);
        if (!entry || entry.extended || !entry.armTimer)
            return;
        entry.extended = true;
        entry.armTimer(entry.timeoutMs + resolveBlenderPythonReadyTimeoutMs() + BACKSTOP_SLACK_MS);
    }
    private write(message: Record<string, unknown>): boolean { const child = this.child;
        if (!child || child.stdin.destroyed || !child.stdin.writable)
            return false;
        try { child.stdin.write(encodeNdjsonLine(message));
            return true;
        } catch { return false;
        }
    }
    private rejectAll(error: BlenderToolError): void { const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries)
            entry.finish(error);
    }
    /**
 * 子进程退出处理。
 *
 * 与 Document 同口径：崩溃计数只在「退出的是当前进程」时记录，旧进程迟到 exit 不得
 * 计入 5 次/60s 熔断窗口；rejectFor 按 child 过滤，旧进程自己的 pending 仍会被拒绝。
 */
    private handleExit(child: ChildProcessWithoutNullStreams, code: number | null): void { if (this.child === child) {
            if (!this.stopping)
                this.restarts.push(Date.now());
            this.child = undefined;
            this.startPromise = undefined;
        }
        this.rejectFor(child, new BlenderToolError(BLENDER_ERROR_CODES.workerExited, `Blender Worker 退出（code=${code ?? 'null'}）。下次调用会自动重启。`, this.stderrTail.slice(-2000)));
    }
    /** 只拒绝绑定到指定子进程的请求：重启后新进程的 pending 不能被旧进程的 exit 清掉。 */
    private rejectFor(child: ChildProcessWithoutNullStreams, error: BlenderToolError): void {
        for (const [id, entry] of Array.from(this.pending.entries())) { if (entry.child !== child)
                continue;
            this.pending.delete(id);
            entry.finish(error);
        }
    }
    private terminate(child: ChildProcessWithoutNullStreams): void {
        if (child.exitCode !== null || child.signalCode !== null)
            return;
        try { if (process.platform === 'win32' && child.pid) {
                const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                    windowsHide: true, stdio: 'ignore', });
                killer.on('error', () => { try { child.kill('SIGKILL');
                    }
                    catch { /* ignore */ }
                });
            } else { child.kill('SIGKILL');
            }
        }
        catch { /* already exited */ }
    }
    private async stop(): Promise<void> { if (this.stopPromise)
            return this.stopPromise;
        const child = this.child;
        if (!child) { this.startPromise = undefined;
            return;
        }
        this.stopping = true;
        // 与 Document 同口径：主动停止即拒绝该进程的 pending，避免宽限期后没有 exit 时挂到请求超时。
        this.rejectFor(child, new BlenderToolError(BLENDER_ERROR_CODES.workerExited, 'Blender Worker 已停止（下次调用会自动重启）。', this.stderrTail.slice(-2000)));
        this.stopPromise = (async () => { this.terminate(child);
            await new Promise<void>((resolve) => { const timer = setTimeout(() => { try { child.kill('SIGKILL');
                    }
                    catch { /* ignore */ }
                    resolve();
                }, STOP_GRACE_MS);
                timer.unref?.();
                child.once('exit', () => { clearTimeout(timer); resolve(); });
            });
            // 宽限到期先返回时旧进程可能仍在退出：立即脱钩，保证下一次 ensureStarted()
            // 启动新进程而不是把请求写到垂死的旧进程（旧 exit 迟到时由身份守卫跳过清场）。
            if (this.child === child) { this.child = undefined;
                this.startPromise = undefined;
            }
        })().finally(() => { this.stopPromise = undefined; });
        return this.stopPromise;
    }
    private cancelIdleTimer(): void { if (this.idleTimer)
            clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
    }
    private scheduleIdleStop(): void { this.cancelIdleTimer();
        if (this.options.idleTimeoutMs <= 0)
            return;
        const timer = setTimeout(() => { if (this.idleTimer === timer)
                this.idleTimer = undefined;
            void this.stop();
        }, this.options.idleTimeoutMs);
        timer.unref?.();
        this.idleTimer = timer;
    }
}
