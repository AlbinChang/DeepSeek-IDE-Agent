import { afterAll, describe, expect, it, vi } from 'vitest';
import iconv from 'iconv-lite';

import {
    SystemTools,
    buildEncodingHint,
    buildFailureHints,
    buildPowerShellWriteHint,
    decodeCommandOutput,
    findDestructiveCommand,
    resetEncodingHintThrottle,
    stripPowerShellErrorRecords,
    takeEncodingHintOnce,
    terminatePosixCommandGroup,
} from '@/tools/SystemTools.js';
import { ProcessSafetyGuard } from '@/services/ProcessSafetyGuard.js';
import { PowerShellSessionManager } from '@/services/PowerShellSessionManager.js';

const TEST_PS_SCOPE = {
    sessionId: 'systemtools-test-session',
    sessionDir: `${process.cwd()}/.temp/systemtools-test-session`,
};

afterAll(() => {
    // 首次 PowerShell 命令会后台预热长驻宿主，测试结束统一释放，避免影响其他用例。
    PowerShellSessionManager.getInstance().disposeAll();
});

describe('SystemTools.getEnvInfo single-flight cache', () => {
    it('shares concurrent probes and returns isolated cached snapshots', async () => {
        const internals = SystemTools as any;
        const previousCache = internals.envInfoCache;
        const previousPromise = internals.envInfoPromise;
        internals.envInfoCache = null;
        internals.envInfoPromise = null;
        let calls = 0;
        const spy = vi.spyOn(internals, 'probeEnvInfo').mockImplementation(async () => {
            calls += 1;
            await new Promise(resolve => setTimeout(resolve, 20));
            return { OS: 'test-os', timestamp: 1 };
        });
        try {
            const [first, second] = await Promise.all([
                SystemTools.getEnvInfo(),
                SystemTools.getEnvInfo(),
            ]);
            expect(calls).toBe(1);
            expect(first).toEqual({ OS: 'test-os', timestamp: 1 });
            expect(second).toEqual(first);
            expect(first).not.toBe(second);

            const cached = await SystemTools.getEnvInfo();
            expect(calls).toBe(1);
            cached.OS = 'mutated';
            expect((await SystemTools.getEnvInfo()).OS).toBe('test-os');
        } finally {
            spy.mockRestore();
            internals.envInfoCache = previousCache;
            internals.envInfoPromise = previousPromise;
        }
    });
});

