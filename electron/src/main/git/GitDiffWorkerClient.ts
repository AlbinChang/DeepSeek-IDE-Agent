import { utilityProcess } from 'electron';
import { spawn } from 'node:child_process';
import { GIT_DIFF_WORKER_PROTOCOL_VERSION, isGitDiffWorkerToMainMessage, type AnalyzedGitDiffResult, type GitDiffAnalysis, type GitDiffWorkerOperation, type GitDiffWorkerRequest, type GitDiffWorkerResult, type GitDiffWorkerToMainMessage, } from '@/git/gitDiffWorkerProtocol.js';
interface PendingRequest {
    request: GitDiffWorkerRequest;
    resolve(result: GitDiffWorkerResult): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
    sent: boolean;
}
export interface GitDiffWorkerClientOptions {
    entry: string;
    env?: NodeJS.ProcessEnv;
    startupTimeoutMs?: number;
    requestTimeoutMs?: number;
    maxPending?: number;
    onError?(message: string): void;
    fork?: typeof utilityProcess.fork;
    kill?: (child: Electron.UtilityProcess) => void;
}
/** Concurrent, request-id correlated supervisor. No workspace results are cached. */
export class GitDiffWorkerClient {
    private child?: Electron.UtilityProcess;
    private starting?: Promise<void>;
    private ready = false;
    private shuttingDown = false;
    private sequence = 0;
    private startupReject?: (error: Error) => void;
    private readonly pending = new Map<string, PendingRequest>();
    private readonly outputTail: string[] = [];
    constructor(private readonly options: GitDiffWorkerClientOptions) { }
    /** Starts the utility process ahead of the first diff click; failures surface on the real request. */
    async warmup(): Promise<void> { if (this.shuttingDown)
            return;
        await this.ensureWorker();
    }
    request(workspaceRoot: string, operation: GitDiffWorkerOperation, sessionId?: string): Promise<GitDiffWorkerResult> {
        if (this.shuttingDown)
            return Promise.reject(new Error('Git diff worker is shutting down'));
        const maxPending = this.options.maxPending ?? 128;
        if (this.pending.size >= maxPending)
            return Promise.reject(new Error(`Git diff worker pending limit reached (${maxPending})`));
        return new Promise<GitDiffWorkerResult>((resolve, reject) => {
            const requestId = `git-diff-${process.pid}-${++this.sequence}`;
            const pending = {} as PendingRequest;
            pending.request = { type: 'git-diff.request', protocolVersion: GIT_DIFF_WORKER_PROTOCOL_VERSION,
                requestId, workspaceRoot, ...(sessionId === undefined ? {} : { sessionId }), operation };
            pending.resolve = resolve;
            pending.reject = reject;
            pending.sent = false;
            pending.timer = setTimeout(() => this.handleTimeout(pending), this.options.requestTimeoutMs ?? 15000);
            this.pending.set(requestId, pending);
            void this.sendWhenReady(pending);
        });
    }
    async load(workspaceRoot: string, operation: Extract<GitDiffWorkerOperation, { type: 'load';
    }>, sessionId?: string): Promise<AnalyzedGitDiffResult> {
        return await this.request(workspaceRoot, operation, sessionId) as AnalyzedGitDiffResult;
    }
    async analyze(workspaceRoot: string, operation: Omit<Extract<GitDiffWorkerOperation, { type: 'analyze';
    }>, 'type'>, sessionId?: string): Promise<GitDiffAnalysis> {
        return await this.request(workspaceRoot, { type: 'analyze', ...operation }, sessionId) as GitDiffAnalysis;
    }
    async applyHunk(workspaceRoot: string, operation: Omit<Extract<GitDiffWorkerOperation, { type: 'apply-hunk';
    }>, 'type'>, sessionId?: string): Promise<{ content: string;
        analysis: GitDiffAnalysis;
    }> { return await this.request(workspaceRoot, { type: 'apply-hunk', ...operation }, sessionId) as { content: string;
            analysis: GitDiffAnalysis;
        };
    }
    async resolveConflict(workspaceRoot: string, operation: Omit<Extract<GitDiffWorkerOperation, {
        type: 'resolve-conflict';
    }>, 'type'>, sessionId?: string): Promise<{ content: string;
        analysis: GitDiffAnalysis;
    }> { return await this.request(workspaceRoot, { type: 'resolve-conflict', ...operation }, sessionId) as {
            content: string;
            analysis: GitDiffAnalysis;
        };
    }
    private async sendWhenReady(pending: PendingRequest): Promise<void> { try { await this.ensureWorker();
        } catch (error) { this.rejectOne(pending, error instanceof Error ? error : new Error(String(error)));
            return;
        }
        if (this.shuttingDown || !this.pending.has(pending.request.requestId) || pending.sent || !this.child)
            return;
        try { pending.sent = true;
            this.child.postMessage(pending.request);
        } catch (error) { this.rejectOne(pending, error instanceof Error ? error : new Error(String(error)));
        }
    }
    private ensureWorker(): Promise<void> { if (this.shuttingDown)
            return Promise.reject(new Error('Git diff worker is shutting down'));
        if (this.child && this.ready)
            return Promise.resolve();
        if (this.starting)
            return this.starting;
        this.starting = new Promise<void>((resolve, reject) => { this.startupReject = reject;
            let child: Electron.UtilityProcess;
            try { child = (this.options.fork ?? utilityProcess.fork)(this.options.entry, [], {
                    serviceName: `git-diff-worker-${process.pid}`, stdio: 'pipe', env: this.options.env,
                });
            } catch (error) { reject(error);
                return;
            }
            this.child = child;
            this.ready = false;
            this.drainStream(child.stdout);
            this.drainStream(child.stderr);
            const startupTimer = setTimeout(() => {
                const error = new Error(`Git diff worker startup timed out. ${this.getLogTail()}`);
                this.killChild(child);
                reject(error);
            }, this.options.startupTimeoutMs ?? 15000);
            startupTimer.unref?.();
            child.on('message', (raw: unknown) => { if (!isGitDiffWorkerToMainMessage(raw)) {
                    this.options.onError?.('Ignored invalid Git diff worker message');
                    return;
                }
                if (raw.type === 'worker.ready') { if (this.child !== child)
                        return;
                    this.ready = true;
                    clearTimeout(startupTimer);
                    this.startupReject = undefined;
                    resolve();
                    return;
                }
                this.handleMessage(raw);
            });
            child.on('exit', code => { clearTimeout(startupTimer);
                const error = new Error(`Git diff worker exited (code=${code ?? 'unknown'}). ${this.getLogTail()}`.trim());
                const current = this.child === child;
                if (current) { this.child = undefined;
                    this.ready = false;
                }
                this.startupReject?.(error);
                this.startupReject = undefined;
                // 只有当前代际退出才清理在飞请求：旧 worker 迟到的 exit 会把新代际刚发出的请求一起 reject。
                if (current)
                    this.rejectAll(error);
            });
            child.on('error', (type: unknown, location?: unknown, report?: unknown) => {
                const detail = type instanceof Error
                    ? type.message
                    : [type, location, report].filter(Boolean).join(': ');
                this.options.onError?.(detail || 'Git diff worker error');
            });
        }).finally(() => { this.starting = undefined; this.startupReject = undefined; });
        return this.starting;
    }
    private handleMessage(message: Exclude<GitDiffWorkerToMainMessage, { type: 'worker.ready';
    }>): void { if (message.type === 'worker.error' && !message.requestId) { this.options.onError?.(message.message);
            return;
        }
        const pending = message.requestId ? this.pending.get(message.requestId) : undefined;
        if (!pending)
            return; // Timed out or already completed: late results are intentionally ignored.
        this.pending.delete(pending.request.requestId);
        clearTimeout(pending.timer);
        if (message.type === 'worker.error') { const error = new Error(message.message) as Error & { code?: string;
            };
            error.code = message.code;
            pending.reject(error);
        } else
            pending.resolve(message.result);
    }
    private handleTimeout(pending: PendingRequest): void { if (!this.pending.delete(pending.request.requestId))
            return;
        pending.reject(new Error(`Git diff request timed out: ${pending.request.requestId}`));
        // Other workspaces remain usable; only the timed-out request is abandoned.
    }
    private rejectOne(pending: PendingRequest, error: Error): void {
        if (!this.pending.delete(pending.request.requestId))
            return;
        clearTimeout(pending.timer);
        pending.reject(error);
    }
    private rejectAll(error: Error): void { for (const pending of this.pending.values()) { clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
    }
    async shutdown(): Promise<void> { if (this.shuttingDown)
            return;
        this.shuttingDown = true;
        this.rejectAll(new Error('Git diff worker shut down'));
        const child = this.child;
        if (!child)
            return;
        if (this.ready) { try {
                child.postMessage({ type: 'git-diff.shutdown', protocolVersion: GIT_DIFF_WORKER_PROTOCOL_VERSION });
            }
            catch { /* exited */ }
        } else
            this.killChild(child);
        await new Promise<void>(resolve => {
            const timer = setTimeout(() => { this.killChild(child); resolve(); }, 2000);
            timer.unref?.();
            child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
    }
    private killChild(child: Electron.UtilityProcess): void { if (this.options.kill) { this.options.kill(child);
            return;
        }
        const fallback = setTimeout(() => { try { child.kill();
            }
            catch { /* 已退出 */ }
        }, 1000);
        fallback.unref?.();
        const pid = child.pid;
        if (pid && process.platform === 'win32') { try {
                const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                killer.on('error', () => { try { child.kill();
                    }
                    catch { /* exited */ }
                });
                return;
            }
            catch { /* fallback below */ }
        }
        try { child.kill();
        }
        catch { /* exited */ }
    }
    private drainStream(stream: NodeJS.ReadableStream | null): void { if (!stream)
            return;
        stream.setEncoding?.('utf8');
        let remainder = '';
        stream.on('data', (chunk: string | Buffer) => { remainder += String(chunk);
            const lines = remainder.split(/\r?\n/);
            remainder = lines.pop() || '';
            for (const line of lines)
                if (line.trim()) { this.outputTail.push(line);
                    if (this.outputTail.length > 20)
                        this.outputTail.shift();
                }
        });
        stream.on('error', () => { });
    }
    private getLogTail(): string { return this.outputTail.slice(-8).join('\n'); }
}
