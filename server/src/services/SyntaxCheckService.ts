import * as fs from 'fs/promises';
import * as path from 'path';
import { spawn } from 'child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { PathUtils } from '@/utils/PathUtils.js';
import { FileIO } from '@/utils/FileIO.js';
import { SvgCheckService } from '@/services/SvgCheckService.js';
import { validateScene3dSpec } from '@/scene3d/spec.js';
import { analyzeGlsl, glslStageFromPath, inferGlslStageFromSource, isGlslPath } from '@/scene3d/glsl.js';

export type SyntaxCheckStatus = 'ok' | 'error' | 'skipped';

export interface SyntaxCheckDiagnostic {
    line?: number;
    column?: number;
    message: string;
}

export interface SyntaxCheckResult {
    path: string;
    extension: string;
    checker: string;
    status: SyntaxCheckStatus;
    message: string;
    diagnostics?: SyntaxCheckDiagnostic[];
    durationMs: number;
}

interface CommandRunResult {
    code: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
}

// ============================================================
// TypeScript 项目级类型检查 Worker（避免 ts.createProgram 阻塞主线程/事件循环）
// ============================================================

interface TsCheckWorkerResult {
    ok: boolean;
    sessionId?: string;
    hasTsconfig?: boolean;
    tsconfigBasename?: string;
    diagnostics?: SyntaxCheckDiagnostic[];
    errorCount?: number;
    warnCount?: number;
    error?: string;
}

export interface SyntaxCheckSessionScope {
    sessionId: string;
}

export interface SyntaxCheckOptions {
    signal?: AbortSignal;
}

interface TsCheckWorkerEntry {
    sessionId: string;
    worker: Worker;
    ready: Promise<void>;
    pending: Map<number, {
        resolve: (value: TsCheckWorkerResult) => void;
        reject: (err: Error) => void;
        timer: NodeJS.Timeout;
        signal?: AbortSignal;
        onAbort?: () => void;
    }>;
}

let tsCheckReqSeq = 0;
const tsCheckWorkers = new Map<string, TsCheckWorkerEntry>();

function resolveSyntaxCheckScope(scope: SyntaxCheckSessionScope): string {
    const sessionId = scope?.sessionId?.trim() || '';
    if (!sessionId) {
        throw new Error('SyntaxCheckService 写文件门禁需要显式非空 sessionId，禁止生产 default worker。');
    }
    return sessionId;
}

function failAllPendingTsChecks(entry: TsCheckWorkerEntry, err: Error): void {
    for (const pending of entry.pending.values()) {
        clearTimeout(pending.timer);
        if (pending.signal && pending.onAbort) pending.signal.removeEventListener('abort', pending.onAbort);
        pending.reject(err);
    }
    entry.pending.clear();
}

function removeTsCheckWorker(entry: TsCheckWorkerEntry, err: Error): void {
    if (tsCheckWorkers.get(entry.sessionId) === entry) tsCheckWorkers.delete(entry.sessionId);
    failAllPendingTsChecks(entry, err);
}

/**
 * 关闭某个 session 的 TypeScript 检查 worker（会话结束/清理时调用）。
 *
 * 每个 session 一个 worker，各自持有 TS Program 与编译器实例（数十 MB）；旧实现只在
 * 崩溃/退出时回收，会话关闭后 worker 一直挂在进程里，长生命周期应用会按"写过文件的
 * 会话数"累积内存。这里主动 terminate，返回是否真的关掉了一个 worker。
 */
export function shutdownSyntaxCheckSession(sessionId: string): boolean {
    const entry = tsCheckWorkers.get(sessionId);
    if (!entry) return false;
    removeTsCheckWorker(entry, new Error(`TypeScript 类型检查 worker 已随会话关闭（session=${sessionId}）`));
    void entry.worker.terminate();
    return true;
}

