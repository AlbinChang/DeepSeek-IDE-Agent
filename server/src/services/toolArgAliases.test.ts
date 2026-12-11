import { describe, expect, it } from 'vitest';
import * as os from 'node:os';

import { ToolManager } from '@/services/ToolManager.js';
import { listArgAliases, normalizeArgAliases } from '@/services/toolArgAliases.js';

const searchSchema = {
    type: 'object',
    properties: {
        query: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
        regex: { type: 'boolean' },
        maxResults: { type: 'number' },
    },
    required: ['query'],
};

describe('normalizeArgAliases', () => {
    it('把 pattern 归一成 query 并移除旧键', () => {
        const { args, notes } = normalizeArgAliases(
            { pattern: 'trade_date|最近交易日', path: '.workflow', regex: true, maxResults: 30 },
            searchSchema,
        );
        expect(args.query).toBe('trade_date|最近交易日');
        expect(args.pattern).toBeUndefined();
        expect(args.regex).toBe(true);
        expect(notes).toContain('pattern → query');
    });

    it('规范字段已有值时不覆盖，原键保留', () => {
        const { args, notes } = normalizeArgAliases({ query: 'a', pattern: 'b' }, searchSchema);
        expect(args.query).toBe('a');
        expect(args.pattern).toBe('b');
        expect(notes).toEqual([]);
    });

    it('别名本身是该工具的合法字段时不抢', () => {
        const schema = {
            type: 'object',
            properties: { query: { type: 'string' }, pattern: { type: 'string' } },
            required: ['query'],
        };
        const { args, notes } = normalizeArgAliases({ pattern: 'x' }, schema);
        expect(args.query).toBeUndefined();
        expect(args.pattern).toBe('x');
        expect(notes).toEqual([]);
    });

    it('反向也成立：必填是 pattern、模型写成 query 时补齐', () => {
        const schema = {
            type: 'object',
            properties: { pattern: { type: 'string' }, path: { type: 'string' } },
            required: ['pattern'],
        };
        const { args } = normalizeArgAliases({ query: 'needle', path: '.' }, schema);
        expect(args.pattern).toBe('needle');
        expect(args.query).toBeUndefined();
    });

    it('非必填字段不做推断（path 不会吞掉 filePath）', () => {
        const { args, notes } = normalizeArgAliases({ query: 'a', filePath: 'src/a.ts' }, searchSchema);
        expect(args.filePath).toBe('src/a.ts');
        expect(args.path).toBeUndefined();
        expect(notes).toEqual([]);
    });

    it('值类型与 schema 不兼容时不归一（boolean 不能顶替 string）', () => {
        const { args, notes } = normalizeArgAliases({ search: true }, searchSchema);
        expect(args.query).toBeUndefined();
        expect(notes).toEqual([]);
    });

    it('大小写与下划线变体都能命中', () => {
        const schema = {
            type: 'object',
            properties: { oldText: { type: 'string' }, newText: { type: 'string' } },
            required: ['oldText', 'newText'],
        };
        const { args, notes } = normalizeArgAliases({ old_string: 'a', NEW_STRING: 'b' }, schema);
        expect(args.oldText).toBe('a');
        expect(args.newText).toBe('b');
        expect(notes).toHaveLength(2);
    });

    it('未命中原样返回同一引用（零成本）', () => {
        const input = { query: 'a' };
        const result = normalizeArgAliases(input, searchSchema);
        expect(result.args).toBe(input);
        expect(result.notes).toEqual([]);
    });

    it('listArgAliases 只返回同组其它写法', () => {
        expect(listArgAliases('query')).toContain('pattern');
        expect(listArgAliases('query')).not.toContain('query');
        expect(listArgAliases('不存在的字段')).toEqual([]);
    });
});

describe('ToolManager 参数别名接入', () => {
    const createManager = (sink: any[]) => {
        const manager = new ToolManager();
        manager.registerTool({
            name: 'search_in_files',
            description: 'test search',
            parameters: searchSchema,
            execute: async (params: any) => {
                sink.push(params);
                return 'ok';
            },
        });
        return manager;
    };

    it('截图里的调用（只传 pattern）现在能执行，且实现收到 query', async () => {
        const sink: any[] = [];
        const manager = createManager(sink);
        await expect(manager.executeTool('user', 'search_in_files', {
            pattern: 'trade_date|latest_trade|最近交易日',
            path: '.workflow/tools/stockvalue',
            regex: true,
            maxResults: 30,
        }, 'trace', { workspaceRoot: os.tmpdir() })).resolves.toBe('ok');
        expect(sink[0].query).toBe('trade_date|latest_trade|最近交易日');
        expect(sink[0].regex).toBe(true);
        expect(sink[0].maxResults).toBe(30);
    });

    it('真正缺参数时仍然失败，且提示里给出同义写法', async () => {
        const manager = createManager([]);
        await expect(manager.executeTool('user', 'search_in_files', { path: '.' }, 'trace', { workspaceRoot: os.tmpdir() }))
            .rejects.toThrow(/INVALID_TOOL_ARGS/);
        await expect(manager.executeTool('user', 'search_in_files', { path: '.' }, 'trace', { workspaceRoot: os.tmpdir() }))
            .rejects.toThrow(/query（也可写 pattern/);
    });
});