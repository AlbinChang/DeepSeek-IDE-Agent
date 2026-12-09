/**
 * esb-tcp × workflow 编排契约：
 * - `validate_workflow` 能识别 esb_tcp_*（不报 tool_unknown / tool_forbidden）；
 * - `call: tool` 步骤可直接执行 TCP 用例；
 * - 断言失败让步骤失败（默认抛 E-ASSERT-001），`continueOnError` 可容忍；
 * - `outputFormat: "json"` 的结构化输出可被 `${ .steps.x.output.* }` 表达式读取。
 *
 * 真实 Worker 进程依赖构建产物，缺失时整组跳过。
 */
import { existsSync, promises as fs } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AgentService } from '@/services/AgentService.js';
import { DefaultWorkflowStepExecutor, type WorkflowStepExecutionContext } from '@/workflow/WorkflowStepExecutor.js';
import { WorkflowRunner } from '@/workflow/WorkflowRunner.js';
import { WorkflowRunSession } from '@/workflow/WorkflowRunSession.js';
import { WorkflowRunStore } from '@/workflow/WorkflowRunStore.js';
import { lintWorkflowDocument } from '@/workflow/workflowLint.js';
import type { WorkflowDefinition, WorkflowEvent, WorkflowRunInfo } from '@/workflow/types.js';
import { EsbTcpProcessClient } from '@/esbtcp/EsbTcpProcessClient.js';
import { ESB_TCP_ERROR_CODES } from '@/esbtcp/esbTcpProtocol.js';
import { buildHead } from '@/esbtcp/esbTcpCodec.js';

const workerEntry = process.env.ESB_TCP_WORKER_ENTRY
    ? path.resolve(process.env.ESB_TCP_WORKER_ENTRY)
    : path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'esbTcpWorker.cjs');

const enabled = existsSync(workerEntry);

let workspaceRoot: string;
let server: Server;

const createDefinition = (steps: Record<string, any>[]): WorkflowDefinition => ({
    summary: {
        name: 'tcp-smoke',
        path: '.workflow/tcp-smoke.workflow.yaml',
        title: 'TCP Smoke',
        inputs: [],
        stepCount: steps.length,
    },
    document: { do: steps },
    steps,
    yaml: '',
    validation: { ok: true, issues: [], validator: 'builtin' },
});

function createContext(root: string): WorkflowStepExecutionContext {
    return {
        runId: 'wf-esb-tcp-run',
        traceId: 'trace-esb-tcp',
        userId: 'workflow-esb-tcp-user',
        root,
        sessionId: 'workflow-esb-tcp-session',
        sessionDir: path.join(root, '.agent-session'),
        workflowName: 'tcp-smoke',
        stepPath: '/do/0/probe',
        stepName: 'probe',
        abortSignal: new AbortController().signal,
        inputs: {},
        context: {},
        log: async () => undefined,
    };
}

beforeAll(async () => {
    if (!enabled) return;
    process.env.ESB_TCP_WORKER_ENTRY = workerEntry;

    server = createServer((socket) => {
        socket.on('error', () => undefined);
        let buffer = Buffer.alloc(0);
        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            for (;;) {
                if (buffer.length < 5) return;
                const total = Number(buffer.subarray(0, 5).toString('ascii'));
                if (!Number.isFinite(total) || total < 5 || buffer.length < total) return;
                const body = buffer.subarray(5, total);
                buffer = buffer.subarray(total);
                const response = Buffer.concat([Buffer.from('OK:'), body]);
                socket.write(Buffer.concat([buildHead(response.length + 5, 5, true), response]));
            }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'esb-tcp-workflow-'));
    await fs.mkdir(path.join(workspaceRoot, '.esb-tcp'), { recursive: true });
    await fs.writeFile(
        path.join(workspaceRoot, '.esb-tcp', 'tcp-targets.json'),
        JSON.stringify({
            version: 1,
            targets: [{
                id: 'esb-test',
                host: '127.0.0.1',
                port,
                mode: 'SHORT',
                protocol: { msglength: 5, strhead: true, ishead: true, encoding: 'UTF-8' },
            }],
        }),
        'utf8',
    );
});

afterAll(async () => {
    if (!enabled) return;
    await EsbTcpProcessClient.getInstance().shutdownAll();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (workspaceRoot) await fs.rm(workspaceRoot, { recursive: true, force: true });
});

