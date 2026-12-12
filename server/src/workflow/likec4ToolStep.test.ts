/**
 * workflow tool 节点 × LikeC4 集成测试。
 *
 * 验证目标（用户要求"likec4 工具必须能被 workflow 的 tool 节点集成"）：
 * 1) likec4 工具不在 workflow 禁用清单内；
 * 2) tool 步骤能真实执行 likec4 工具（走 ToolManager，context 与 workflow 一致：有 workspaceRoot/sessionId，无 emit）；
 * 3) 工具返回的结构化 `status` 能被 workflow 判定：error → 步骤失败阻断后续；allowErrorResult 可放行；
 * 4) no-rules / unavailable 这类"未定态"不会误判失败。
 */
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ToolManager } from '@/services/ToolManager.js';
import { LikeC4Tools } from '@/tools/LikeC4Tools.js';
import { DefaultWorkflowStepExecutor } from '@/workflow/WorkflowStepExecutor.js';
import type { WorkflowToolExecutor } from '@/workflow/workerProtocol.js';
import { isWorkflowToolForbidden } from '@/workflow/workflowToolPolicy.js';

const COMPLIANT = `specification { element system }
model {
  system api "API" {
    description "接口服务"
  }
}
views {
  view index {
    title "系统上下文"
    include *
  }
}
`;

describe('workflow tool 节点 × LikeC4', () => {
    let root: string;
    let toolManager: ToolManager;
    let executor: DefaultWorkflowStepExecutor;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(tmpdir(), 'likec4-wf-'));
        toolManager = new ToolManager();
        for (const definition of LikeC4Tools.getDefinitions()) {
            toolManager.registerTool({
                ...definition,
                execute: async (params: any, context: any) =>
                    definition.execute(params, { ...(context || {}), workspaceRoot: root }),
            });
        }
        // 与 workflow 的 tool 执行路径一致：委托方把 workspaceRoot/sessionId/sessionDir 传下去，
        // 且**不传 emit**（这正是 P0 断链的根源，工具必须自洽，不能依赖 emit）。
        const executeTool: WorkflowToolExecutor = async (request: any, signal: AbortSignal) =>
            toolManager.executeTool(
                String(request?.userId || 'user-1'),
                String(request?.toolName),
                request?.args || {},
                String(request?.traceId || 'trace-1'),
                {
                    workspaceRoot: request?.workspaceRoot,
                    sessionId: request?.sessionId,
                    sessionDir: request?.sessionDir,
                    abortSignal: signal,
                    runId: request?.runId,
                    stepPath: request?.stepPath,
                } as any,
            );
        executor = new DefaultWorkflowStepExecutor({ executeTool });
    });

    afterEach(async () => {
        // Windows 上 likec4/工具会留下正在写入的 .tools 等目录，rm 可能撞 ENOTEMPTY；
        // 用重试参数消除清理竞态（断言本身不受影响）。
        await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    const context = (stepPath: string) => ({
        root,
        sessionId: 'session-look',
        sessionDir: path.join(root, '.session'),
        stepPath,
        traceId: 'trace-1',
        runId: 'run-1',
        userId: 'user-1',
        abortSignal: new AbortController().signal,
    } as any);

    it('likec4 工具不被 workflow 禁用', () => {
        for (const name of ['create_likec4_model', 'update_likec4_model', 'validate_likec4_model', 'check_likec4_rules', 'export_likec4_svg']) {
            expect(isWorkflowToolForbidden(name)).toBe(false);
        }
    });

    it('tool 步骤能真实创建模型，output.status=ok', async () => {
        const result = await executor.execute('tool', {
            with: { tool: 'create_likec4_model', args: { name: 'system', content: COMPLIANT } },
        }, context('create'));

        const output = (result as any).output;
        expect(output.status).toBe('ok');
        expect(output.modelPath).toBe('.c4/system.c4');
        // workflow 内没有 emit：必须如实报告预览不可用
        expect(output.previewOpened).toBe(false);
        expect(await fs.readFile(path.join(root, '.c4', 'system.c4'), 'utf8')).toContain('接口服务');
    });

    it('校验失败让 workflow 步骤失败（status=error 触发阻断）', async () => {
        await executor.execute('tool', {
            // 写坏模型本身也会让 update 返回 status=error；这里只想准备"坏模型现场"，故显式放行
            with: { tool: 'update_likec4_model', args: { path: 'broken', content: 'this is not likec4' }, allowErrorResult: true },
        }, context('write-broken'));

        await expect(executor.execute('tool', {
            with: { tool: 'validate_likec4_model', args: {} },
        }, context('validate-broken'))).rejects.toThrow(/执行失败/);
    });

    it('allowErrorResult 放行校验失败，仍能拿到 status=error 供后续判断', async () => {
        await executor.execute('tool', {
            // 写坏模型本身也会让 update 返回 status=error；这里只想准备"坏模型现场"，故显式放行
            with: { tool: 'update_likec4_model', args: { path: 'broken', content: 'this is not likec4' }, allowErrorResult: true },
        }, context('write-broken'));

        const result = await executor.execute('tool', {
            with: { tool: 'validate_likec4_model', args: {}, allowErrorResult: true },
        }, context('validate-tolerated'));

        const output = (result as any).output;
        expect(output.status).toBe('error');
        expect(output.errorCount).toBeGreaterThan(0);
    });

    it('企业规则检查可在 workflow 内作为质量门（无规则时不阻断）', async () => {
        await executor.execute('tool', {
            with: { tool: 'create_likec4_model', args: { name: 'system', content: COMPLIANT } },
        }, context('create'));

        const noRules = await executor.execute('tool', {
            with: { tool: 'check_likec4_rules', args: {} },
        }, context('rules-none'));
        expect((noRules as any).output.status).toBe('no-rules');

        // 规范不达标 → status=error → 步骤失败（真实质量门）
        await expect(executor.execute('tool', {
            with: {
                tool: 'check_likec4_rules',
                args: { rules: { requireDescription: ['system'], requireMetadata: { system: ['owner'] } } },
            },
        }, context('rules-fail'))).rejects.toThrow(/执行失败/);
    });

    it('tool 步骤缺 with.tool 时按 validation 报错', async () => {
        await expect(executor.execute('tool', { with: { args: {} } }, context('missing-tool')))
            .rejects.toThrow(/缺少 with\.tool/);
    });
});