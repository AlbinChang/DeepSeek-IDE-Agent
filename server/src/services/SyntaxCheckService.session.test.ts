import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SyntaxCheckService, shutdownSyntaxCheckSession } from './SyntaxCheckService.js';

const workerPath = fileURLToPath(new URL('../workers/typescriptProgramCheck.worker.mjs', import.meta.url));

describe('SyntaxCheckService session-scoped TypeScript worker', () => {
    let workspaceRoot = '';

    beforeAll(async () => {
        workspaceRoot = await mkdtemp(path.join(tmpdir(), 'syntax-session-'));
        await writeFile(path.join(workspaceRoot, 'tsconfig.json'), JSON.stringify({
            compilerOptions: { strict: true, noEmit: true },
            include: ['*.ts'],
        }));
        await writeFile(path.join(workspaceRoot, 'ok.ts'), 'export const value: number = 1;\n');
        await writeFile(path.join(workspaceRoot, 'bad.ts'), 'export const value: number = "bad";\n');
    });

    afterAll(async () => {
        if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
    });

    it('写文件门禁缺 scope 或空 scope 直接拒绝', async () => {
        await expect(SyntaxCheckService.checkFiles(workspaceRoot, ['ok.ts'], undefined as any))
            .rejects.toThrow(/sessionId/);
        await expect(SyntaxCheckService.checkFiles(workspaceRoot, ['ok.ts'], { sessionId: ' ' }))
            .rejects.toThrow(/sessionId/);
    });

    it('不同 session 并发检查互不消费对方 pending 响应', async () => {
        const [resultA, resultB] = await Promise.all([
            SyntaxCheckService.checkFiles(workspaceRoot, ['ok.ts'], { sessionId: 'syntax-A' }),
            SyntaxCheckService.checkFiles(workspaceRoot, ['bad.ts'], { sessionId: 'syntax-B' }),
        ]);
        expect(resultA[0]).toMatchObject({ status: 'ok', checker: 'ts-program' });
        expect(resultB[0]).toMatchObject({ status: 'error', checker: 'ts-program' });
        expect(resultB[0].diagnostics?.[0]?.message).toContain('number');
        // 两个 TS worker 并发冷启动；并行全量负载下 20s 默认超时不够（历史上多次误报）
    }, 60_000);

    it('取消 A 不终止 B 的 worker，也不拒绝 B 的 pending', async () => {
        const controller = new AbortController();
        const cancelled = SyntaxCheckService.checkFiles(
            workspaceRoot,
            ['ok.ts'],
            { sessionId: 'cancel-A' },
            { signal: controller.signal },
        );
        const survivor = SyntaxCheckService.checkFiles(workspaceRoot, ['ok.ts'], { sessionId: 'cancel-B' });
        controller.abort();
        const [cancelledResult, survivorResult] = await Promise.all([cancelled, survivor]);
        expect(cancelledResult[0].status).toBe('error');
        expect(cancelledResult[0].message).toContain('取消');
        expect(survivorResult[0]).toMatchObject({ status: 'ok', checker: 'ts-program' });
    }, 60_000);

    it('worker 初始化绑定 session，并拒绝异 session 请求', async () => {
        const worker = new Worker(workerPath, { workerData: { sessionId: 'worker-A' } });
        try {
            const mismatch = await new Promise<any>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('worker response timeout')), 15_000);
                worker.on('error', reject);
                worker.on('message', (message) => {
                    if (message.type === 'ready') {
                        expect(message.sessionId).toBe('worker-A');
                        worker.postMessage({ requestId: 1, sessionId: 'worker-B', fullPath: path.join(workspaceRoot, 'ok.ts') });
                    } else if (message.requestId === 1) {
                        clearTimeout(timer);
                        resolve(message);
                    }
                });
            });
            expect(mismatch).toMatchObject({ ok: false, sessionId: 'worker-A' });
            expect(mismatch.error).toContain('不匹配');
        } finally {
            await worker.terminate();
        }
    }, 60_000);

    it('会话关闭时 terminate 该 session 的 worker，后续检查自动重建（第 65 轮 R65-2）', async () => {
        const [first] = await SyntaxCheckService.checkFiles(workspaceRoot, ['ok.ts'], { sessionId: 'syntax-close' });
        expect(first).toMatchObject({ status: 'ok', checker: 'ts-program' });

        expect(shutdownSyntaxCheckSession('syntax-close')).toBe(true);
        // 幂等：worker 已不在时不报错，只返回 false
        expect(shutdownSyntaxCheckSession('syntax-close')).toBe(false);

        // 关闭只清当前 session 的 worker，后续检查会新建一个并照常工作
        const [again] = await SyntaxCheckService.checkFiles(workspaceRoot, ['ok.ts'], { sessionId: 'syntax-close' });
        expect(again).toMatchObject({ status: 'ok', checker: 'ts-program' });
    }, 60_000);
});