function getTsCheckWorker(sessionId: string): TsCheckWorkerEntry {
    const existing = tsCheckWorkers.get(sessionId);
    if (existing) return existing;

    const workerUrl = new URL('../workers/typescriptProgramCheck.worker.mjs', import.meta.url);
    const worker = new Worker(fileURLToPath(workerUrl), { workerData: { sessionId } });
    let markReady: () => void = () => undefined;
    let failReady: (error: Error) => void = () => undefined;
    let isReady = false;
    const entry: TsCheckWorkerEntry = {
        sessionId,
        worker,
        pending: new Map(),
        ready: new Promise<void>((resolve, reject) => {
            markReady = () => { isReady = true; resolve(); };
            failReady = reject;
        }),
    };

    worker.on('message', (msg: any) => {
        if (msg?.type === 'ready') {
            if (msg.sessionId !== sessionId) {
                const error = new Error(`TypeScript worker ready session 不匹配：${msg.sessionId} != ${sessionId}`);
                if (!isReady) failReady(error);
                removeTsCheckWorker(entry, error);
                void worker.terminate();
                return;
            }
            markReady();
            return;
        }
        if (msg?.sessionId !== sessionId) return;
        const pending = entry.pending.get(msg?.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        if (pending.signal && pending.onAbort) pending.signal.removeEventListener('abort', pending.onAbort);
        entry.pending.delete(msg.requestId);
        pending.resolve(msg);
    });
    worker.on('error', (rawError) => {
        const error = rawError instanceof Error ? rawError : new Error(String(rawError));
        if (!isReady) failReady(error);
        removeTsCheckWorker(entry, error);
    });
    worker.on('exit', () => {
        const error = new Error(`TypeScript 类型检查 worker 已退出（session=${sessionId}）`);
        if (!isReady) failReady(error);
        removeTsCheckWorker(entry, error);
    });

    worker.unref();
    tsCheckWorkers.set(sessionId, entry);
    return entry;
}

/** 在 session 专属 worker 中执行项目级检查；取消/崩溃只影响该 session 的 pending。 */
async function runTsProgramCheckInWorker(
    fullPath: string,
    timeoutMs: number,
    sessionId: string,
    signal?: AbortSignal,
): Promise<TsCheckWorkerResult> {
    if (signal?.aborted) throw new Error('TypeScript 项目级类型检查已取消');
    const entry = getTsCheckWorker(sessionId);
    await entry.ready;
    if (signal?.aborted) throw new Error('TypeScript 项目级类型检查已取消');
    if (tsCheckWorkers.get(sessionId) !== entry) {
        throw new Error(`TypeScript worker 在就绪前退出（session=${sessionId}）`);
    }

    return new Promise<TsCheckWorkerResult>((resolve, reject) => {
        const requestId = ++tsCheckReqSeq;
        const onAbort = () => {
            if (!entry.pending.has(requestId)) return;
            const error = new Error(`TypeScript 项目级类型检查已取消（session=${sessionId}）`);
            removeTsCheckWorker(entry, error);
            void entry.worker.terminate();
        };
        const timer = setTimeout(() => {
            const pending = entry.pending.get(requestId);
            if (!pending) return;
            entry.pending.delete(requestId);
            if (signal) signal.removeEventListener('abort', onAbort);
            reject(new Error(`TypeScript 项目级类型检查超时(${timeoutMs}ms，session=${sessionId})`));
        }, timeoutMs);

        entry.pending.set(requestId, { resolve, reject, timer, signal, onAbort });
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        entry.worker.postMessage({ requestId, fullPath, sessionId });
    });
}


export class SyntaxCheckService {
    private static readonly MAX_FILES_PER_BATCH = Number(process.env.AGENT_SYNTAX_CHECK_MAX_FILES) || 20;
    private static readonly COMMAND_TIMEOUT_MS = Number(process.env.AGENT_SYNTAX_CHECK_TIMEOUT_MS) || 15000;
    private static readonly ENFORCED_EXTENSIONS = new Set([
        '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
        '.json', '.yaml', '.yml', '.py', '.java',
        '.html', '.htm', '.css', '.xml', '.md', '.markdown',
        '.svg', '.glsl', '.vert', '.frag'
    ]);

    /** 非代码文件扩展名（二进制/媒体/文档），无需语法检查，直接跳过 */
    private static readonly NON_CODE_EXTENSIONS = new Set([
        // 文档
        '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
        // 图片
        '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.ico', '.tiff', '.tif',
        // 压缩包
        '.zip', '.tar', '.gz', '.rar', '.7z', '.bz2', '.xz',
        // 音视频
        '.mp3', '.mp4', '.avi', '.mov', '.wav', '.flac', '.ogg', '.webm', '.mkv',
        // 字体
        '.ttf', '.otf', '.woff', '.woff2', '.eot',
        // 二进制 / 可执行
        '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.class', '.jar', '.war',
        '.pyc', '.o', '.obj', '.lib', '.a',
        // 数据库
        '.db', '.sqlite', '.sqlite3',
        // 其他
        '.DS_Store',
    ]);

    static isEnforcedExtension(ext: string): boolean {
        return this.ENFORCED_EXTENSIONS.has((ext || '').toLowerCase());
    }

    /** 是否为非代码文件（二进制/媒体/文档等） */
    static isNonCodeExtension(ext: string): boolean {
        return this.NON_CODE_EXTENSIONS.has((ext || '').toLowerCase());
    }

    static isGatePass(result?: SyntaxCheckResult): boolean {
        if (!result) return false;
        if (!this.isEnforcedExtension(result.extension)) return true;
        return result.status === 'ok';
    }

    /**
     * 写文件工具返回给模型的语法反馈字段。
     * 只在「门禁不通过」或「有诊断信息」时返回，避免给通过的文件增加 token 噪声。
     */
    static buildWriteFeedback(result?: SyntaxCheckResult): Record<string, string> {
        if (!result) return {};
        const failed = !this.isGatePass(result);
        const diagnostics = result.diagnostics ?? [];
        if (!failed && diagnostics.length === 0) return {};

        const label = failed ? `errors: ${diagnostics.length || '?'}` : `warnings: ${diagnostics.length}`;
        const first = diagnostics[0];
        if (!first) return { syntax: label };
        const where = first.line ? `L${first.line}: ` : '';
        const message = String(first.message ?? '');
        const clipped = message.length > 160 ? `${message.slice(0, 160)}…` : message;
        return { syntax: `${label} - ${where}${clipped}` };
    }

    static async checkFiles(
        workspaceRoot: string,
        relativePaths: string[],
        scope: SyntaxCheckSessionScope,
        options: SyntaxCheckOptions = {},
    ): Promise<SyntaxCheckResult[]> {
        const sessionId = resolveSyntaxCheckScope(scope);
        if (options.signal?.aborted) throw new Error(`语法检查已取消（session=${sessionId}）`);
        if (!Array.isArray(relativePaths) || relativePaths.length === 0) return [];

        const deduped = [...new Set(relativePaths.filter(Boolean))];
        const targets = deduped.slice(0, this.MAX_FILES_PER_BATCH);
        const skipped = deduped.slice(this.MAX_FILES_PER_BATCH).map((p): SyntaxCheckResult => ({
            path: p,
            extension: path.extname(p).toLowerCase(),
            checker: 'batch-limit',
            status: 'error',
            message: `超出单批语法检查上限(${this.MAX_FILES_PER_BATCH})，本文件未验证语法（仅反馈）。`,
            durationMs: 0
        }));

        const checked: SyntaxCheckResult[] = [];
        for (const relPath of targets) {
            checked.push(await this.checkOne(workspaceRoot, relPath, sessionId, options));
        }

        return [...checked, ...skipped];
    }

    private static async checkOne(
        workspaceRoot: string,
        relativePath: string,
        sessionId: string,
        options: SyntaxCheckOptions,
    ): Promise<SyntaxCheckResult> {
        const start = Date.now();
        const ext = path.extname(relativePath).toLowerCase();

        // 非代码文件（PDF、PNG 等）无需语法检查，直接跳过
        if (this.isNonCodeExtension(ext)) {
            return {
                path: relativePath,
                extension: ext,
                checker: 'non-code',
                status: 'skipped',
                message: `非代码文件 (${ext})，无需语法检查。`,
                durationMs: Date.now() - start
            };
        }

        let fullPath = '';
        try {
            fullPath = PathUtils.resolvePath(relativePath, workspaceRoot);
        } catch (e: any) {
            return {
                path: relativePath,
                extension: ext,
                checker: 'path-security',
                status: 'error',
                message: e?.message || '路径越界，无法进行语法检查。',
                durationMs: Date.now() - start
            };
        }

        try {
            await fs.access(fullPath);
        } catch {
            return {
                path: relativePath,
                extension: ext,
                checker: 'file-exists',
                status: 'error',
                message: '文件不存在，无法验证语法（仅反馈）。',
                durationMs: Date.now() - start
            };
        }

        try {
            if (relativePath.toLowerCase().endsWith('.scene3d.json')) {
                return await this.checkScene3d(fullPath, relativePath, start);
            }

            if (isGlslPath(relativePath)) {
                return await this.checkGlsl(fullPath, relativePath, start);
            }

            if (ext === '.json') {
                return await this.checkJson(fullPath, relativePath, start);
            }

            if (ext === '.yaml' || ext === '.yml') {
                return await this.checkYaml(fullPath, relativePath, start);
            }

            if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].includes(ext)) {
                return await this.checkTypeScriptLike(fullPath, relativePath, ext, start, sessionId, options);
            }

            if (ext === '.py') {
                return await this.checkPython(fullPath, relativePath, start);
            }

            if (ext === '.java') {
                return await this.checkJava(fullPath, relativePath, start);
            }

            if (ext === '.html' || ext === '.htm') {
                return await this.checkHtml(fullPath, relativePath, start);
            }

            if (ext === '.css') {
                return await this.checkCss(fullPath, relativePath, start);
            }

            if (ext === '.xml' || ext === '.pom') {
                return await this.checkXml(fullPath, relativePath, start);
            }

            if (ext === '.svg') {
                return await this.checkSvg(fullPath, relativePath, start);
            }

            if (ext === '.md' || ext === '.markdown') {
                return await this.checkMarkdown(fullPath, relativePath, start);
            }

            return {
                path: relativePath,
                extension: ext,
                checker: 'unsupported',
                status: 'skipped',
                message: `未配置 ${ext || '(no-ext)'} 的轻量语法检查器，跳过。`,
                durationMs: Date.now() - start
            };
        } catch (e: any) {
            return {
                path: relativePath,
                extension: ext,
                checker: 'exception',
                status: 'error',
                message: e?.message || '语法检查过程发生异常。',
                durationMs: Date.now() - start
            };
        }
    }

    private static async readTextFile(fullPath: string): Promise<string> {
        const raw = await fs.readFile(fullPath);
        const { content } = FileIO.decodeBuffer(raw);
        return content;
    }

    /** scene3d/v1 场景规范校验（写后门禁）：结构错误直接报错，引用存在性交给 check_3d_asset */
    private static async checkScene3d(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const source = await this.readTextFile(fullPath);
        let parsed: unknown;
        try {
            parsed = JSON.parse(source.replace(/^\uFEFF/, ''));
        } catch (e: any) {
            const message = e?.message || 'JSON 解析失败。';
            return {
                path: relativePath,
                extension: '.json',
                checker: 'scene3d-spec',
                status: 'error',
                message,
                diagnostics: [{ message }],
                durationMs: Date.now() - start,
            };
        }
        const validation = validateScene3dSpec(parsed);
        const diagnostics: SyntaxCheckDiagnostic[] = validation.errors.map((issue) => ({
            message: `${issue.path}: ${issue.message}${issue.fix ? `（${issue.fix}）` : ''}`,
        }));
        const warningText = validation.warnings.length > 0 ? `，${validation.warnings.length} 条告警` : '';
        if (validation.errors.length === 0) {
            return {
                path: relativePath,
                extension: '.json',
                checker: 'scene3d-spec',
                status: 'ok',
                message: `scene3d 规范校验通过${warningText}。`,
                durationMs: Date.now() - start,
            };
        }
        return {
            path: relativePath,
            extension: '.json',
            checker: 'scene3d-spec',
            status: 'error',
            message: `scene3d 规范校验失败（${validation.errors.length} 个错误${warningText}）；完整检查请调用 check_3d_asset。`,
            diagnostics,
            durationMs: Date.now() - start,
        };
    }

    /** GLSL 写后门禁：阶段推断 + 入口/输出/varying/uniform 声明静态检查 */
    private static async checkGlsl(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const source = await this.readTextFile(fullPath);
        const extension = path.extname(relativePath).toLowerCase();
        const stage = glslStageFromPath(relativePath) ?? inferGlslStageFromSource(source);
        if (!stage) {
            const message = '无法推断 GLSL 阶段：文件名请使用 .vert.glsl / .frag.glsl，或在源码中写出 gl_Position / gl_FragColor。';
            return {
                path: relativePath,
                extension,
                checker: 'glsl',
                status: 'error',
                message,
                diagnostics: [{ message }],
                durationMs: Date.now() - start,
            };
        }
        const analysis = analyzeGlsl(source, stage);
        const diagnostics: SyntaxCheckDiagnostic[] = [
            ...analysis.errors.map((issue) => ({
                line: issue.line,
                message: `${issue.code}: ${issue.message}${issue.fix ? `（${issue.fix}）` : ''}`,
            })),
            ...analysis.warnings.map((issue) => ({
                line: issue.line,
                message: `${issue.code}: ${issue.message}${issue.fix ? `（${issue.fix}）` : ''}`,
            })),
        ];
        const warningText = analysis.warnings.length > 0 ? `，${analysis.warnings.length} 条告警` : '';
        if (analysis.ok) {
            return {
                path: relativePath,
                extension,
                checker: 'glsl',
                status: 'ok',
                message: `GLSL ${stage} 校验通过${warningText}。`,
                ...(diagnostics.length > 0 ? { diagnostics } : {}),
                durationMs: Date.now() - start,
            };
        }
        return {
            path: relativePath,
            extension,
            checker: 'glsl',
            status: 'error',
            message: `GLSL ${stage} 校验失败（${analysis.errors.length} 个错误${warningText}）；完整检查请调用 check_3d_asset。`,
            diagnostics,
            durationMs: Date.now() - start,
        };
    }

    private static async checkJson(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {        const source = await this.readTextFile(fullPath);
        try {
            JSON.parse(source);
            return {
                path: relativePath,
                extension: '.json',
                checker: 'json-parse',
                status: 'ok',
                message: 'JSON 语法检查通过。',
                durationMs: Date.now() - start
            };
        } catch (e: any) {
            const diagnostics: SyntaxCheckDiagnostic[] = [];
            const msg = e?.message || 'JSON 解析失败。';
            const posMatch = /position\s+(\d+)/i.exec(msg);
            if (posMatch) {
                const position = Number(posMatch[1]);
                const lc = this.offsetToLineColumn(source, position);
                diagnostics.push({ line: lc.line, column: lc.column, message: msg });
            }
            return {
                path: relativePath,
                extension: '.json',
                checker: 'json-parse',
                status: 'error',
                message: msg,
                diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
                durationMs: Date.now() - start
            };
        }
    }

    private static async checkYaml(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const source = await this.readTextFile(fullPath);
        try {
            yaml.load(source);
            return {
                path: relativePath,
                extension: path.extname(relativePath).toLowerCase(),
                checker: 'yaml-parse',
                status: 'ok',
                message: 'YAML 语法检查通过。',
                durationMs: Date.now() - start
            };
        } catch (e: any) {
            const diagnostics: SyntaxCheckDiagnostic[] = [];
            if (e?.mark) {
                diagnostics.push({
                    line: Number(e.mark.line) + 1,
                    column: Number(e.mark.column) + 1,
                    message: e.reason || e.message || 'YAML 解析失败。'
                });
            }
            return {
                path: relativePath,
                extension: path.extname(relativePath).toLowerCase(),
                checker: 'yaml-parse',
                status: 'error',
                message: e?.message || 'YAML 解析失败。',
                diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
                durationMs: Date.now() - start
            };
        }
    }

    private static async checkTypeScriptLike(
        fullPath: string,
        relativePath: string,
        ext: string,
        start: number,
        sessionId: string,
        options: SyntaxCheckOptions,
    ): Promise<SyntaxCheckResult> {
        // JS 文件先尝试 node --check（快速且准确）
        if (['.js', '.mjs', '.cjs'].includes(ext)) {
            const nodeCheck = await this.checkJavaScriptWithNode(fullPath, relativePath, ext, start);
            if (nodeCheck.status === 'ok' || nodeCheck.status === 'error') {
                return nodeCheck;
            }
        }

        let ts: any;
        try {
            ts = await import('typescript');
        } catch {
            return {
                path: relativePath,
                extension: ext,
                checker: 'typescript-parser',
                status: 'error',
                message: '未安装 TypeScript 运行时解析器，无法完成 TS/JS 语法门禁。',
                durationMs: Date.now() - start
            };
        }

        try {
            // ── 增强策略：优先搜索 tsconfig.json 做项目级类型检查 ──
            // 🚀 项目级类型检查（ts.createProgram — 等价于 tsc --noEmit）在独立 worker 线程执行，
            // 避免这类 CPU 密集型同步计算阻塞 Electron 主线程 / Node 主事件循环（详见 typescriptProgramCheck.worker.mjs）。
            const workerResult = await runTsProgramCheckInWorker(fullPath, this.COMMAND_TIMEOUT_MS, sessionId, options.signal);

            if (!workerResult.ok) {
                return {
                    path: relativePath,
                    extension: ext,
                    checker: 'ts-program',
                    status: 'error',
                    message: workerResult.error || 'TypeScript 项目级类型检查执行失败。',
                    durationMs: Date.now() - start
                };
            }

            if (workerResult.hasTsconfig) {
                const diagnostics: SyntaxCheckDiagnostic[] = workerResult.diagnostics || [];

                if (diagnostics.length === 0) {
                    return {
                        path: relativePath,
                        extension: ext,
                        checker: 'ts-program',
                        status: 'ok',
                        message: `TypeScript 项目级类型检查通过（tsconfig: ${workerResult.tsconfigBasename}）。`,
                        durationMs: Date.now() - start
                    };
                }

                const errorCount = workerResult.errorCount || 0;
                const warnCount = workerResult.warnCount || 0;
                return {
                    path: relativePath,
                    extension: ext,
                    checker: 'ts-program',
                    status: 'error',
                    message: `TypeScript 类型检查发现 ${errorCount} 个错误${warnCount > 0 ? `、${warnCount} 个警告` : ''}。`,
                    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
                    durationMs: Date.now() - start
                };
            }

            // ── 回退：无 tsconfig → 单文件语法解析（保留原逻辑） ──
            const source = await this.readTextFile(fullPath);
            const sourceFile = ts.createSourceFile(
                fullPath,
                source,
                ts.ScriptTarget.Latest,
                true,
                this.resolveScriptKind(ts, ext)
            );

            const parseDiags = (sourceFile.parseDiagnostics || []).slice(0, 30).map((d: any) => {
                const pos = sourceFile.getLineAndCharacterOfPosition(d.start || 0);
                const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
                return {
                    line: pos.line + 1,
                    column: pos.character + 1,
                    message
                } as SyntaxCheckDiagnostic;
            });

            if (parseDiags.length > 0) {
                return {
                    path: relativePath,
                    extension: ext,
                    checker: 'ts-parse',
                    status: 'error',
                    message: parseDiags[0].message,
                    diagnostics: parseDiags,
                    durationMs: Date.now() - start
                };
            }

            return {
                path: relativePath,
                extension: ext,
                checker: 'ts-parse',
                status: 'ok',
                message: 'TS/JS 语法检查通过（无 tsconfig，仅语法解析）。',
                durationMs: Date.now() - start
            };
        } catch (e: any) {
            return {
                path: relativePath,
                extension: ext,
                checker: 'typescript-parser',
                status: 'error',
                message: e?.message || 'TS/JS 类型检查过程发生异常。',
                durationMs: Date.now() - start
            };
        }
    }

    private static async checkJavaScriptWithNode(fullPath: string, relativePath: string, ext: string, start: number): Promise<SyntaxCheckResult> {
        const run = await this.runCommand('node', ['--check', fullPath], path.dirname(fullPath), this.COMMAND_TIMEOUT_MS);
        if (run.code === 0) {
            return {
                path: relativePath,
                extension: ext,
                checker: 'node-check',
                status: 'ok',
                message: 'JavaScript 语法检查通过（node --check）。',
                durationMs: Date.now() - start
            };
        }

        if (run.timedOut) {
            return {
                path: relativePath,
                extension: ext,
                checker: 'node-check',
                status: 'error',
                message: `JavaScript 语法检查超时(${this.COMMAND_TIMEOUT_MS}ms)，未能验证语法（仅反馈）。`,
                durationMs: Date.now() - start
            };
        }

        const output = `${run.stdout}\n${run.stderr}`.trim();
        if (run.code === 127 || /not recognized|No such file or directory/i.test(output)) {
            return {
                path: relativePath,
                extension: ext,
                checker: 'node-check',
                status: 'skipped',
                message: '当前环境不可用 node --check，回退到 TypeScript 解析器检查 JS 语法。',
                durationMs: Date.now() - start
            };
        }

        const diagnostics: SyntaxCheckDiagnostic[] = [];
        const lineMatch = output.match(/:(\d+)(?::\d+)?\s*$/m) || output.match(/:(\d+)\s*$/m);
        const line = lineMatch ? Number(lineMatch[1]) : undefined;
        const messageLine = output
            .split(/\r?\n/)
            .map((s) => s.trim())
            .find((s) => /^SyntaxError:/i.test(s) || /Unexpected token|missing\s/i.test(s));
        const message = messageLine || output || 'JavaScript 语法检查失败（node --check）。';
        diagnostics.push({ line, message });

        return {
            path: relativePath,
            extension: ext,
            checker: 'node-check',
            status: 'error',
            message,
            diagnostics,
            durationMs: Date.now() - start
        };
    }

    private static resolveScriptKind(ts: any, ext: string): number {
        switch (ext) {
            case '.tsx': return ts.ScriptKind.TSX;
            case '.jsx': return ts.ScriptKind.JSX;
            case '.js':
            case '.mjs':
            case '.cjs':
                return ts.ScriptKind.JS;
            case '.mts':
            case '.cts':
            case '.ts':
            default:
                return ts.ScriptKind.TS;
        }
    }

    private static async checkPython(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const run = await this.runCommand('python', ['-m', 'py_compile', fullPath], path.dirname(fullPath), this.COMMAND_TIMEOUT_MS);
        if (run.code === 0) {
            return {
                path: relativePath,
                extension: '.py',
                checker: 'python-py_compile',
                status: 'ok',
                message: 'Python 语法检查通过。',
                durationMs: Date.now() - start
            };
        }

        if (run.timedOut) {
            return {
                path: relativePath,
                extension: '.py',
                checker: 'python-py_compile',
                status: 'error',
                message: `Python 语法检查超时(${this.COMMAND_TIMEOUT_MS}ms)，未能验证语法（仅反馈）。`,
                durationMs: Date.now() - start
            };
        }

        if (run.code === 127 || /not recognized|No such file or directory|can't open file|No module named/i.test(run.stderr + run.stdout)) {
            return {
                path: relativePath,
                extension: '.py',
                checker: 'python-py_compile',
                status: 'error',
                message: '当前环境不可用 python 命令，无法验证 Python 语法（仅反馈）。',
                durationMs: Date.now() - start
            };
        }

        return {
            path: relativePath,
            extension: '.py',
            checker: 'python-py_compile',
            status: 'error',
            message: (run.stderr || run.stdout || 'Python 语法检查失败。').trim(),
            durationMs: Date.now() - start
        };
    }

    private static async checkJava(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const outDir = path.join(path.dirname(fullPath), '.temp', '.syntax-check', 'java');
        await fs.mkdir(outDir, { recursive: true });

        const args = [
            '-J-Duser.language=en',
            '-J-Duser.country=US',
            '-Xlint:none',
            '-proc:none',
            '-implicit:none',
            '-d',
            outDir,
            fullPath
        ];

        const run = await this.runCommand('javac', args, path.dirname(fullPath), this.COMMAND_TIMEOUT_MS);
        if (run.code === 0) {
            return {
                path: relativePath,
                extension: '.java',
                checker: 'javac-single-file',
                status: 'ok',
                message: 'Java 轻量语法检查通过。',
                durationMs: Date.now() - start
            };
        }

        const output = `${run.stdout}\n${run.stderr}`.trim();
        if (run.timedOut) {
            return {
                path: relativePath,
                extension: '.java',
                checker: 'javac-single-file',
                status: 'error',
                message: `Java 语法检查超时(${this.COMMAND_TIMEOUT_MS}ms)，未能验证语法（仅反馈）。`,
                durationMs: Date.now() - start
            };
        }

        if (run.code === 127 || /not recognized|No such file or directory/i.test(output)) {
            return {
                path: relativePath,
                extension: '.java',
                checker: 'javac-single-file',
                status: 'error',
                message: '当前环境不可用 javac 命令，无法验证 Java 语法（仅反馈）。',
                durationMs: Date.now() - start
            };
        }

        const syntaxIndicators = [
            /';' expected/i,
            /not a statement/i,
            /illegal start of expression/i,
            /class, interface, enum, or record expected/i,
            /reached end of file while parsing/i,
            /'\)' expected/i,
            /'\}' expected/i,
            /'\]' expected/i,
            /<identifier> expected/i,
            /unclosed string literal/i
        ];

        const hasSyntaxError = syntaxIndicators.some(re => re.test(output));
        if (!hasSyntaxError) {
            return {
                path: relativePath,
                extension: '.java',
                checker: 'javac-single-file',
                status: 'error',
                message: 'javac 返回了类型/依赖类错误，无法稳定确认纯语法通过（仅反馈）。',
                durationMs: Date.now() - start
            };
        }

        return {
            path: relativePath,
            extension: '.java',
            checker: 'javac-single-file',
            status: 'error',
            message: output || 'Java 语法检查失败。',
            durationMs: Date.now() - start
        };
    }

    private static async runCommand(
        command: string,
        args: string[],
        cwd: string,
        timeoutMs: number
    ): Promise<CommandRunResult> {
        return new Promise((resolve) => {
            const child = spawn(command, args, { cwd, windowsHide: true });
            let stdout = '';
            let stderr = '';
            let done = false;

            const timer = setTimeout(() => {
                if (done) return;
                done = true;
                try { child.kill(); } catch {}
                resolve({ code: -1, stdout, stderr, timedOut: true });
            }, timeoutMs);

            child.stdout.on('data', (d) => { stdout += d.toString(); });
            child.stderr.on('data', (d) => { stderr += d.toString(); });

            child.on('error', (err) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve({ code: 127, stdout, stderr: `${stderr}\n${err.message}`, timedOut: false });
            });

            child.on('close', (code) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve({ code: code ?? 1, stdout, stderr, timedOut: false });
            });
        });
    }

    // ── HTML 语法检查（标签平衡 + 基础结构验证） ──
    private static async checkHtml(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const source = await this.readTextFile(fullPath);
        const ext = '.html';
        const diagnostics: SyntaxCheckDiagnostic[] = [];

        // 自闭合标签（HTML5 规范）
        const voidElements = new Set([
            'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
            'link', 'meta', 'param', 'source', 'track', 'wbr'
        ]);

        // 提取所有标签（忽略注释和 CDATA）
        const tagStack: { name: string; line: number }[] = [];
        const tagRegex = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?\s*([a-zA-Z][a-zA-Z0-9_-]*)\s*[^>]*>/g;
        let match: RegExpExecArray | null;

        while ((match = tagRegex.exec(source)) !== null) {
            // 跳过注释 / CDATA 匹配（group 1 为 undefined）
            if (!match[1]) continue;

            const tagName = match[1].toLowerCase();
            const fullMatch = match[0];
            const isClosing = fullMatch.startsWith('</');
            const isVoid = voidElements.has(tagName);

            // 计算行号
            const line = source.slice(0, match.index).split('\n').length;

            if (isClosing) {
                if (tagStack.length === 0) {
                    diagnostics.push({
                        line, column: 1,
                        message: `多余的闭合标签 </${tagName}>，没有对应的开始标签。`
                    });
                } else {
                    const top = tagStack[tagStack.length - 1];
                    if (top.name === tagName) {
                        tagStack.pop();
                    } else {
                        diagnostics.push({
                            line, column: 1,
                            message: `标签不匹配：期望闭合 </${top.name}>（第 ${top.line} 行），但遇到 </${tagName}>。`
                        });
                        // 尝试恢复：在栈中查找匹配的标签
                        let foundIdx = -1;
                        for (let k = tagStack.length - 1; k >= 0; k--) {
                            if (tagStack[k].name === tagName) { foundIdx = k; break; }
                        }
                        if (foundIdx >= 0) {
                            tagStack.splice(foundIdx);
                        }
                    }
                }
            } else if (!isClosing && !isVoid && !fullMatch.endsWith('/>')) {
                // 非空、非自闭合的开始标签：压栈
                tagStack.push({ name: tagName, line });
            }
            // 自闭合标签不压栈
        }

        // 检查未闭合的标签
        for (const unclosed of tagStack) {
            diagnostics.push({
                line: unclosed.line, column: 1,
                message: `未闭合的标签 <${unclosed.name}>。`
            });
        }

        if (diagnostics.length === 0) {
            return {
                path: relativePath, extension: ext, checker: 'html-tag-balance',
                status: 'ok', message: 'HTML 标签结构检查通过。',
                durationMs: Date.now() - start
            };
        }

        return {
            path: relativePath, extension: ext, checker: 'html-tag-balance',
            status: 'error',
            message: `HTML 结构检查发现 ${diagnostics.length} 个问题。`,
            diagnostics, durationMs: Date.now() - start
        };
    }

    // ── CSS 语法检查（大括号平衡） ──
    private static async checkCss(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const source = await this.readTextFile(fullPath);
        const ext = '.css';
        const diagnostics: SyntaxCheckDiagnostic[] = [];

        // 移除注释（多行 + 单行）
        const stripped = source
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/[^\n]*/g, '');

        // 检查大括号平衡
        let braceDepth = 0;
        const lines = stripped.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const lineText = lines[i];
            for (let j = 0; j < lineText.length; j++) {
                if (lineText[j] === '{') braceDepth++;
                if (lineText[j] === '}') {
                    braceDepth--;
                    if (braceDepth < 0) {
                        diagnostics.push({
                            line: i + 1, column: j + 1,
                            message: '多余的右大括号 "}"，没有匹配的左大括号。'
                        });
                        braceDepth = 0;
                    }
                }
            }
        }

        if (braceDepth > 0) {
            diagnostics.push({
                line: lines.length, column: 1,
                message: `缺少 ${braceDepth} 个右大括号 "}"。`
            });
        }

        if (diagnostics.length === 0) {
            return {
                path: relativePath, extension: ext, checker: 'css-brace-balance',
                status: 'ok', message: 'CSS 大括号结构检查通过。',
                durationMs: Date.now() - start
            };
        }

        return {
            path: relativePath, extension: ext, checker: 'css-brace-balance',
            status: 'error',
            message: `CSS 结构检查发现 ${diagnostics.length} 个问题。`,
            diagnostics, durationMs: Date.now() - start
        };
    }

    // ── XML 语法检查（标签良构性验证） ──
    private static async checkXml(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const source = await this.readTextFile(fullPath);
        const ext = '.xml';
        const diagnostics: SyntaxCheckDiagnostic[] = [];

        // 移除注释和 CDATA 段
        const cleaned = source
            .replace(/<!--[\s\S]*?-->/g, (m) => ' '.repeat(m.length))
            .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, (m) => ' '.repeat(m.length));

        const tagRegex = /<\/?\s*([a-zA-Z_][\w.\-]*)\s*([^>]*?)>/g;
        const tagStack: { name: string; line: number }[] = [];
        let match: RegExpExecArray | null;

        while ((match = tagRegex.exec(cleaned)) !== null) {
            const tagName = match[1];
            const fullMatch = match[0];
            const isClosing = fullMatch.startsWith('</');
            const isSelfClosing = fullMatch.endsWith('/>');
            const line = source.slice(0, match.index).split('\n').length;

            // 跳过 XML 声明和处理指令
            if (fullMatch.startsWith('<?') || fullMatch.startsWith('<!')) continue;

            if (isClosing) {
                if (tagStack.length === 0) {
                    diagnostics.push({
                        line, column: 1,
                        message: `多余的闭合标签 </${tagName}>，没有匹配的开始标签。`
                    });
                } else {
                    const top = tagStack[tagStack.length - 1];
                    if (top.name === tagName) {
                        tagStack.pop();
                    } else {
                        diagnostics.push({
                            line, column: 1,
                            message: `XML 标签不匹配：期望 </${top.name}>（第 ${top.line} 行），遇到 </${tagName}>。`
                        });
                        let foundIdx = -1;
                        for (let k = tagStack.length - 1; k >= 0; k--) {
                            if (tagStack[k].name === tagName) { foundIdx = k; break; }
                        }
                        if (foundIdx >= 0) tagStack.splice(foundIdx);
                    }
                }
            } else if (!isSelfClosing) {
                tagStack.push({ name: tagName, line });
            }
        }

        for (const unclosed of tagStack) {
            diagnostics.push({
                line: unclosed.line, column: 1,
                message: `XML 元素 <${unclosed.name}> 未闭合。`
            });
        }

        if (diagnostics.length === 0) {
            return {
                path: relativePath, extension: ext, checker: 'xml-wellformed',
                status: 'ok', message: 'XML 良构性检查通过。',
                durationMs: Date.now() - start
            };
        }

        return {
            path: relativePath, extension: ext, checker: 'xml-wellformed',
            status: 'error',
            message: `XML 良构性检查发现 ${diagnostics.length} 个问题。`,
            diagnostics, durationMs: Date.now() - start
        };
    }

    // ── SVG 检查（XML 良构 + 画布边界溢出） ──
    private static async checkSvg(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const source = await this.readTextFile(fullPath);
        const ext = '.svg';
        const report = SvgCheckService.checkSource(source);
        const diagnostics: SyntaxCheckDiagnostic[] = report.issues.map((issue) => ({
            line: issue.line,
            column: issue.column,
            message: `${issue.element ? `${issue.element}: ` : ''}${issue.message}${issue.fix ? `（${issue.fix}）` : ''}`,
        }));

        if (report.status === 'error') {
            return {
                path: relativePath, extension: ext, checker: 'svg-bounds',
                status: 'error',
                message: `SVG 结构/边界检查失败：${report.summary}`,
                diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
                durationMs: Date.now() - start
            };
        }

        return {
            path: relativePath, extension: ext, checker: 'svg-bounds',
            status: 'ok',
            message: diagnostics.length > 0
                ? `SVG 结构良构、未越界；有 ${diagnostics.length} 条提示。`
                : 'SVG 结构良构，边界检查通过。',
            diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
            durationMs: Date.now() - start
        };
    }

    // ── Markdown 语法检查（基础可读性验证） ──
    private static async checkMarkdown(fullPath: string, relativePath: string, start: number): Promise<SyntaxCheckResult> {
        const source = await this.readTextFile(fullPath);
        const ext = '.md';

        // Markdown 是宽容的标记语言，无严格的「语法错误」概念
        if (source.trim().length === 0) {
            return {
                path: relativePath, extension: ext, checker: 'md-basic',
                status: 'ok', message: 'Markdown 文件内容为空，无需检查。',
                durationMs: Date.now() - start
            };
        }

        return {
            path: relativePath, extension: ext, checker: 'md-basic',
            status: 'ok', message: 'Markdown 语法检查通过（纯文本标记语言，无严格语法约束）。',
            durationMs: Date.now() - start
        };
    }

    private static offsetToLineColumn(source: string, offset: number): { line: number; column: number } {
        const clamped = Math.max(0, Math.min(offset, source.length));
        const before = source.slice(0, clamped);
        const lines = before.split(/\r\n|\n|\r/);
        const line = lines.length;
        const column = (lines[lines.length - 1] || '').length + 1;
        return { line, column };
    }
}
