/**
 * agent-desktop Worker 的 Electron utilityProcess 生产路径端到端验收。
 *
 * 与 test-desktop-worker.mjs（child_process 兜底路径）互补：
 * 生产环境走的是 Electron utilityProcess + process.parentPort 通道，
 * 本脚本在真实 Electron 主进程里用 UtilityProcess 同款语义拉起
 * agentDesktopMcpWorker.cjs，验证：
 *   1. utilityProcess.fork 能加载 worker bundle（CJS，无 ESM 加载问题）；
 *   2. parentPort 通道握手（worker.ready，协议版本 1）；
 *   3. MCP 连接真实 agent-desktop CLI 并拿到完整工具清单；
 *   4. 真实调用 desktop_status（Windows UIA 无障碍树）；
 *   5. utilityProcess 可被整树终止，无残留。
 *
 * 运行前置：pnpm --filter deepseek-ide-agent-electron run build:desktop-worker
 * 运行：node electron/scripts/test-desktop-utility-process.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const WORKER_ENTRY = path.join(ELECTRON_ROOT, 'dist', 'workers', 'agentDesktopMcpWorker.cjs');

const require = createRequire(path.join(ELECTRON_ROOT, 'package.json'));
const electronBinary = require('electron');

const reports = [];
function report(name, detail = '') {
    reports.push({ name, detail });
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
}

function processExists(pid) {
    if (!pid) return false;
    const result = spawnSync('powershell.exe', [
        '-NoProfile', '-Command',
        `if (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { '1' } else { '0' }`,
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return result.status === 0 && result.stdout.trim() === '1';
}

/** 生成在 Electron 主进程内运行的 harness（CJS，避免 ESM/打包差异） */
function buildHarnessSource(workerEntry, cliCommand, cliArgs, wsRoot) {
    return `'use strict';
const { app, utilityProcess } = require('electron');

const WORKER_ENTRY = ${JSON.stringify(workerEntry)};
const CLI_COMMAND = ${JSON.stringify(cliCommand)};
const CLI_ARGS = ${JSON.stringify(cliArgs)};
const WS_ROOT = ${JSON.stringify(wsRoot)};
const SCOPE = { sessionId: 'desktop-utility-e2e-session', sessionDir: WS_ROOT + '/session' };

function out(tag, obj) {
    process.stdout.write('E2E_PROBE ' + tag + ' ' + JSON.stringify(obj) + '\\n');
}
function fail(message) {
    out('FAIL', { message: String(message) });
    try { app.exit(1); } catch { process.exit(1); }
    setTimeout(() => process.exit(1), 500).unref();
}

const watchdog = setTimeout(() => fail('harness watchdog timeout'), 45000);

app.whenReady().then(async () => {
    const child = utilityProcess.fork(WORKER_ENTRY, [], {
        serviceName: 'desktop-utility-e2e-' + SCOPE.sessionId,
        stdio: 'pipe',
        env: { ...process.env, AGENT_SESSION_ID: SCOPE.sessionId, AGENT_SESSION_DIR: SCOPE.sessionDir, DESKTOP_SESSION_ID: SCOPE.sessionId, DESKTOP_SESSION_DIR: SCOPE.sessionDir },
    });
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});
    let spawnReported = false;
    const reportSpawn = () => {
        if (spawnReported) return;
        spawnReported = true;
        out('SPAWNED', { pid: child.pid ?? null, hostPid: process.pid });
    };
    child.on('spawn', reportSpawn);
    // 兜底：若 spawn 事件未触发（异常环境），800ms 后按当前 pid 快照上报，便于诊断
    setTimeout(reportSpawn, 800).unref();

    const pending = new Map();
    let seq = 0;
    child.on('message', (m) => {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'worker.ready') {
            out('READY', { protocolVersion: m.protocolVersion, workerPid: m.pid });
            rpc('mcp.connect', {
                config: { command: CLI_COMMAND, args: CLI_ARGS, cwd: WS_ROOT, env: { ...process.env } },
            });
            return;
        }
        if (m.type === 'mcp.result') {
            const entry = pending.get(m.requestId);
            if (!entry) return;
            pending.delete(m.requestId);
            if (m.ok) entry.resolve(m.data);
            else entry.reject(new Error((m.code || 'err') + ': ' + (m.error || '')));
        }
    });
    child.on('exit', (code) => out('WORKER_EXIT', { code }));

    function rpc(type, payload) {
        const requestId = 'u-' + (++seq);
        return new Promise((resolve, reject) => {
            pending.set(requestId, { resolve, reject });
            child.postMessage({ type, requestId, scope: SCOPE, ...payload });
            setTimeout(() => {
                if (pending.has(requestId)) {
                    pending.delete(requestId);
                    reject(new Error(type + ' timeout'));
                }
            }, 25000).unref();
        }).then(
            (data) => { handleResult(type, data); return data; },
            (err) => fail(err && err.message ? err.message : err),
        );
    }

    async function handleResult(type, data) {
        if (type === 'mcp.connect') {
            const tools = Array.isArray(data.tools) ? data.tools : [];
            out('CONNECT', { toolCount: tools.length, hasSnapshot: tools.some((t) => t.name === 'desktop_snapshot') });
            await rpc('mcp.call', { name: 'desktop_status', args: {}, timeoutMs: 20000 });
            return;
        }
        if (type === 'mcp.call') {
            const text = data && Array.isArray(data.content)
                ? data.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\\n')
                : JSON.stringify(data);
            const okPlatform = /"platform"\\s*:\\s*"windows"/i.test(text);
            const okGranted = /"accessibility"[\\s\\S]*"granted"/i.test(text);
            out('CALL', { okPlatform, okGranted, bytes: text.length });
            out('DONE', {});
            clearTimeout(watchdog);
            try { app.exit(okPlatform && okGranted ? 0 : 1); } catch { process.exit(okPlatform && okGranted ? 0 : 1); }
        }
    }
}).catch((err) => fail(err && err.message ? err.message : err));
`;
}

