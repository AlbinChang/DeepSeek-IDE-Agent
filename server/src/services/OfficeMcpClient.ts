/**
 * OfficeCLI 的 MCP stdio 长连接客户端。
 *
 * `officecli mcp` 在同一进程内复用 CLI runtime，省掉每条命令约 300-700ms 的
 * 冷启动；协议是逐行 JSON-RPC（initialize → tools/call）。
 * 调用在客户端内串行化，超时/取消会终止子进程并在下一次调用时重建。
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export type OfficeMcpErrorCode =
    | 'startup'
    | 'closed'
    | 'protocol'
    | 'timeout'
    | 'cancelled'
    | 'rpc_error';

export class OfficeMcpTransportError extends Error {
    public readonly phase: 'startup' | 'request';

    constructor(
        public readonly code: OfficeMcpErrorCode,
        message: string,
        options: {
            phase?: 'startup' | 'request';
            stderr?: string;
            rpcCode?: number;
            cause?: unknown;
        } = {},
    ) {
        super(message);
        this.name = 'OfficeMcpTransportError';
        this.phase = options.phase ?? 'request';
        this.stderr = options.stderr;
        this.rpcCode = options.rpcCode;
        if (options.cause !== undefined) {
            (this as Error & { cause?: unknown }).cause = options.cause;
        }
    }

    public readonly stderr?: string;
    public readonly rpcCode?: number;
}

export interface OfficeMcpClientOptions {
    binaryPath: string;
    cwd: string;
    args?: string[];
    env?: NodeJS.ProcessEnv;
    maxLineChars?: number;
    killTree?: (child: ChildProcess) => void;
}

export interface OfficeMcpCallOptions {
    timeoutMs: number;
    signal?: AbortSignal;
}

export interface OfficeMcpCallResult {
    text: string;
    isError: boolean;
    content: unknown[];
}

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
}

const DEFAULT_MAX_LINE_CHARS = 16 * 1024 * 1024;
const STOP_WAIT_MS = 500;

const activeClients = new Set<OfficeMcpClient>();
let exitHookInstalled = false;

function installExitHook(): void {
    if (exitHookInstalled) return;
    exitHookInstalled = true;
    process.once('exit', () => {
        for (const client of Array.from(activeClients)) {
            client.disposeSync();
        }
        activeClients.clear();
    });
}

function defaultKillTree(child: ChildProcess): void {
    try {
        if (process.platform === 'win32' && typeof child.pid === 'number') {
            spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
                windowsHide: true,
                stdio: 'ignore',
            }).on('error', () => {
                try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
            });
            return;
        }
        child.kill('SIGKILL');
    } catch {
        try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
    }
}

/** 从 MCP `tools/call` 结果中提取拼接后的文本与错误标记。 */
export function extractOfficeMcpContent(result: unknown): OfficeMcpCallResult {
    const record = result && typeof result === 'object' ? result as Record<string, unknown> : {};
    const content = Array.isArray(record.content) ? record.content : [];
    const texts: string[] = [];
    for (const item of content) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        if (entry.type === 'text' && typeof entry.text === 'string') {
            texts.push(entry.text);
        }
    }
    return {
        text: texts.join(''),
        isError: record.isError === true,
        content,
    };
}

export class OfficeMcpClient {
    private child?: ChildProcessWithoutNullStreams;
    private startPromise?: Promise<void>;
    private disposed = false;
    private initialized = false;
    private ready = false;
    private outputDecoder = new StringDecoder('utf8');
    private stdoutBuffer = '';
    private stderrTail = '';
    private nextId = 1;
    private readonly pending = new Map<number, PendingRequest>();
    private queue: Promise<unknown> = Promise.resolve();
    private readonly args: string[];
    private readonly maxLineChars: number;
    private readonly killTree: (child: ChildProcess) => void;

    constructor(private readonly options: OfficeMcpClientOptions) {
        this.args = options.args ?? ['mcp'];
        this.maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
        this.killTree = options.killTree ?? defaultKillTree;
    }

    public get isDisposed(): boolean {
        return this.disposed;
    }

    public get pid(): number | undefined {
        return this.child?.pid;
    }

