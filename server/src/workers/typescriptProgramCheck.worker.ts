import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as TypeScript from 'typescript';
interface CheckDiagnostic { line: number; column: number; message: string; }
interface CheckResult { ok: boolean; error?: string; hasTsconfig?: boolean; tsconfigBasename?: string;
    diagnostics?: CheckDiagnostic[]; errorCount?: number; warnCount?: number; defaultLib?: string; typescriptVersion?: string; }
interface CheckRequest { requestId?: number; fullPath: string; sessionId?: string; }
if (!parentPort)
    throw new Error('typescriptProgramCheck.worker 必须在 worker_threads 环境下运行');
const port = parentPort;
const sessionId = typeof workerData?.sessionId === 'string' ? workerData.sessionId.trim() : '';
if (!sessionId)
    throw new Error('typescriptProgramCheck.worker 需要非空 workerData.sessionId，禁止 default 共享');
port.on('message', async (msg: CheckRequest | undefined) => { const requestId = msg && msg.requestId;
    if (!msg || msg.sessionId !== sessionId) { if (Number.isInteger(requestId))
            port.postMessage({ type: 'result', requestId, sessionId, ok: false,
                error: 'TypeScript 检查请求 session 与 worker 初始化 scope 不匹配' });
        return;
    }
    try { const result = await runCheck(msg.fullPath);
        port.postMessage({ type: 'result', requestId, sessionId, ...result });
    } catch (err: any) { port.postMessage({ type: 'result', requestId, sessionId, ok: false,
            error: (err && err.message) || String(err) });
    }
});
async function runCheck(fullPath: string): Promise<CheckResult> { let ts: typeof TypeScript;
    try { const runtimeRequire = process.resourcesPath
            ? createRequire(path.join(process.resourcesPath, 'app.asar', 'package.json'))
            : createRequire(import.meta.url);
        // asar 里的 typescript 被 electron-builder 剔除了 lib.*.d.ts（它的 excludedExts 含 d.ts），
        // 直接 require 会缺少标准库。生产包把编译器与 lib 一起放在 resources/typescript-runtime，
        // 优先使用该副本，让 getDefaultLibFilePath 能按同目录解析。
        const packagedRuntime = process.resourcesPath
            ? path.join(process.resourcesPath, 'typescript-runtime', 'lib', 'typescript.js')
            : '';
        ts = (packagedRuntime && fs.existsSync(packagedRuntime)
            ? runtimeRequire(packagedRuntime)
            : runtimeRequire('typescript')) as typeof TypeScript;
    } catch { return { ok: false, error: '未安装 TypeScript 运行时解析器，无法完成 TS/JS 语法门禁。' };
    }
    const dir = path.dirname(fullPath);
    const tsconfigPath = ts.findConfigFile(dir, ts.sys.fileExists);
    if (!tsconfigPath)
        return { ok: true, hasTsconfig: false };
    const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    const parsedConfig = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dir, {}, tsconfigPath);
    const fileNames = parsedConfig.fileNames.length > 0 ? parsedConfig.fileNames : [fullPath];
    const program = ts.createProgram({ rootNames: fileNames.includes(fullPath) ? fileNames : [...fileNames, fullPath],
        options: { ...parsedConfig.options, noEmit: true }, host: ts.createCompilerHost(parsedConfig.options) });
    const allDiagnostics = ts.getPreEmitDiagnostics(program).filter((d) => Boolean(d.file)
        && path.normalize(d.file!.fileName) === path.normalize(fullPath));
    const diagnostics: CheckDiagnostic[] = allDiagnostics.slice(0, 30).map((d) => {
        const pos = d.file ? d.file.getLineAndCharacterOfPosition(d.start ?? 0) : { line: 0, character: 0 };
        const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
        const severity = d.category === 0 ? 'warning' : 'error';
        return { line: pos.line + 1, column: pos.character + 1,
            message: severity === 'warning' ? `[warning] ${message}` : message,
        };
    });
    return { ok: true, hasTsconfig: true, tsconfigBasename: path.basename(tsconfigPath), diagnostics,
        errorCount: allDiagnostics.filter((d) => d.category !== 0).length,
        warnCount: allDiagnostics.filter((d) => d.category === 0).length,
        // 供生产自检确认打包后仍能解析 typescript 标准库（lib.*.d.ts）
        defaultLib: ts.getDefaultLibFilePath(parsedConfig.options), typescriptVersion: ts.version,
    };
}
port.postMessage({ type: 'ready', sessionId });