describe('SystemTools failure hints', () => {
    it('suggests writing a file for broken inline python', () => {
        const hint = buildFailureHints(
            'python -c "print(1)"',
            'partial',
            'IndentationError: expected an indented block',
        );
        expect(hint).toContain('.py');
        expect(hint).toContain('部分输出');
    });

    it('suggests guarding missing paths', () => {
        const hint = buildFailureHints(
            'Get-Content .temp/missing.json',
            'other output',
            'Get-Content : Cannot find path ... because it does not exist.',
        );
        expect(hint).toContain('Test-Path');
    });

    it('suggests retry/backoff for network failures', () => {
        const hint = buildFailureHints(
            'python collect.py',
            '',
            'HTTPSConnectionPool(host=\'push2.eastmoney.com\'): Max retries exceeded',
        );
        expect(hint).toContain('重试');
    });

    it('本地子进程超时不会被误判成「外部接口不可达」', () => {
        // 真实故障（2026-11-26）：Chrome 被相对路径的 --user-data-dir 卡在错误对话框上，
        // Python 抛 subprocess.TimeoutExpired，旧逻辑因为匹配 "timed out" 给出了网络建议。
        const stderr = [
            'Traceback (most recent call last):',
            'subprocess.TimeoutExpired: Command \'[\'C:/Program Files/Google/Chrome/Application/chrome.exe\', '
            + '\'--headless=new\', \'--user-data-dir=.temp/render/edge-profile\']\' timed out after 90 seconds',
        ].join('\n');
        const hint = buildFailureHints('python render_png.py --run-dir .temp/x', '', stderr);
        expect(hint).not.toContain('外部接口不可达');
        expect(hint).toContain('子进程超时');
        expect(hint).toContain('绝对路径');
    });

    it('adds nothing for unrecognized failures', () => {
        expect(buildFailureHints('echo hi', '', 'boom')).toBe('');
    });

    it('PowerShell 解析失败时报「落盘 + ${var}」而不是什么都不说', () => {
        // 真实日志：python -B -c "…re.findall(r'<th[^>]*width:([0-9.]+)%', h)[:12])"
        const hint = buildFailureHints(
            'python -B -c "import re; print(re.findall(r\'<th([0-9.]+)\', h)[:12])"',
            '',
            "At line:6 char:53\n+ ... print('  widths6', re.findall(...)[:12 ...\n+ Missing type name after '['.\nThe string is missing the terminator: '.",
        );
        expect(hint).toContain('write_file');
        expect(hint).toContain('${var}');
    });

    it('UTF-8 BOM 读取失败时建议 utf-8-sig', () => {
        const hint = buildFailureHints(
            'python -c "import json; json.load(open(\'a.json\', encoding=\'utf-8\'))"',
            '',
            'json.decoder.JSONDecodeError: Unexpected UTF-8 BOM (decode using utf-8-sig)',
        );
        expect(hint).toContain('utf-8-sig');
    });

    it('node 读到 BOM 时给「写文件用 write_file / UTF8Encoding(false)」，不再甩给脚本块', () => {
        // 真实日志（2026-11-29）：PS 5.1 `Set-Content -Encoding UTF8` 写 JSON → node 报 Unexpected token '\uFEFF'，
        // 旧逻辑只认 python 文案，落进 `{ } 被当脚本块` 分支，agent 连改 4 次都没修好。
        const hint = buildFailureHints(
            "'{\"slug\":\"demo\"}' | Set-Content -Encoding UTF8 .temp/job.json; node make-gif.mjs --job .temp/job.json",
            'EXIT=3',
            "场景 JSON 解析失败：Unexpected token '\uFEFF', \"\uFEFF{\"animati\"... is not valid JSON",
        );
        expect(hint).toContain('BOM');
        expect(hint).toContain('write_file');
        expect(hint).toContain('UTF8Encoding($false)');
        expect(hint).not.toContain('脚本块');
    });

    it('内联脚本双引号被 PS 5.1 吞掉时给 \\" 或落盘建议', () => {
        // 真实日志：node -e 'const fs=require("fs")…' → node 实际收到 require(fs) → Expression expected
        const hint = buildFailureHints(
            'node -e \'const fs=require("fs");console.log("jobs written")\'',
            '',
            "[eval]:1\nconst fs=require(fs);const d=.temp/x/;\n                             ^\nExpression expected\nSyntaxError: Unexpected token '.'",
        );
        expect(hint).toContain('双引号');
        expect(hint).toContain('.mjs');
        expect(hint).toContain('\\"');
    });

    it('PowerShell 自己跑重活超时时不甩 GUI 提示', () => {
        const hint = buildFailureHints(
            '$b=[System.IO.File]::ReadAllBytes("a.png"); while($i -lt $b.Length){ $len=($b[$i] -shl 24); $i += 12 }',
            'acTL num_frames=102',
            '[Error] Command timed out after 60000ms',
        );
        expect(hint).toContain('PowerShell 自身');
        expect(hint).not.toContain('GUI');
    });

    it('非 git 仓库时提示 git init 而不是继续重试', () => {
        const hint = buildFailureHints(
            'git status --short --branch',
            '',
            'git : fatal: not a git repository (or any of the parent directories): .git',
        );
        expect(hint).toContain('不是 git 仓库');
        expect(hint).toContain('git init');
    });
});