async function main() {
    await fs.access(WORKER_ENTRY);
    report('worker bundle 存在', WORKER_ENTRY);

    // 解析 agent-desktop 原生二进制
    const npmRootResult = spawnSync('npm', ['root', '-g'], { shell: true, encoding: 'utf8', windowsHide: true });
    const npmRoot = (npmRootResult.stdout || '').trim();
    const binaryName = process.arch === 'arm64' ? 'agent-desktop-win32-arm64.exe' : 'agent-desktop-win32-x64.exe';
    const nativeBin = path.join(npmRoot, 'agent-desktop', 'bin', binaryName);
    let cliCommand = nativeBin;
    try {
        await fs.access(nativeBin);
    } catch {
        cliCommand = 'agent-desktop.cmd';
    }
    report('agent-desktop CLI 解析', cliCommand);

    const wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-desktop-upe2e-'));
    const harnessPath = path.join(wsRoot, 'utility-e2e-main.cjs');
    await fs.writeFile(harnessPath, buildHarnessSource(WORKER_ENTRY, cliCommand, ['mcp'], wsRoot), 'utf8');

    // 启动真实 Electron（不开窗口，只跑主进程 harness）
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, [harnessPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        windowsHide: true,
    });

    const probes = {};
    let stderrTail = '';
    let exited = null;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        for (const line of String(chunk).split(/\r?\n/)) {
            if (!line.startsWith('E2E_PROBE ')) continue;
            const rest = line.slice('E2E_PROBE '.length);
            const space = rest.indexOf(' ');
            const tag = rest.slice(0, space);
            try {
                probes[tag] = JSON.parse(rest.slice(space + 1));
            } catch {
                probes[tag] = {};
            }
        }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-2000);
    });
    const exitCode = await new Promise((resolve) => {
        const timer = setTimeout(() => {
            try { child.kill(); } catch {}
            resolve(-1);
        }, 60_000);
        child.on('exit', (code) => {
            clearTimeout(timer);
            resolve(code);
        });
    });
    exited = exitCode;

    // ── 断言 ──
    assert.ok(probes.SPAWNED, `utilityProcess 未能 spawn worker；stderr: ${stderrTail.slice(-300)}`);
    assert.ok(probes.SPAWNED.pid && probes.SPAWNED.pid !== probes.SPAWNED.hostPid,
        `worker pid=${probes.SPAWNED.pid} 必须独立于主进程 pid=${probes.SPAWNED.hostPid}`);
    report('utilityProcess 进程隔离', `worker pid=${probes.SPAWNED.pid}, main pid=${probes.SPAWNED.hostPid}`);

    assert.ok(probes.READY, '未收到 worker.ready（parentPort 通道异常）');
    assert.equal(probes.READY.protocolVersion, 2, 'protocol version must be 2');
    report('parentPort 通道握手', `protocolVersion=${probes.READY.protocolVersion}`);

    assert.ok(probes.CONNECT, '未完成 mcp.connect');
    assert.ok(probes.CONNECT.toolCount > 50, `expected >50 tools, got ${probes.CONNECT.toolCount}`);
    assert.ok(probes.CONNECT.hasSnapshot, 'must include desktop_snapshot');
    report('MCP 握手与工具清单（utilityProcess 内）', `${probes.CONNECT.toolCount} 个工具`);

    assert.ok(probes.CALL, '未完成 desktop_status 调用');
    assert.ok(probes.CALL.okPlatform, 'platform must be windows');
    assert.ok(probes.CALL.okGranted, 'accessibility must be granted');
    report('真实调用 desktop_status（Windows UIA）', `platform=windows, accessibility=granted, ${probes.CALL.bytes} 字节`);

    assert.equal(exited, 0, `Electron harness 退出码应为 0，实际 ${exited}；stderr: ${stderrTail.slice(-300)}`);
    report('Electron harness 干净退出', `exit=${exited}`);

    // 确认 worker 进程无残留（harness 退出时代理应随之结束；宽限 1s 后复查）
    const workerPid = probes.SPAWNED?.pid;
    await new Promise((r) => setTimeout(r, 1000));
    if (workerPid) {
        const alive = processExists(workerPid);
        // utilityProcess 随主进程退出会被 Electron 回收；若仍存活属泄漏
        assert.equal(alive, false, `worker pid=${workerPid} 不应残留`);
        report('worker 进程无残留', `pid=${workerPid} 已回收`);
    }

    await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {});
    console.log(`\n✅ agent-desktop utilityProcess 生产路径 E2E 全部通过（${reports.length} 项）`);
    process.exit(0);
}

main().catch((error) => {
    console.error('\n❌ E2E 失败:', error);
    process.exit(1);
});
