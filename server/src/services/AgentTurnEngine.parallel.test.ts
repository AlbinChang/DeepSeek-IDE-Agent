import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTurnEngine } from '@/services/AgentTurnEngine.js';
import { TodoService } from '@/services/TodoService.js';
import { TelemetryService } from '@/services/TelemetryService.js';
import type { AgentService } from '@/services/AgentService.js';

let root = '';
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-turn-parallel-'));
    vi.spyOn(TodoService, 'getTodos').mockResolvedValue([]);
    vi.spyOn(TelemetryService, 'recordRequest').mockImplementation(() => undefined);
});
afterEach(async () => { vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: any) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function toolCallStream(calls: Array<{ id: string;
    name: string;
    args: Record<string, unknown>;
}>) {
    return async function* () { yield { choices: [{ delta: { tool_calls: calls.map((call, index) => ({ index,
                        id: call.id, type: 'function',
                        function: { name: call.name, arguments: JSON.stringify(call.args) }, })) } }] };
    };
}
function finalStream(content: string) {
    return async function* () { yield { choices: [{ delta: { content } }] };
    };
}
async function run(create: any, executeTool: any) {
    const emit = vi.fn();
    const updateSessionHistory = vi.fn();
    const result = await AgentTurnEngine.runTurns({ client: { chat: { completions: { create } } },
        finalModelId: 'test-model', activeHistory: [{ role: 'system', content: 'system' },
            { role: 'user', content: 'do work' },], toolsMetadata: [], thinkingOptions: {},
        agentService: { toolManager: { executeTool }, updateSessionHistory } as unknown as AgentService, root,
        userId: 'parallel-user', currentTraceId: 'parallel-trace', optimizedMessages: [],
        lastUserMsgRecord: { role: 'user', content: 'do work' }, prepareMessages: async (messages) => messages,
        emit, startTimeStamp: Date.now(), skipJournal: true, skipTelemetry: true, });
    return { result, emit, updateSessionHistory };
}
function toolMessages(result: any) {
    return result.activeHistory.filter((message: any) => message.role === 'tool');
}

describe('AgentTurnEngine parallel tool scheduling', () => {
    it('keeps default (no parallel flag) tool calls strictly serial', async () => {
        const events: string[] = [];
        let active = 0;
        let maxActive = 0;
        const executeTool = vi.fn(async (_userId: string, _toolName: string, args: any) => { active++;
            maxActive = Math.max(maxActive, active);
            events.push(`start:${args.path}`);
            await new Promise((resolve) => setTimeout(resolve, 10));
            active--;
            events.push(`end:${args.path}`);
            return `result:${args.path}`;
        });
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream([
                { id: 'call-a', name: 'read_file', args: { path: 'a.txt' } },
                { id: 'call-b', name: 'read_file', args: { path: 'b.txt' } },
            ])())
            .mockImplementationOnce(async () => finalStream('done')());
        const { result } = await run(create, executeTool);
        expect(maxActive).toBe(1);
        expect(events).toEqual(['start:a.txt', 'end:a.txt', 'start:b.txt', 'end:b.txt']);
        expect(toolMessages(result).map((message: any) => [message.tool_call_id, message.content]))
            .toEqual([['call-a', 'result:a.txt'], ['call-b', 'result:b.txt']]);
    });
    it('runs parallel:true calls concurrently and keeps history in original call order', async () => {
        let started = 0;
        let active = 0;
        let maxActive = 0;
        const allStarted = deferred<void>();
        const gateA = deferred<string>();
        const gateB = deferred<string>();
        const executeTool = vi.fn(async (_userId: string, _toolName: string, args: any) => { active++;
            maxActive = Math.max(maxActive, active);
            started++;
            if (started === 2)
                allStarted.resolve();
            await Promise.race([
                allStarted.promise,
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error('parallel calls did not start together')), 1000)),
            ]);
            const value = args.path === 'a.txt' ? await gateA.promise : await gateB.promise;
            active--;
            return value;
        });
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream([
                { id: 'call-a', name: 'read_file', args: { path: 'a.txt', parallel: true } },
                { id: 'call-b', name: 'read_file', args: { path: 'b.txt', parallel: true } },
            ])())
            .mockImplementationOnce(async () => finalStream('done')());
        const running = run(create, executeTool);
        await Promise.race([
            allStarted.promise,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('parallel calls did not start together')), 1000)),
        ]);
        expect(maxActive).toBe(2);
        // 让第二个调用先完成，验证落库/history 仍按 tool_calls 原始顺序。
        gateB.resolve('B-result');
        await flush();
        gateA.resolve('A-result');
        const { result, emit } = await running;
        expect(maxActive).toBe(2);
        for (const call of executeTool.mock.calls) { expect(call[2]).not.toHaveProperty('parallel');
        }
        expect(toolMessages(result).map((message: any) => [message.tool_call_id, message.content]))
            .toEqual([['call-a', 'A-result'], ['call-b', 'B-result']]);
        const resultEvents = emit.mock.calls.map((call) => call[0])
            .filter((event) => event.type === 'annotation' && event.method === 'tool/result');
        expect(resultEvents.map((event) => event.params.toolCallId)).toEqual(['call-a', 'call-b']);
    });
    it('treats serial calls as barriers between parallel groups', async () => {
        const events: string[] = [];
        const parallelStarted = deferred<void>();
        const parallelGate = deferred<void>();
        let parallelCount = 0;
        const executeTool = vi.fn(async (_userId: string, _toolName: string, args: any) => { const key = args.path || args.expression;
            if (key === 'a.txt' || key === 'b.txt') { events.push(`start:${key}`);
                parallelCount++;
                if (parallelCount === 2)
                    parallelStarted.resolve();
                await parallelGate.promise;
                events.push(`end:${key}`);
                return key;
            }
            if (key === '1+1') { events.push('start:calc');
                expect(events).toEqual(expect.arrayContaining(['end:a.txt', 'end:b.txt']));
                events.push('end:calc');
                return '2';
            }
            events.push('start:d.txt');
            expect(events).toContain('end:calc');
            events.push('end:d.txt');
            return 'd.txt';
        });
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream([
                { id: 'call-a', name: 'read_file', args: { path: 'a.txt', parallel: true } },
                { id: 'call-b', name: 'read_file', args: { path: 'b.txt', parallel: true } },
                { id: 'call-c', name: 'calculate', args: { expression: '1+1' } },
                { id: 'call-d', name: 'read_file', args: { path: 'd.txt', parallel: true } },
            ])())
            .mockImplementationOnce(async () => finalStream('done')());
        const running = run(create, executeTool);
        await Promise.race([
            parallelStarted.promise,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('first parallel group did not start')), 1000)),
        ]);
        parallelGate.resolve();
        const { result } = await running;
        expect(events.indexOf('start:calc')).toBeGreaterThan(events.indexOf('end:a.txt'));
        expect(events.indexOf('start:calc')).toBeGreaterThan(events.indexOf('end:b.txt'));
        expect(events.indexOf('start:d.txt')).toBeGreaterThan(events.indexOf('end:calc'));
        expect(toolMessages(result).map((message: any) => message.tool_call_id))
            .toEqual(['call-a', 'call-b', 'call-c', 'call-d']);
        expect(toolMessages(result).map((message: any) => message.content)).toEqual(['a.txt', 'b.txt', '2', 'd.txt']);
    });
    it('serializes parallel:true calls that target the same file path', async () => {
        let active = 0;
        let maxActive = 0;
        const executeTool = vi.fn(async (_userId: string, _toolName: string, args: any) => { active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 15));
            active--;
            return args.content;
        });
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream([
                { id: 'call-1', name: 'write_file', args: { path: 'report.md', content: 'first', parallel: true } },
                { id: 'call-2', name: 'write_file', args: { path: 'report.md', content: 'second', parallel: true } },
            ])())
            .mockImplementationOnce(async () => finalStream('done')());
        const { result } = await run(create, executeTool);
        expect(maxActive).toBe(1);
        expect(toolMessages(result).map((message: any) => message.content)).toEqual(['first', 'second']);
    });
    it('keeps view_image/powershell style stateful tools serial even when marked parallel', async () => {
        const events: string[] = [];
        let active = 0;
        let maxActive = 0;
        const executeTool = vi.fn(async (_userId: string, toolName: string) => { active++;
            maxActive = Math.max(maxActive, active);
            events.push(`start:${toolName}`);
            await new Promise((resolve) => setTimeout(resolve, 10));
            events.push(`end:${toolName}`);
            active--;
            return toolName;
        });
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream([
                { id: 'call-shell', name: 'run_powershell_command', args: { command: 'echo hi', timeout: 1000, parallel: true } },
                { id: 'call-read', name: 'read_file', args: { path: 'a.txt', parallel: true } },
            ])())
            .mockImplementationOnce(async () => finalStream('done')());
        await run(create, executeTool);
        expect(maxActive).toBe(1);
        expect(events).toEqual(['start:run_powershell_command', 'end:run_powershell_command', 'start:read_file', 'end:read_file']);
    });
    it('isolates one failed parallel tool without aborting its sibling or the stream', async () => {
        const executeTool = vi.fn(async (_userId: string, _toolName: string, args: any) => { if (args.path === 'bad.txt')
                throw new Error('boom');
            return 'good';
        });
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream([
                { id: 'call-bad', name: 'read_file', args: { path: 'bad.txt', parallel: true } },
                { id: 'call-good', name: 'read_file', args: { path: 'good.txt', parallel: true } },
            ])())
            .mockImplementationOnce(async () => finalStream('finished')());
        const { result, emit } = await run(create, executeTool);
        expect(create).toHaveBeenCalledTimes(2);
        expect(toolMessages(result).map((message: any) => [message.tool_call_id, message.content]))
            .toEqual([['call-bad', 'Error: boom'], ['call-good', 'good']]);
        const errorEvents = emit.mock.calls.map((call) => call[0])
            .filter((event) => event.type === 'annotation' && event.method === 'tool/error');
        expect(errorEvents.map((event) => event.params.toolCallId)).toEqual(['call-bad']);
        expect(result.finalAssistantContent).toBe('finished');
    });
    it('cuts wall-clock latency of independent parallel calls to roughly one tool duration', async () => {
        const executeTool = vi.fn(async () => { await new Promise((resolve) => setTimeout(resolve, 120));
            return 'ok';
        });
        const create = vi.fn()
            .mockImplementationOnce(async () => toolCallStream([1, 2, 3, 4].map((index) => ({
                id: `call-${index}`, name: 'read_file', args: { path: `file-${index}.txt`, parallel: true } })))())
            .mockImplementationOnce(async () => finalStream('done')());
        const startedAt = Date.now();
        await run(create, executeTool);
        const elapsed = Date.now() - startedAt;
        // 串行需要约 4 × 120ms = 480ms；并行应接近单次耗时（阈值留足 CI 抖动余量）。
        expect(elapsed).toBeLessThan(360);
    });
});