describe('PowerShell 错误记录清理', () => {
    it('删掉 At line / + ~~~ / CategoryInfo 样板并保留真实输出', () => {
        const raw = [
            '{"out":"x.json","objects":27}',
            'node : [gen] 冒泡排序 · 时长 12.16s · fps 20',
            'At line:1 char:1',
            '+ node .workflow/tools/gen-sort-scene.mjs --mode demo --values "1,2,3,4 ...',
            '+ ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
            '    + CategoryInfo          : NotSpecified: ([gen] 冒泡排序 · 时长... · 比较 11 · 交换 0:String) [], RemoteException',
            '    + FullyQualifiedErrorId : NativeCommandError',
            ' ',
            '=== camera & text bands ===',
        ].join('\r\n');
        const cleaned = stripPowerShellErrorRecords(raw);
        expect(cleaned).toContain('{"out":"x.json","objects":27}');
        expect(cleaned).toContain('=== camera & text bands ===');
        expect(cleaned).not.toContain('At line:1');
        expect(cleaned).not.toContain('CategoryInfo');
        expect(cleaned).not.toContain('FullyQualifiedErrorId');
        expect(cleaned).not.toContain('~~~');
        // `prog : message` 是原生命令真正的 stderr，必须保留
        expect(cleaned).toContain('node : [gen]');
    });

    it('没有 At line 时原样返回，不动正常输出', () => {
        const raw = 'plain\noutput';
        expect(stripPowerShellErrorRecords(raw)).toBe(raw);
    });
});

describe('PS 5.1 写文件的 BOM 预检', () => {
    const originalPlatform = process.platform;
    const setPlatform = (value: NodeJS.Platform) => {
        Object.defineProperty(process, 'platform', { value, configurable: true });
    };

    afterAll(() => setPlatform(originalPlatform));

    it('win32 + Set-Content -Encoding UTF8 写 json 时提前警告 BOM', () => {
        setPlatform('win32');
        expect(buildPowerShellWriteHint("'{}' | Set-Content -Encoding UTF8 .temp/job.json", 'powershell')).toContain('BOM');
    });

    it('非 win32、cmd、以及写纯文本日志时不打扰', () => {
        setPlatform('linux');
        expect(buildPowerShellWriteHint("'{}' | Set-Content -Encoding UTF8 .temp/job.json", 'powershell')).toBe('');
        setPlatform('win32');
        expect(buildPowerShellWriteHint("'{}' | Set-Content -Encoding UTF8 .temp/job.json", 'cmd')).toBe('');
        expect(buildPowerShellWriteHint("'x' | Set-Content -Encoding UTF8 out.log", 'powershell')).toBe('');
        expect(buildPowerShellWriteHint("'x' | Set-Content -Encoding Default out.json", 'powershell')).toBe('');
    });
});

describe('SystemTools encoding hints', () => {
    it('suggests read_file / explicit -Encoding for Get-Content without encoding', () => {
        const hint = buildEncodingHint('Get-Content docs/需求.md', '中文内容', '');
        expect(hint).toContain('read_file');
        expect(hint).toContain('-Encoding Default');
        expect(hint).toContain('-Encoding UTF8');
    });

    it('does not nag when the command already specifies -Encoding', () => {
        expect(buildEncodingHint('Get-Content -Encoding UTF8 docs/a.md', '中文内容', '')).toBe('');
        expect(buildEncodingHint('Get-Content -Encoding Default docs/a.md', '中文内容', '')).toBe('');
    });

    it('does not nag for ASCII output or non-reader commands', () => {
        expect(buildEncodingHint('Get-Content docs/a.txt', 'plain ascii', '')).toBe('');
        expect(buildEncodingHint('git log --pretty=format:', '中文提交信息', '')).toBe('');
    });

    it('flags replacement characters regardless of command shape', () => {
        const hint = buildEncodingHint('echo test', '\uFFFD\uFFFD\uFFFD', '');
        expect(hint).toContain('read_file');
        expect(hint).not.toContain('-Encoding Default');
    });

    it('不对 Select-String 提示 -Encoding（PS 5.1 无此参数，真实日志 102/107 次噪音）', () => {
        expect(buildEncodingHint("Select-String -Path a.md -Pattern '中文'", '中文内容', '')).toBe('');
    });

    it('不把参数里的 type 当成文本读取命令', () => {
        expect(buildEncodingHint('python tool.py --type 中文', '中文内容', '')).toBe('');
    });
});