    /** 串行执行一条 officecli 命令；超时/取消会终止当前 MCP 进程。 */
    public callCommand(command: string[], options: OfficeMcpCallOptions): Promise<OfficeMcpCallResult> {
        const run = this.queue.then(() => this.callCommandLocked(command, options));
        this.queue = run.then(() => undefined, () => undefined);
        return run;
    }

    public async dispose(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;
        activeClients.delete(this);
        const child = this.child;
        this.child = undefined;
        this.startPromise = undefined;
        this.initialized = false;
        this.ready = false;
        this.stdoutBuffer = '';
        this.rejectAll(new OfficeMcpTransportError('closed', 'Office MCP 客户端已关闭', {
            stderr: this.stderrTail,
        }));
        if (!child) return;
        const exited = new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
                resolve();
                return;
            }
            child.once('exit', () => resolve());
        });
        this.killTree(child);
        await Promise.race([
            exited,
            new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, STOP_WAIT_MS);
                timer.unref?.();
            }),
        ]);
    }

    public disposeSync(): void {
        if (this.disposed) return;
        this.disposed = true;
        activeClients.delete(this);
        const child = this.child;
        this.child = undefined;
        this.startPromise = undefined;
        this.initialized = false;
        this.ready = false;
        this.stdoutBuffer = '';
        this.rejectAll(new OfficeMcpTransportError('closed', 'Office MCP 客户端已关闭', {
            stderr: this.stderrTail,
        }));
        if (child) this.killTree(child);
    }

    private async callCommandLocked(
        command: string[],
        options: OfficeMcpCallOptions,
    ): Promise<OfficeMcpCallResult> {
        if (this.disposed) {
            throw new OfficeMcpTransportError('closed', 'Office MCP 客户端已关闭');
        }
        if (options.signal?.aborted) {
            throw new OfficeMcpTransportError('cancelled', 'officecli 执行已取消', {
                phase: 'startup',
            });
        }
        const deadline = Date.now() + Math.max(1, Math.floor(options.timeoutMs));
        const remaining = () => Math.max(1, deadline - Date.now());
        try {
            await this.ensureStarted();
        } catch (error) {
            if (error instanceof OfficeMcpTransportError) throw error;
            throw new OfficeMcpTransportError('startup', error instanceof Error ? error.message : String(error), {
                phase: 'startup',
                stderr: this.stderrTail,
                cause: error,
            });
        }
        let retriedWithInitialize = false;
        while (true) {
            try {
                const result = await this.request(
                    'tools/call',
                    { name: 'officecli', arguments: { command } },
                    remaining(),
                    options.signal,
                    'request',
                );
                this.ready = true;
                this.initialized = true;
                return extractOfficeMcpContent(result);
            } catch (error) {
                // 兼容严格实现：部分 MCP 服务要求先 initialize 才接受 tools/call。
                // 先直连可省掉一次握手往返；被拒绝时再补握手并重试一次。
                if (!retriedWithInitialize
                    && !this.initialized
                    && !this.disposed
                    && !options.signal?.aborted
                    && error instanceof OfficeMcpTransportError
                    && error.code === 'rpc_error') {
                    retriedWithInitialize = true;
                    await this.ensureInitialized(remaining(), options.signal);
                    continue;
                }
                throw error;
            }
        }
    }

    private async ensureInitialized(timeoutMs: number, signal?: AbortSignal): Promise<void> {
        if (this.initialized) return;
        await this.request(
            'initialize',
            {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'deepseek-ide-agent', version: '1.0.0' },
            },
            timeoutMs,
            signal,
            'startup',
        );
        this.initialized = true;
        this.ready = true;
        this.sendNotification('notifications/initialized', {});
    }

    private async ensureStarted(): Promise<void> {
        if (this.disposed) {
            throw new OfficeMcpTransportError('closed', 'Office MCP 客户端已关闭');
        }
        if (this.child && this.startPromise) {
            await this.startPromise;
            return;
        }
        if (!this.startPromise) {
            const promise = Promise.resolve().then(() => this.start()).catch((error) => {
                if (this.startPromise === promise) this.startPromise = undefined;
                this.killCurrentChild();
                throw error instanceof OfficeMcpTransportError
                    ? error
                    : new OfficeMcpTransportError('startup', error instanceof Error ? error.message : String(error), {
                        phase: 'startup',
                        stderr: this.stderrTail,
                        cause: error,
                    });
            });
            this.startPromise = promise;
        }
        await this.startPromise;
    }

    private async start(): Promise<void> {
        this.stdoutBuffer = '';
        this.outputDecoder = new StringDecoder('utf8');
        this.stderrTail = '';
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(this.options.binaryPath, this.args, {
                cwd: this.options.cwd,
                windowsHide: true,
                stdio: ['pipe', 'pipe', 'pipe'],
                env: {
                    ...process.env,
                    OFFICECLI_NO_AUTO_RESIDENT: '1',
                    OFFICECLI_RESIDENT_FLUSH: 'each',
                    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
                    DOTNET_NOLOGO: '1',
                    ...(this.options.env || {}),
                },
            });
        } catch (error) {
            throw new OfficeMcpTransportError('startup', error instanceof Error ? error.message : String(error), {
                phase: 'startup',
                cause: error,
            });
        }
        this.child = child;
        this.initialized = false;
        this.ready = false;
        this.attachChild(child);
        activeClients.add(this);
        installExitHook();
    }

    private attachChild(child: ChildProcessWithoutNullStreams): void {
        child.stdout.on('data', (chunk: Buffer | string) => this.handleStdout(child, chunk));
        child.stderr.on('data', (chunk: Buffer | string) => {
            if (this.child !== child) return;
            const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            this.stderrTail = `${this.stderrTail}${text}`.slice(-8000);
        });
        child.on('error', (error) => {
            if (this.child !== child) return;
            this.terminateWithError(new OfficeMcpTransportError('startup', `Office MCP 进程启动失败：${error.message}`, {
                phase: this.ready ? 'request' : 'startup',
                stderr: this.stderrTail,
                cause: error,
            }), child);
        });
        child.on('exit', (code, signal) => {
            if (this.child !== child) return;
            const detail = code !== null ? `退出码 ${code}` : (signal ? `信号 ${signal}` : '未知原因');
            this.terminateWithError(new OfficeMcpTransportError('closed', `Office MCP 进程已退出（${detail}）`, {
                phase: this.ready ? 'request' : 'startup',
                stderr: this.stderrTail,
            }), child);
        });
    }

    private handleStdout(child: ChildProcessWithoutNullStreams, chunk: Buffer | string): void {
        if (this.child !== child) return;
        const text = typeof chunk === 'string' ? chunk : this.outputDecoder.write(chunk);
        if (!text) return;
        this.stdoutBuffer += text;
        if (this.stdoutBuffer.length > this.maxLineChars && !this.stdoutBuffer.includes('\n')) {
            this.terminateWithError(new OfficeMcpTransportError(
                'protocol',
                `Office MCP 响应超过 ${this.maxLineChars} 字符上限`,
                { phase: 'request', stderr: this.stderrTail },
            ), child);
            return;
        }
        let newline = this.stdoutBuffer.indexOf('\n');
        while (newline >= 0) {
            const line = this.stdoutBuffer.slice(0, newline).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
            if (line) this.handleLine(child, line);
            if (this.child !== child) return;
            newline = this.stdoutBuffer.indexOf('\n');
        }
    }

    private handleLine(child: ChildProcessWithoutNullStreams, line: string): void {
        if (this.child !== child) return;
        if (line.length > this.maxLineChars) {
            this.terminateWithError(new OfficeMcpTransportError(
                'protocol',
                `Office MCP 响应行超过 ${this.maxLineChars} 字符上限`,
                { phase: 'request', stderr: this.stderrTail },
            ), child);
            return;
        }
        let message: any;
        try {
            message = JSON.parse(line);
        } catch {
            this.stderrTail = `${this.stderrTail}\n${line}`.slice(-8000);
            return;
        }
        if (!message || typeof message !== 'object') return;
        if (message.id === undefined || message.id === null) return;
        const pending = this.pending.get(Number(message.id));
        if (!pending) return;
        pending.cleanup();
        this.pending.delete(Number(message.id));
        if (message.error) {
            const code = typeof message.error?.code === 'number' ? message.error.code : undefined;
            const text = typeof message.error?.message === 'string'
                ? message.error.message
                : JSON.stringify(message.error);
            pending.reject(new OfficeMcpTransportError('rpc_error', `Office MCP JSON-RPC 错误${code !== undefined ? ` ${code}` : ''}：${text}`, {
                phase: 'request',
                stderr: this.stderrTail,
                rpcCode: code,
            }));
            return;
        }
        pending.resolve(message.result);
    }

    private request(
        method: string,
        params: Record<string, unknown>,
        timeoutMs: number,
        signal: AbortSignal | undefined,
        phase: 'startup' | 'request',
    ): Promise<unknown> {
        return new Promise<unknown>((resolve, reject) => {
            const child = this.child;
            if (!child || child.stdin.destroyed) {
                reject(new OfficeMcpTransportError(phase === 'startup' ? 'startup' : 'closed',
                    'Office MCP 进程不可用', { phase, stderr: this.stderrTail }));
                return;
            }
            const id = this.nextId++;
            let timer: NodeJS.Timeout | undefined;
            const onAbort = () => {
                this.terminateWithError(new OfficeMcpTransportError('cancelled', 'officecli 执行已取消', {
                    phase,
                    stderr: this.stderrTail,
                }), child);
            };
            const cleanup = () => {
                if (timer) clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
            };
            const pending: PendingRequest = {
                resolve: (value) => { cleanup(); resolve(value); },
                reject: (error) => { cleanup(); reject(error); },
                cleanup,
            };
            this.pending.set(id, pending);
            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            }
            timer = setTimeout(() => {
                this.terminateWithError(new OfficeMcpTransportError('timeout', `officecli 执行超时（${timeoutMs}ms）`, {
                    phase,
                    stderr: this.stderrTail,
                }), child);
            }, Math.max(1, Math.floor(timeoutMs)));
            timer.unref?.();

            if (!this.writeJson({ jsonrpc: '2.0', id, method, params }, child)) {
                const error = new OfficeMcpTransportError(
                    phase === 'startup' ? 'startup' : 'closed',
                    'Office MCP 管道已关闭',
                    { phase, stderr: this.stderrTail },
                );
                pending.cleanup();
                this.pending.delete(id);
                if (this.child === child) this.killCurrentChild();
                reject(error);
            }
        });
    }

    private sendNotification(method: string, params: Record<string, unknown>): void {
        const child = this.child;
        if (!child) return;
        this.writeJson({ jsonrpc: '2.0', method, params }, child);
    }

    private writeJson(message: Record<string, unknown>, child: ChildProcessWithoutNullStreams): boolean {
        if (this.child !== child || child.stdin.destroyed) return false;
        try {
            child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
                if (!error) return;
                if (this.child !== child) return;
                this.terminateWithError(new OfficeMcpTransportError('closed', `Office MCP 写入失败：${error.message}`, {
                    phase: 'request',
                    stderr: this.stderrTail,
                    cause: error,
                }), child);
            });
            return true;
        } catch (error) {
            return false;
        }
    }

    /** 杀掉当前子进程并让所有等待者失败；下一次调用会重新启动。 */
    private terminateWithError(error: OfficeMcpTransportError, child?: ChildProcess): void {
        const current = this.child;
        if (child && current && current !== child) return;
        this.child = undefined;
        this.startPromise = undefined;
        this.initialized = false;
        this.ready = false;
        this.stdoutBuffer = '';
        activeClients.delete(this);
        this.rejectAll(error);
        const target = child ?? current;
        if (target) this.killTree(target);
    }

    private killCurrentChild(): void {
        const child = this.child;
        this.child = undefined;
        this.startPromise = undefined;
        this.initialized = false;
        this.ready = false;
        this.stdoutBuffer = '';
        activeClients.delete(this);
        if (child) this.killTree(child);
    }

    private rejectAll(error: OfficeMcpTransportError): void {
        for (const [id, pending] of Array.from(this.pending.entries())) {
            this.pending.delete(id);
            pending.reject(error);
        }
    }
}