describe.skipIf(!enabled)('esb-tcp workflow 编排', () => {
    let executor: DefaultWorkflowStepExecutor;

    beforeEach(() => {
        executor = new DefaultWorkflowStepExecutor({ agentService: AgentService.getInstance() });
    });

    it('validate_workflow 能识别 esb_tcp_* 工具', async () => {
        const knownTools = AgentService.getInstance().toolManager.getAllTools().map((tool) => tool.name);
        expect(knownTools).toContain('esb_tcp_send');
        expect(knownTools).toContain('esb_tcp_batch');

        const result = await lintWorkflowDocument({
            document: { dsl: '1.0.0', name: 'tcp-smoke' },
            do: [
                {
                    probe: {
                        call: 'tool',
                        with: { tool: 'esb_tcp_send', args: { target: 'esb-test', request: 'PING' } },
                    },
                },
                {
                    regress: {
                        call: 'tool',
                        with: { tool: 'esb_tcp_batch', args: { target: 'esb-test', cases: [] } },
                    },
                },
                { report: { set: { tcpProbe: '${ .steps.probe.output }' } } },
            ],
        }, { knownTools });

        const codes = result.diagnostics.map((item) => item.code);
        expect(codes).not.toContain('tool_unknown');
        expect(codes).not.toContain('tool_forbidden');
        expect(result.ok).toBe(true);
    });

    it('call: tool 步骤可执行真实 TCP 往返', async () => {
        const result = await executor.execute(
            'tool',
            { with: { tool: 'esb_tcp_send', args: { target: 'esb-test', request: 'PING' } } },
            createContext(workspaceRoot),
        );

        const output = String(result.output);
        expect(output).toContain('SUCCESS');
        expect(output).toContain('OK:PING');
        expect(output).toContain('timezone=Asia/Shanghai');
    });

    it('断言失败让 tool 步骤失败，并带出响应正文', async () => {
        await expect(executor.execute(
            'tool',
            {
                with: {
                    tool: 'esb_tcp_send',
                    args: { target: 'esb-test', request: 'PING', assertContains: ['NOT-THERE'] },
                },
            },
            createContext(workspaceRoot),
        )).rejects.toMatchObject({
            code: ESB_TCP_ERROR_CODES.assertFailed,
            message: expect.stringContaining('OK:PING'),
        });
    });

    it('softAssert 让断言失败降级为文本输出', async () => {
        const result = await executor.execute(
            'tool',
            {
                with: {
                    tool: 'esb_tcp_send',
                    args: { target: 'esb-test', request: 'PING', assertContains: ['NOT-THERE'], softAssert: true },
                },
            },
            createContext(workspaceRoot),
        );

        expect(String(result.output)).toContain('ASSERT_FAIL');
        expect(String(result.output)).toContain('OK:PING');
    });

    it('outputFormat=json 返回结构化结果', async () => {
        const result = await executor.execute(
            'tool',
            {
                with: {
                    tool: 'esb_tcp_send',
                    args: { target: 'esb-test', request: 'PING', outputFormat: 'json' },
                },
            },
            createContext(workspaceRoot),
        );

        const output = result.output as Record<string, any>;
        expect(output).toMatchObject({
            ok: true,
            status: 'SUCCESS',
            sessionId: 'esb-test',
            mode: 'SHORT',
            responseText: 'OK:PING',
            responseBytes: 7,
            timezone: 'Asia/Shanghai',
        });
        expect(output.protocol).toMatchObject({ msglength: 5, strhead: true, ishead: true });
        expect(String(output.traceId)).toMatch(/^[0-9a-f]{12}$/);
    });

    it('批量失败默认抛 E-TEST-001，allowFailure 只回报统计', async () => {
        await expect(executor.execute(
            'tool',
            {
                with: {
                    tool: 'esb_tcp_batch',
                    args: {
                        target: 'esb-test',
                        cases: [
                            { caseId: 'ok', request: 'A', assertContains: ['OK:A'] },
                            { caseId: 'bad', request: 'B', assertContains: ['NOPE'] },
                        ],
                    },
                },
            },
            createContext(workspaceRoot),
        )).rejects.toMatchObject({
            code: ESB_TCP_ERROR_CODES.testFailed,
            message: expect.stringContaining('bad'),
        });

        const tolerant = await executor.execute(
            'tool',
            {
                with: {
                    tool: 'esb_tcp_batch',
                    args: {
                        target: 'esb-test',
                        allowFailure: true,
                        outputFormat: 'json',
                        cases: [{ caseId: 'bad', request: 'B', assertContains: ['NOPE'] }],
                    },
                },
            },
            createContext(workspaceRoot),
        );
        expect(tolerant.output).toMatchObject({ ok: false, total: 1, success: 0, failed: 1, skipped: 0 });
    });

    it('workflow 运行时可把结构化输出写入 context 供后续步骤使用', async () => {
        const steps = [
            {
                probe: {
                    call: 'tool',
                    with: {
                        tool: 'esb_tcp_send',
                        args: { target: 'esb-test', request: 'PING', outputFormat: 'json' },
                    },
                },
            },
            {
                remember: {
                    set: {
                        tcpOk: '${ .steps.probe.output.ok }',
                        tcpText: '${ .steps.probe.output.responseText }',
                        tcpBytes: '${ .steps.probe.output.responseBytes }',
                    },
                },
            },
        ];

        const store = new WorkflowRunStore(workspaceRoot);
        const events: WorkflowEvent[] = [];
        const snapshot: WorkflowRunInfo = {
            schemaVersion: 1,
            runId: store.newRunId(),
            workflow: { name: 'tcp-smoke', path: '.workflow/tcp-smoke.workflow.yaml' },
            workflowName: 'tcp-smoke',
            workflowPath: '.workflow/tcp-smoke.workflow.yaml',
            userId: 'workflow-esb-tcp-user',
            root: workspaceRoot,
            status: 'running',
            inputs: {},
            createdAt: Date.now(),
            steps: [],
            lastSeq: 0,
        };
        await store.create(snapshot);
        const session = new WorkflowRunSession(store, snapshot, (event) => events.push(event), 4096);

        const runner = new WorkflowRunner({
            session,
            definition: createDefinition(steps),
            inputs: {},
            executor,
            abortSignal: new AbortController().signal,
            traceId: 'trace-esb-tcp-run',
            userId: 'workflow-esb-tcp-user',
            root: workspaceRoot,
            sessionId: 'workflow-esb-tcp-session',
            sessionDir: path.join(workspaceRoot, '.agent-session'),
        });
        await runner.run();

        expect(runner.getContextValues()).toMatchObject({
            tcpOk: true,
            tcpText: 'OK:PING',
            tcpBytes: 7,
        });
    });

    it('continueOnError 能容忍预期失败并继续后续步骤', async () => {
        const steps = [
            {
                mustFail: {
                    call: 'tool',
                    continueOnError: true,
                    with: {
                        tool: 'esb_tcp_send',
                        args: { target: 'esb-test', request: 'PING', assertContains: ['NOT-THERE'] },
                    },
                },
            },
            { after: { set: { continued: true } } },
        ];

        const store = new WorkflowRunStore(workspaceRoot);
        const events: WorkflowEvent[] = [];
        const snapshot: WorkflowRunInfo = {
            schemaVersion: 1,
            runId: store.newRunId(),
            workflow: { name: 'tcp-smoke', path: '.workflow/tcp-smoke.workflow.yaml' },
            workflowName: 'tcp-smoke',
            workflowPath: '.workflow/tcp-smoke.workflow.yaml',
            userId: 'workflow-esb-tcp-user',
            root: workspaceRoot,
            status: 'running',
            inputs: {},
            createdAt: Date.now(),
            steps: [],
            lastSeq: 0,
        };
        await store.create(snapshot);
        const session = new WorkflowRunSession(store, snapshot, (event) => events.push(event), 4096);

        const runner = new WorkflowRunner({
            session,
            definition: createDefinition(steps),
            inputs: {},
            executor,
            abortSignal: new AbortController().signal,
            traceId: 'trace-esb-tcp-tolerant',
            userId: 'workflow-esb-tcp-user',
            root: workspaceRoot,
            sessionId: 'workflow-esb-tcp-session',
            sessionDir: path.join(workspaceRoot, '.agent-session'),
        });
        await runner.run();

        expect(runner.getContextValues()).toMatchObject({ continued: true });
        expect(events.some((event) => event.type === 'step.tolerated')).toBe(true);
    });
});