describe('SystemTools command output encoding', () => {
    it('decodes GBK command output bytes instead of assuming UTF-8', () => {
        const text = '中文编码测试：GBK 输出';
        expect(decodeCommandOutput(iconv.encode(text, 'gbk'))).toContain(text);
        expect(decodeCommandOutput(Buffer.from(text, 'utf8'))).toContain(text);
    });

    it('strips ANSI escapes after decoding', () => {
        const raw = Buffer.concat([Buffer.from('\x1b[31m'), iconv.encode('中文', 'gbk'), Buffer.from('\x1b[0m')]);
        expect(decodeCommandOutput(raw)).toBe('中文');
    });
});

describe('SystemTools.executePowerShellCommand validation', () => {
    it('rejects missing timeout', async () => {
        await expect(SystemTools.executePowerShellCommand('echo hello', process.cwd(), undefined, 0, null)).rejects.toThrow(
            'timeout 为必填项'
        );
    });

    it('rejects nested shell launchers inside command text', async () => {
        await expect(SystemTools.executePowerShellCommand('powershell -Command "echo hello"', process.cwd(), undefined, 30000, null)).rejects.toThrow(
            'command 中禁止再嵌套 shell 启动器'
        );
    });
});

describe('SystemTools.executePowerShellCommand runtime options', () => {
    it('does not spawn a command when already cancelled', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(SystemTools.executePowerShellCommand(
            'Write-Output not-run', process.cwd(), undefined, 30_000, null, undefined, undefined, controller.signal,
        )).rejects.toThrow('命令已被取消');
    });

    it('passes extra environment variables to the child shell', async () => {
        const result = await SystemTools.executePowerShellCommand(
            'Write-Output $env:WORKFLOW_TEST_ENV',
            process.cwd(),
            undefined,
            30_000,
            null,
            undefined,
            { WORKFLOW_TEST_ENV: 'env-ok' },
            undefined,
            TEST_PS_SCOPE,
        );
        expect(result.status).toBe('success');
        expect(result.stdout).toContain('env-ok');
    });

    describe('POSIX command process groups', () => {
        it('terminates the owned process group rather than only the shell', () => {
            const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
            const child = { pid: 12345, kill: vi.fn() };
            try {
                terminatePosixCommandGroup(child, 'test');
                expect(kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
                expect(child.kill).not.toHaveBeenCalled();
            } finally {
                kill.mockRestore();
            }
        });
    });

    it.skipIf(process.platform !== 'win32')('reuses one long-lived PowerShell host across regular commands', async () => {
        const scope = { ...TEST_PS_SCOPE, sessionId: 'systemtools-session-reuse' };
        const manager = PowerShellSessionManager.getInstance();
        try {
            expect(await manager.prewarm(scope)).toBe(true);

            const first = await SystemTools.executePowerShellCommand(
                'Write-Output $PID', process.cwd(), 'u', 30_000, null, undefined, undefined, undefined, scope,
            );
            const second = await SystemTools.executePowerShellCommand(
                'Write-Output $PID', process.cwd(), 'u', 30_000, null, undefined, undefined, undefined, scope,
            );

            expect(first.status).toBe('success');
            expect(second.status).toBe('success');
            expect(first.stdout.trim()).toBe(second.stdout.trim());
        } finally {
            manager.dispose(scope);
        }
    }, 30_000);

    it.skipIf(process.platform !== 'win32')('keeps exit-code semantics for commands that call exit', async () => {
        const result = await SystemTools.executePowerShellCommand(
            'exit 5', process.cwd(), undefined, 30_000, null,
        );

        expect(result.status).toBe('error');
        expect(result.code).toBe(5);
    });

    it.skipIf(process.platform !== 'win32')('falls back to one-shot spawn when session scope is omitted', async () => {
        const prevId = process.env.AGENT_SESSION_ID;
        const prevDir = process.env.AGENT_SESSION_DIR;
        delete process.env.AGENT_SESSION_ID;
        delete process.env.AGENT_SESSION_DIR;
        try {
            const result = await SystemTools.executePowerShellCommand(
                'Write-Output "one-shot-ok"', process.cwd(), undefined, 30_000, null,
            );
            expect(result.status).toBe('success');
            expect(result.stdout).toContain('one-shot-ok');
        } finally {
            if (prevId !== undefined) process.env.AGENT_SESSION_ID = prevId;
            if (prevDir !== undefined) process.env.AGENT_SESSION_DIR = prevDir;
        }
    });

    it.skipIf(process.platform !== 'win32')('does not report a pipeline cut by Select-Object -First as a failure', async () => {
        // 真实故障（2026-11-28）：`git status --short | Select-Object -First N` 结束后
        // $LASTEXITCODE 是 -1（原生进程被提前关闭），旧实现据此报 code=-1 假失败。
        const scope = { ...TEST_PS_SCOPE, sessionId: 'systemtools-session-pipeline' };
        const manager = PowerShellSessionManager.getInstance();
        try {
            expect(await manager.prewarm(scope)).toBe(true);
            const result = await SystemTools.executePowerShellCommand(
                'git status --short | Select-Object -First 5', process.cwd(), 'u', 30_000, null,
                undefined, undefined, undefined, scope,
            );
            expect(result.status).toBe('success');
            expect(Number(result.code)).toBe(0);
        } finally {
            manager.dispose(scope);
        }
    }, 30_000);

    it('kills the command when the abort signal fires', async () => {
        const controller = new AbortController();
        const started = Date.now();
        const guard = vi.spyOn(ProcessSafetyGuard.getInstance(), 'guard').mockResolvedValue(undefined);
        try {
            const pending = SystemTools.executePowerShellCommand(
                'Start-Sleep -Seconds 30',
                process.cwd(),
                undefined,
                60_000,
                null,
                undefined,
                undefined,
                controller.signal,
                { ...TEST_PS_SCOPE, sessionId: 'systemtools-abort' },
            );
            setTimeout(() => controller.abort(), 100);
            const result = await pending;
            expect(result.status).toBe('error');
            expect(Date.now() - started).toBeLessThan(10_000);
            expect(JSON.stringify(result)).toContain('取消');
        } finally {
            guard.mockRestore();
        }
    });
});

