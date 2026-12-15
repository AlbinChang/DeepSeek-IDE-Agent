/**
 * 打包产物离线自检。
 *
 * 在 electron-builder 生成 win-unpacked 之后执行，用产物自带的 Electron 以 Node 模式
 * 加载 app.asar / resources 中的真实模块，避免「安装包打得出来、目标机器跑不起来」。
 *
 * 用法：
 *   tsx scripts/verify-package.ts            # 默认检查 release/win-unpacked
 *   tsx scripts/verify-package.ts --dir <path>
 *   tsx scripts/verify-package.ts --skip-browser
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensurePackageProbe } from './build-hooks.ts';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_ROOT = path.resolve(__dirname, '..');
function readArg(name: any, fallback: any) { const index = process.argv.indexOf(name);
    if (index === -1)
        return fallback;
    return process.argv[index + 1] || fallback;
}
const unpackedDir = path.resolve(ELECTRON_ROOT, readArg('--dir', 'release/win-unpacked'));
const skipBrowser = process.argv.includes('--skip-browser');
const exePath: any = ['DeepSeek IDE Agent.exe']
    .map((name) => path.join(unpackedDir, name))
    .find((candidate) => fs.existsSync(candidate));
if (!exePath) {
    console.error(`[Verify] 未找到打包产物可执行文件: ${unpackedDir}`);
    process.exit(1);
}
const resourcesDir = path.join(unpackedDir, 'resources');
const probePath = await ensurePackageProbe();
function runProbe(): Promise<{ code: number; stdout: string; stderr: string }> { return new Promise((resolve) => { const child = spawn(exePath, [probePath], { cwd: unpackedDir,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VERIFY_RESOURCES: resourcesDir,
                ...(skipBrowser ? { VERIFY_SKIP_BROWSER: '1' } : {}), } as NodeJS.ProcessEnv, windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'] as const, });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => { if (process.platform === 'win32' && child.pid) {
                const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                killer.on('error', () => { try { child.kill();
                    }
                    catch { /* already exited */ }
                });
            } else { child.kill();
            }
            resolve({ code: 124, stdout, stderr: `${stderr}\n[Verify] 探针执行超时（120s）` });
        }, 120000);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', (error) => { clearTimeout(timer);
            resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
        });
        child.on('exit', (code) => { clearTimeout(timer);
            resolve({ code: code ?? 1, stdout, stderr });
        });
    });
}
const { code, stdout, stderr } = await runProbe();
const checks: any[] = [];
for (const line of stdout.split(/\r?\n/)) { if (!line.startsWith('@@CHECK@@ '))
        continue;
    try { checks.push(JSON.parse(line.slice('@@CHECK@@ '.length)));
    } catch {
        // 忽略非结构化输出
    }
}
if (checks.length === 0) { console.error('[Verify] 探针没有返回任何检查结果，打包产物可能无法启动。');
    if (stdout.trim())
        console.error(stdout.trim());
    if (stderr.trim())
        console.error(stderr.trim());
    process.exit(1);
}
console.log(`\n[Verify] 打包产物自检: ${unpackedDir}`);
for (const item of checks) { const mark = item.ok ? '  OK  ' : ' FAIL ';
    console.log(`${mark} ${item.name}${item.detail ? `  —  ${item.detail}` : ''}`);
}
const failed = checks.filter((item) => !item.ok);
if (code !== 0) { if (stderr.trim())
        console.error(`\n[Verify] stderr:\n${stderr.trim().slice(-4000)}`);
    console.error(`\n[Verify] 探针进程异常退出（exit=${code}），即使结构化检查未报告失败也不能验收。`);
    process.exit(1);
}
if (failed.length) { if (stderr.trim())
        console.error(`\n[Verify] stderr:\n${stderr.trim().slice(-4000)}`);
    console.error(`\n[Verify] 自检失败: ${failed.map((item) => item.name).join(', ')}`);
    process.exit(1);
}
console.log(`\n[Verify] 通过：${checks.length} 项检查全部正常（exit=${code}）。`);
