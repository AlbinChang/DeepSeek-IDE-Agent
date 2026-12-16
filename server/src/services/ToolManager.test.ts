import { describe, expect, it } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { ToolManager } from '@/services/ToolManager.js';
import { AgentService } from '@/services/AgentService.js';
import { DuckDbProcessClient } from '@/duckdb/DuckDbProcessClient.js';
const createManager = () => { const manager = new ToolManager();
    manager.registerTool({ name: 'write_file', description: 'test file writer', parameters: { type: 'object',
            properties: { path: { type: 'string' }, content: { type: 'string' }, encoding: { type: 'string' }
            }, required: ['path', 'content']
        }, execute: async () => ({ status: 'success' })
    });
    manager.registerTool({ name: 'replace_in_file', description: 'test file replacer', parameters: { type: 'object',
            properties: { path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' }
            }, required: ['path', 'oldText', 'newText']
        }, execute: async () => ({ status: 'success' })
    });
    manager.registerTool({ name: 'insert_in_file', description: 'test file inserter', parameters: { type: 'object',
            properties: { path: { type: 'string' }, startLine: { type: 'integer', minimum: 1 },
                newText: { type: 'string' }
            }, required: ['path', 'startLine', 'newText']
        }, execute: async () => ({ status: 'success' })
    });
    manager.registerTool({ name: 'browser_mcp_call', description: 'test browser mcp caller', parameters: {
            type: 'object', properties: {
                toolName: { type: 'string' }, args: { type: 'object' }
            }, required: ['toolName', 'args']
        }, execute: async () => ({ status: 'success' })
    });
    return manager;
};
describe('ToolManager argument validation', () => { it('rejects write_file when content is missing', async () => {
        await expect(createManager().executeTool('user', 'write_file', { path: 'report.md'
        }, 'trace')).rejects.toThrow('content 缺少必填字段');
    });
    it('rejects replace_in_file when oldText is missing', async () => {
        await expect(createManager().executeTool('user', 'replace_in_file', { path: 'report.md', newText: 'hello'
        }, 'trace')).rejects.toThrow('oldText 缺少必填字段');
    });
    it('rejects insert_in_file when startLine is missing', async () => {
        await expect(createManager().executeTool('user', 'insert_in_file', { path: 'report.md', newText: 'hello'
        }, 'trace')).rejects.toThrow('startLine 缺少必填字段');
    });
    it('rejects browser_mcp_call when toolName is missing', async () => {
        await expect(createManager().executeTool('user', 'browser_mcp_call', {}, 'trace')).rejects.toThrow('toolName 缺少必填字段');
    });
    it('rejects tools outside the allowed tool name set', async () => { const manager = createManager();
        await expect(manager.executeTool('user', 'write_file', { path: 'report.md', content: 'hello' }, 'trace', { allowedToolNames: new Set(['replace_in_file']) })).rejects.toThrow('Tool "write_file" is not allowed in this run');
    });
    it('allows tools inside the allowed tool name set', async () => { const manager = createManager();
        await expect(manager.executeTool('user', 'write_file', { path: 'report.md', content: 'hello' }, 'trace', { allowedToolNames: new Set(['write_file']) })).resolves.toEqual({ status: 'success' });
    });
    it('rejects browser_mcp_call when args is missing', async () => {
        await expect(createManager().executeTool('user', 'browser_mcp_call', { toolName: 'browser_snapshot'
        }, 'trace')).rejects.toThrow('args 缺少必填字段');
    });
});
describe('ToolManager enum coercion', () => { const createEnumManager = () => { const manager = new ToolManager();
        let seen: any = null;
        manager.registerTool({ name: 'set_status', description: 'test enum coercion', normalizeArgs: (args: any) => ({
                ...args, items: Array.isArray(args?.items)
                    ? args.items.map((item: any) => {
                        const map: Record<string, string> = { pending: 'not-started', done: 'completed', error: 'failed' };
                        const key = typeof item?.status === 'string' ? item.status.trim().toLowerCase() : '';
                        return map[key] ? { ...item, status: map[key] } : item;
                    })
                    : args?.items, }), parameters: { type: 'object', properties: { items: { type: 'array', items: {
                            type: 'object', properties: {
                                status: { type: 'string', enum: ['not-started', 'in-progress', 'completed', 'failed'],
                                }, }, required: ['status'], }, }, }, required: ['items'], },
            execute: async (params: any) => { seen = params;
                return { status: 'success' };
            }, });
        return { manager, seen: () => seen };
    };
    it('runs normalizeArgs before validation and canonicalizes case/underscore variants', async () => {
        const { manager, seen } = createEnumManager();
        await manager.executeTool('user', 'set_status', {
            items: [{ status: 'pending' }, { status: 'NOT STARTED' }, { status: 'done' }, { status: 'in_progress' }],
        }, 'trace');
        expect(seen().items.map((item: any) => item.status))
            .toEqual(['not-started', 'not-started', 'completed', 'in-progress']);
    });
    it('still rejects genuinely unknown enum values with the received value', async () => {
        const { manager } = createEnumManager();
        await expect(manager.executeTool('user', 'set_status', { items: [{ status: 'paused' }],
        }, 'trace')).rejects.toThrow(/"paused" 必须是以下枚举值之一/);
    });
    it('caps repeated validation issues instead of echoing every array item', async () => {
        const manager = new ToolManager();
        manager.registerTool({ name: 'bulk_items', description: 'test issue cap', parameters: { type: 'object',
                properties: { todos: { type: 'array', items: { type: 'object',
                            properties: { title: { type: 'string' } }, required: ['title'], }, }, },
                required: ['todos'], }, execute: async () => ({ status: 'success' }), });
        const todos = Array.from({ length: 10 }, () => ({}));
        let message = '';
        try { await manager.executeTool('user', 'bulk_items', { todos }, 'trace');
        } catch (error) { message = (error as Error).message;
        }
        expect(message).toContain('另有');
        expect(message).toContain('共 10 处');
        expect(message.length).toBeLessThan(900);
    });
});
describe('ToolManager legacy tool-name aliases', () => {
    it('resolves 宾+动 legacy names to the canonical 动+宾 tools', async () => { const manager = createManager();
        expect(manager.getTool('file_write')?.name).toBe('write_file');
        await expect(manager.executeTool('user', 'file_insert', { path: 'report.md', startLine: 1, newText: 'hello' }, 'trace')).resolves.toEqual({ status: 'success' });
    });
    it('accepts a legacy name in the allowed tool set', async () => { const manager = createManager();
        await expect(manager.executeTool('user', 'write_file', { path: 'report.md', content: 'hello' }, 'trace', { allowedToolNames: new Set(['file_write']) })).resolves.toEqual({ status: 'success' });
    });
});
describe('ToolManager parallel control arg', () => {
    it('strips the parallel flag before validation/execution even for strict schemas', async () => { const manager = new ToolManager();
        let seen: any = null;
        manager.registerTool({ name: 'strict_tool', description: 'strict test tool',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'],
                additionalProperties: false }, execute: async (params: any) => { seen = params;
                return { status: 'success' };
            }, });
        await expect(manager.executeTool('user', 'strict_tool', { path: 'a.txt', parallel: true }, 'trace'))
            .resolves.toEqual({ status: 'success' });
        expect(seen).toEqual({ path: 'a.txt' });
        expect(manager.getTool('strict_tool')?.parameters.properties.parallel).toBeUndefined();
    });
    it('exposes the parallel parameter through getAITools and strips it in the wrapper', async () => { const manager = new ToolManager();
        let seen: any = null;
        manager.registerTool({ name: 'strict_tool', description: 'strict test tool', parameters: { type: 'object',
                properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
            execute: async (params: any) => { seen = params;
                return { status: 'success' };
            }, });
        const tools = manager.getAITools(() => ({ workspaceRoot: '/workspace', sessionId: 's1' }));
        expect(tools.strict_tool.parameters.properties.parallel).toMatchObject({ type: 'boolean', default: false });
        await expect(tools.strict_tool.execute({ path: 'a.txt', parallel: true }, { toolCallId: 'call-1' }))
            .resolves.toEqual({ status: 'success' });
        expect(seen).toEqual({ path: 'a.txt' });
    });
    it('decorates every shared tool metadata schema with the optional parallel flag', () => { const manager = createManager();
        const metadata = (AgentService.prototype as any).getSharedToolsMetadata.call({ toolManager: manager });
        expect(metadata.length).toBeGreaterThan(0);
        for (const tool of metadata) { expect(tool.function.parameters.properties.parallel, tool.function.name)
                .toMatchObject({ type: 'boolean', default: false });
            expect(tool.parameters).toBeUndefined();
        }
        expect(manager.getTool('write_file')?.parameters.properties.parallel).toBeUndefined();
    });
});
describe('ToolManager DuckDB keep-alive', () => {
    it('pins the DuckDB worker while a tool call is running', async () => {
        const workspaceRoot = path.join(os.tmpdir(), 'kg-keepalive-tool-test');
        const sessionDir = path.join(os.tmpdir(), 'kg-keepalive-session');
        const scope = { sessionId: 'keepalive-session', sessionDir };
        const manager = new ToolManager();
        let seenDuringCall = -1;
        manager.registerTool({ name: 'kg_query', description: 'test long task',
            parameters: { type: 'object', properties: {} }, execute: async () => {
                seenDuringCall = DuckDbProcessClient.getInstance()
                    .describeIdlePolicy(scope, workspaceRoot).keepAlive;
                return { status: 'success' };
            }, });
        await manager.executeTool('user', 'kg_query', {}, 'trace', { workspaceRoot, sessionId: scope.sessionId,
            sessionDir, });
        expect(seenDuringCall).toBe(1);
        expect(DuckDbProcessClient.getInstance().describeIdlePolicy(scope, workspaceRoot).keepAlive).toBe(0);
    });
});