describe('SystemTools.executeCmdCommand validation', () => {
    it('rejects missing timeout', async () => {
        await expect(SystemTools.executeCmdCommand('echo hello', process.cwd(), undefined, 0, null)).rejects.toThrow(
            'timeout 为必填项'
        );
    });

    it('rejects nested shell launchers inside command text', async () => {
        await expect(SystemTools.executeCmdCommand('cmd /c "echo hello"', process.cwd(), undefined, 30000, null)).rejects.toThrow(
            'command 中禁止再嵌套 shell 启动器'
        );
    });

    it('blocks real disk formatting before spawning the shell', async () => {
        await expect(SystemTools.executeCmdCommand('format D:', process.cwd(), undefined, 30000, null)).rejects.toThrow(
            '稳定性拦截'
        );
    });
});

describe('SystemTools destructive command detection', () => {
    it('does not mistake git --pretty=format: for the disk format command', () => {
        // 生产日志回归：cmd/powershell 都被误拦截，模型只能反复猜关键词
        expect(findDestructiveCommand(
            'git log --since=2026-09-27 --name-only --pretty=format: > .command/output.txt'
        )).toBeNull();
        expect(findDestructiveCommand('git log --pretty=format:"%h %s" -5')).toBeNull();
        expect(findDestructiveCommand(
            'git log --name-only --since=2026-09-27 --pretty=format: | Select-Object -First 5'
        )).toBeNull();
    });

    it('ignores the word format/shutdown in comments, strings and arguments', () => {
        expect(findDestructiveCommand(
            '# Parse report files to check the format\nGet-Content "report.txt" -TotalCount 5'
        )).toBeNull();
        expect(findDestructiveCommand('git commit -m "format the code; shutdown handling"')).toBeNull();
        expect(findDestructiveCommand('dotnet format')).toBeNull();
        expect(findDestructiveCommand('Get-ChildItem | Format-Table Name, Length')).toBeNull();
    });

    it('still blocks real disk formatting', () => {
        expect(findDestructiveCommand('format D:')).toBe('format（磁盘格式化）');
        expect(findDestructiveCommand('Format /q C:')).toBe('format（磁盘格式化）');
        expect(findDestructiveCommand('C:\\Windows\\System32\\format.com D:')).toBe('format（磁盘格式化）');
        expect(findDestructiveCommand('cmd /c "format D:"')).toBe('format（磁盘格式化）');
    });

    it('still blocks destructive commands', () => {
        expect(findDestructiveCommand('rm -rf /')).not.toBeNull();
        expect(findDestructiveCommand('sudo rm -rf /etc')).not.toBeNull();
        expect(findDestructiveCommand('mkfs.ext4 /dev/sdb1')).not.toBeNull();
        expect(findDestructiveCommand('dd if=/dev/zero of=/dev/sda')).not.toBeNull();
        expect(findDestructiveCommand('shutdown /s /t 0')).not.toBeNull();
        expect(findDestructiveCommand('net user attacker P@ss /add')).not.toBeNull();
        expect(findDestructiveCommand('reg add HKLM\\Software\\X /v Y /d 1')).not.toBeNull();
        expect(findDestructiveCommand('icacls C:\\Windows /grant Everyone:F')).not.toBeNull();
        expect(findDestructiveCommand(':(){ :|:& };:')).not.toBeNull();
        expect(findDestructiveCommand('echo x > /dev/sda')).not.toBeNull();
        expect(findDestructiveCommand('bash -c "rm -rf /"')).not.toBeNull();
    });

    it('allows normal cleanup and safe redirections', () => {
        expect(findDestructiveCommand('rm -rf ./build')).toBeNull();
        expect(findDestructiveCommand('rm -rf node_modules')).toBeNull();
        expect(findDestructiveCommand('git log > /dev/null 2>&1')).toBeNull();
        expect(findDestructiveCommand('net use Z: \\\\server\\share')).toBeNull();
        expect(findDestructiveCommand('reg query HKCU\\Software')).toBeNull();
    });
});

