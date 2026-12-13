import { describe, expect, it } from 'vitest';
import { runCommand } from './DiagnosticsWorkerCore.js';

/**
 * 诊断命令的输出必须设上限：编译器的错误流可以把 worker 内存顶穿，
 * 再经 IPC 回传主进程。这里锁住“截断而不是无限缓冲”的行为。
 */
describe('DiagnosticsWorkerCore.runCommand output cap', () => {
    it('caps oversized stdout instead of buffering without limit', async () => {
        const result = await runCommand(
            process.execPath,
            ['-e', "process.stdout.write('x'.repeat(3_000_000))"],
            process.cwd(),
            30_000,
        );
        expect(result.stdout.length).toBeLessThanOrEqual(1_000_000);
        expect(result.outputTruncated).toBe(true);
    }, 60_000);

    it('keeps small output intact', async () => {
        const result = await runCommand(
            process.execPath,
            ['-e', "process.stdout.write('ok')"],
            process.cwd(),
            30_000,
        );
        expect(result.stdout).toBe('ok');
        expect(result.outputTruncated).toBe(false);
    }, 30_000);
});