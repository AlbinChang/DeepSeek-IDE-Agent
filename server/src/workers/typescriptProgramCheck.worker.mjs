import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';

if (!parentPort) {
    throw new Error('typescriptProgramCheck.worker 必须在 worker_threads 环境下运行');
}

const sessionId = typeof workerData?.sessionId === 'string' ? workerData.sessionId.trim() : '';
if (!sessionId) {
    throw new Error('typescriptProgramCheck.worker 需要非空 workerData.sessionId，禁止 default 共享');
}

parentPort.on('message', async (msg) => {
    const requestId = msg && msg.requestId;
    const fullPath = msg && msg.fullPath;
    if (!msg || msg.sessionId !== sessionId) {
        if (Number.isInteger(requestId)) {
            parentPort.postMessage({
                type: 'result',
                requestId,
                sessionId,
                ok: false,
                error: 'TypeScript 检查请求 session 与 worker 初始化 scope 不匹配',
            });
        }
        return;
    }
    try {
        const result = await runCheck(fullPath);
        parentPort.postMessage({ type: 'result', requestId, sessionId, ...result });
    } catch (err) {
        parentPort.postMessage({
            type: 'result',
            requestId,
            sessionId,
            ok: false,
            error: (err && err.message) || String(err),
        });
    }
});

async function runCheck(fullPath) {
    let ts;
    try {
        const runtimeRequire = process.resourcesPath
            ? createRequire(path.join(process.resourcesPath, 'app.asar', 'package.json'))
            : createRequire(import.meta.url);
        // asar 里的 typescript 被 electron-builder 剔除了 lib.*.d.ts（它的 excludedExts 含 d.ts），
        // 直接 require 会缺少标准库。生产包把编译器与 lib 一起放在 resources/typescript-runtime，
        // 优先使用该副本，让 getDefaultLibFilePath 能按同目录解析。
        const packagedRuntime = process.resourcesPath
            ? path.join(process.resourcesPath, 'typescript-runtime', 'lib', 'typescript.js')
            : '';
        ts = packagedRuntime && fs.existsSync(packagedRuntime)
            ? runtimeRequire(packagedRuntime)
            : runtimeRequire('typescript');
    } catch {
        return { ok: false, error: '未安装 TypeScript 运行时解析器，无法完成 TS/JS 语法门禁。' };
    }

    const dir = path.dirname(fullPath);
    const tsconfigPath = ts.findConfigFile(dir, ts.sys.fileExists);
    if (!tsconfigPath) return { ok: true, hasTsconfig: false };

    const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    const parsedConfig = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dir, {}, tsconfigPath);
    const fileNames = parsedConfig.fileNames.length > 0 ? parsedConfig.fileNames : [fullPath];
    const program = ts.createProgram({
        rootNames: fileNames.includes(fullPath) ? fileNames : [...fileNames, fullPath],
        options: { ...parsedConfig.options, noEmit: true },
        host: ts.createCompilerHost(parsedConfig.options),
    });

    const allDiagnostics = ts.getPreEmitDiagnostics(program).filter((d) => {
        if (!d.file) return false;
        return path.normalize(d.file.fileName) === path.normalize(fullPath);
    });
    const diagnostics = allDiagnostics.slice(0, 30).map((d) => {
        const pos = (d.file && d.file.getLineAndCharacterOfPosition && d.file.getLineAndCharacterOfPosition(d.start || 0))
            || { line: 0, character: 0 };
        const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
        const severity = d.category === 0 ? 'warning' : 'error';
        return {
            line: pos.line + 1,
            column: pos.character + 1,
            message: severity === 'warning' ? `[warning] ${message}` : message,
        };
    });

    return {
        ok: true,
        hasTsconfig: true,
        tsconfigBasename: path.basename(tsconfigPath),
        diagnostics,
        errorCount: allDiagnostics.filter((d) => d.category !== 0).length,
        warnCount: allDiagnostics.filter((d) => d.category === 0).length,
        // 供生产自检确认打包后仍能解析 typescript 标准库（lib.*.d.ts）
        defaultLib: ts.getDefaultLibFilePath(parsedConfig.options),
        typescriptVersion: ts.version,
    };
}

parentPort.postMessage({ type: 'ready', sessionId });