describe('takeEncodingHintOnce', () => {
    const getContentCmd = "Get-Content '报告.md'";

    it('每条温和建议每个进程只发一次', () => {
        resetEncodingHintThrottle();
        // 中文输出但未乱码：属于「温和提示」，第一次发，之后不重复
        const first = takeEncodingHintOnce(getContentCmd, '封面图：最近 8 期营业收入', '');
        const second = takeEncodingHintOnce(getContentCmd, '另一份中文输出', '');

        expect(first).toContain('未指定 -Encoding');
        expect(second).toBe('');
    });

    it('真正乱码每次都报，不受节流影响', () => {
        resetEncodingHintThrottle();
        takeEncodingHintOnce(getContentCmd, '正常中文', '');

        const garbled1 = takeEncodingHintOnce(getContentCmd, '\uFFFD\uFFFD\uFFFD', '');
        const garbled2 = takeEncodingHintOnce(getContentCmd, '\uFFFD\uFFFD\uFFFD', '');

        expect(garbled1).toContain('疑似乱码');
        expect(garbled2).toContain('疑似乱码');
    });

    it('不读文本的命令不受影响', () => {
        resetEncodingHintThrottle();
        expect(takeEncodingHintOnce('python build.py --name 中文', '中文输出', '')).toBe('');
    });
});