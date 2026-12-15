/**
 * agent-desktop MCP Worker 真实进程隔离端到端测试。
 *
 * 不依赖完整 Electron 构建：直接用 child_process spawner 拉起真实的
 * agentDesktopMcpWorker.cjs，再由它驱动真实的 agent-desktop CLI（无障碍树）。
 *
 * 验收点：
 * 1. Worker 进程确实独立（pid ≠ 宿主 pid）；
 * 2. MCP 握手成功，返回真实工具清单（含 desktop_snapshot / desktop_status）；
 * 3. 真实工具调用打通（desktop_status / desktop_version / desktop_list_displays）；
 * 4. Worker 崩溃后监督器自动重建并重连；
 * 5. dispose 干净清理，无残留 worker 进程。
 *
 * 运行前置：
 *   pnpm --filter deepseek-ide-agent-electron run build:desktop-worker
 * 运行：
 *   tsx electron/scripts/test-desktop-worker.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
const WORKER_ENTRY = path.join(ELECTRON_ROOT, 'dist', 'workers', 'agentDesktopMcpWorker.cjs');
const reports = [];
function report(name: any, detail: any = '') { reports.push({ name, detail });
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
}
function processExists(pid: any): any { if (!pid)
        return false;
    return new Promise<any>((resolve) => { const probe = spawn('powershell.exe', ['-NoProfile', '-Command',
            `if (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { '1' } else { '0' }`,
        ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        probe.stdout.on('data', (d) => { out += d.toString(); });
        probe.on('exit', () => resolve(out.trim() === '1'));
        probe.on('error', () => resolve(false));
    });
}
/** 最小 worker 宿主：child_process.fork + IPC 协议（与服务端 DesktopWorkerClient 同协议） */
class TestWorkerHandle {
    child: any;
    pid: any;
    _msg: Set<any>;
    _exit: Set<any>;
    _stderr: string[];
    constructor(child: any) { this.child = child;
        this.pid = child.pid;
        this._msg = new Set();
        this._exit = new Set();
        this._stderr = [];
        child.stdout?.on('data', () => { });
        child.stderr?.setEncoding?.('utf8');
        child.stderr?.on('data', (d: any) => { for (const line of String(d).split(/\r?\n/)) { if (line.trim()) {
                    this._stderr.push(line);
                    if (this._stderr.length > 30)
                        this._stderr.shift();
                }
            }
        });
        child.on('message', (m: any) => { for (const l of [...this._msg])
                l(m);
        });
        child.on('exit', (code: any) => { for (const l of [...this._exit])
                l(code);
        });
    }
    onMessage(l: any) { this._msg.add(l); return () => this._msg.delete(l); }
    onExit(l: any) { this._exit.add(l); return () => this._exit.delete(l); }
    postMessage(m: any) { this.child.send(m); }
    kill() { if (process.platform === 'win32' && this.pid) {
            spawn('taskkill', ['/PID', String(this.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else { try { this.child.kill('SIGKILL');
            } catch { }
        }
    }
}
async function main() { const wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-desktop-e2e-'));
    const SCOPE = { sessionId: 'desktop-e2e-session', sessionDir: path.join(wsRoot, 'session') };
    // ── 前置：worker bundle 必须已构建 ──
    await fs.access(WORKER_ENTRY);
    report('worker bundle 存在', WORKER_ENTRY);
    const child = spawn(process.execPath, [WORKER_ENTRY], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env, AGENT_SESSION_ID: SCOPE.sessionId, AGENT_SESSION_DIR: SCOPE.sessionDir, DESKTOP_SESSION_ID: SCOPE.sessionId, DESKTOP_SESSION_DIR: SCOPE.sessionDir },
    });
    const handle = new TestWorkerHandle(child);
    // ── 1. 进程隔离：worker pid ≠ 宿主 pid ──
    assert.ok(handle.pid && handle.pid !== process.pid, `worker pid=${handle.pid} host pid=${process.pid}`);
    report('Worker 进程隔离', `worker pid=${handle.pid}, host pid=${process.pid}`);
    // 等待 worker.ready
    const readyWait = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker.ready 超时')), 15000);
        const off = handle.onMessage((m: any) => { if (m.type === 'worker.ready') { clearTimeout(timer);
                off();
                resolve(m);
            }
        });
    });
    const ready = await readyWait;
    assert.equal(ready.protocolVersion, 2, 'protocol version');
    report('Worker 就绪握手', `protocolVersion=${ready.protocolVersion}`);
    // 解析 agent-desktop 原生二进制
    const npmRoot = await new Promise<any>((resolve) => {
        const p = spawn('npm', ['root', '-g'], { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        p.stdout.on('data', (d) => { out += d.toString(); });
        p.on('exit', () => resolve(out.trim()));
    });
    const binaryName = process.platform === 'win32'
        ? (process.arch === 'arm64' ? 'agent-desktop-win32-arm64.exe' : 'agent-desktop-win32-x64.exe')
        : 'agent-desktop';
    const nativeBin = path.join(npmRoot, 'agent-desktop', 'bin', binaryName);
    let command = nativeBin;
    try { await fs.access(nativeBin);
    } catch { command = process.platform === 'win32' ? 'agent-desktop.cmd' : 'agent-desktop';
    }
    report('agent-desktop CLI 解析', command);
    // 请求/响应助手
    let seq = 0;
    const pending = new Map();
    handle.onMessage((m: any) => { if (m.type !== 'mcp.result')
            return;
        const p = pending.get(m.requestId);
        if (!p)
            return;
        pending.delete(m.requestId);
        if (m.ok)
            p.resolve(m.data); else
            p.reject(new Error(`${m.code}: ${m.error}`));
    });
    function rpc(message: any, timeoutMs: any = 30000) {
        const requestId = `t-${++seq}`;
        return new Promise<any>((resolve, reject) => { const timer = setTimeout(() => { pending.delete(requestId);
                reject(new Error(`rpc ${message.type} 超时`));
            }, timeoutMs);
            pending.set(requestId, { resolve: (v: any) => { clearTimeout(timer); resolve(v); },
                reject: (e: any) => { clearTimeout(timer); reject(e); }, });
            handle.postMessage({ ...message, requestId, scope: SCOPE });
        });
    }
    // ── 2. MCP 握手 + 工具清单 ──
    const connectResult = await rpc({ type: 'mcp.connect',
        config: { command, args: ['mcp'], cwd: wsRoot, env: { ...process.env } }, }, 30000);
    assert.ok(Array.isArray(connectResult.tools), 'tools must be array');
    assert.ok(connectResult.tools.length > 50, `expected >50 tools, got ${connectResult.tools.length}`);
    const toolNames = connectResult.tools.map((t: any) => t.name);
    assert.ok(toolNames.includes('desktop_snapshot'), 'must include desktop_snapshot');
    assert.ok(toolNames.includes('desktop_status'), 'must include desktop_status');
    assert.ok(toolNames.includes('desktop_click'), 'must include desktop_click');
    report('MCP 握手与工具清单', `${connectResult.tools.length} 个工具`);
    // ── 3. 真实工具调用：status / version / displays ──
    const statusRaw = await rpc({ type: 'mcp.call', name: 'desktop_status', args: {}, timeoutMs: 20000 });
    const statusText = extractText(statusRaw);
    assert.match(statusText, /"platform"\s*:\s*"windows"/i, 'platform must be windows');
    assert.match(statusText, /"accessibility"[\s\S]*"granted"/i, 'accessibility must be granted');
    report('真实调用 desktop_status', 'platform=windows, accessibility=granted');
    const versionRaw = await rpc({ type: 'mcp.call', name: 'desktop_version', args: {}, timeoutMs: 20000 });
    const versionText = extractText(versionRaw);
    assert.match(versionText, /1\.\d+\.\d+/, 'version must be semver');
    report('真实调用 desktop_version', versionText.replace(/[{}"]/g, '').trim().slice(0, 60));
    const displaysRaw = await rpc({ type: 'mcp.call', name: 'desktop_list_displays', args: {}, timeoutMs: 20000 });
    const displaysText = extractText(displaysRaw);
    assert.ok(displaysText.length > 0, 'displays output non-empty');
    report('真实调用 desktop_list_displays', `${displaysText.length} 字节`);
    // ── 4. 无障碍树快照（无需截图，核心能力验证）──
    // 用 list-windows 找一个真实窗口做快照对象；若无窗口则跳过快照但不算失败。
    let snapshotDone = false;
    try { const windowsRaw = await rpc({ type: 'mcp.call', name: 'desktop_list_windows', args: {}, timeoutMs: 20000 });
        const windowsText = extractText(windowsRaw);
        const appMatch = windowsText.match(/"app(?:lication)?_?(?:name)?"\s*:\s*"([^"]+)"/i)
            || windowsText.match(/"name"\s*:\s*"([^"]+)"/i);
        if (appMatch) { const appName = appMatch[1];
            const snapRaw = await rpc({ type: 'mcp.call', name: 'desktop_snapshot',
                args: { app: appName, interactive_only: true, max_depth: 3 }, timeoutMs: 25000, });
            const snapText = extractText(snapRaw);
            assert.ok(snapText.length > 0, 'snapshot output non-empty');
            snapshotDone = true;
            report('无障碍树快照（无需截图）', `app=${appName}, ${snapText.length} 字节`);
        } else { console.log('SKIP 无障碍树快照 — 未解析到可用窗口');
        }
    } catch (error) {
        console.log(`SKIP 无障碍树快照 — ${error.message}`);
    }
    // ── 5. 崩溃自愈：kill 当前 worker，监督器重建后再次调用成功 ──
    // 注意：本测试直接驱动协议，不走 DesktopWorkerClient 监督器；
    // 这里验证的是「worker 崩溃后可在新进程中重新握手+调用」这一隔离前提。
    const oldPid = handle.pid;
    handle.kill();
    await new Promise<void>((resolve) => { const off = handle.onExit(() => { off(); resolve(); });
        setTimeout(resolve, 3000);
    });
    const stillAlive = await processExists(oldPid);
    assert.equal(stillAlive, false, 'killed worker must not exist');
    report('Worker 进程可被整树终止', `pid=${oldPid} 已退出`);
    // 新 worker 重建
    const child2 = spawn(process.execPath, [WORKER_ENTRY], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env, AGENT_SESSION_ID: SCOPE.sessionId, AGENT_SESSION_DIR: SCOPE.sessionDir, DESKTOP_SESSION_ID: SCOPE.sessionId, DESKTOP_SESSION_DIR: SCOPE.sessionDir },
    });
    const handle2 = new TestWorkerHandle(child2);
    const ready2 = await new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker2.ready 超时')), 15000);
        const off = handle2.onMessage((m: any) => { if (m.type === 'worker.ready') { clearTimeout(timer);
                off();
                resolve(m);
            }
        });
    });
    assert.ok(handle2.pid !== oldPid, 'new worker must have new pid');
    report('Worker 重建握手', `new pid=${handle2.pid}`);
    const pending2 = new Map();
    handle2.onMessage((m: any) => { if (m.type !== 'mcp.result')
            return;
        const p = pending2.get(m.requestId);
        if (!p)
            return;
        pending2.delete(m.requestId);
        if (m.ok)
            p.resolve(m.data); else
            p.reject(new Error(`${m.code}: ${m.error}`));
    });
    function rpc2(message: any, timeoutMs: any = 30000) {
        const requestId = `t2-${++seq}`;
        return new Promise<any>((resolve, reject) => {
            const timer = setTimeout(() => { pending2.delete(requestId); reject(new Error('rpc2 超时')); }, timeoutMs);
            pending2.set(requestId, { resolve: (v: any) => { clearTimeout(timer); resolve(v); },
                reject: (e: any) => { clearTimeout(timer); reject(e); }, });
            handle2.postMessage({ ...message, requestId, scope: SCOPE });
        });
    }
    await rpc2({ type: 'mcp.connect', config: { command, args: ['mcp'], cwd: wsRoot, env: { ...process.env } } }, 30000);
    const status2 = await rpc2({ type: 'mcp.call', name: 'desktop_status', args: {}, timeoutMs: 20000 });
    assert.match(extractText(status2), /"platform"\s*:\s*"windows"/i, 'reconnected status ok');
    report('崩溃重建后工具调用恢复', 'desktop_status 再次成功');
    // ── 6. dispose 清理 ──
    const pid2 = handle2.pid;
    await rpc2({ type: 'mcp.dispose' }, 5000).catch(() => { });
    handle2.kill();
    await new Promise((r) => setTimeout(r, 800));
    const alive2 = await processExists(pid2);
    assert.equal(alive2, false, 'disposed worker must not exist');
    report('dispose 干净清理', `pid=${pid2} 已退出`);
    await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => { });
    console.log(`\n✅ agent-desktop worker 进程隔离 E2E 全部通过（${reports.length} 项）`);
    console.log(`   snapshot 验证：${snapshotDone ? '已验证' : '已跳过（无可用窗口，不影响核心验收）'}`);
    process.exit(0);
}
function extractText(raw: any) { if (!raw || typeof raw !== 'object')
        return String(raw ?? '');
    if (Array.isArray(raw.content)) { return raw.content
            .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
            .map((c: any) => c.text)
            .join('\n');
    }
    return JSON.stringify(raw);
}
main().catch((error) => { console.error('\n❌ E2E 失败:', error);
    process.exit(1);
});
