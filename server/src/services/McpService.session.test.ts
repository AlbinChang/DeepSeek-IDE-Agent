import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpService } from '@/services/McpService.js';

const MCP_PROBE_SOURCE = String.raw`
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
    input += chunk;
    let index;
    while ((index = input.indexOf('\n')) >= 0) {
        const line = input.slice(0, index).trim();
        input = input.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.id === undefined) continue;
        let result;
        if (message.method === 'initialize') {
            result = {
                protocolVersion: message.params?.protocolVersion || '2024-11-05',
                capabilities: {},
                serverInfo: { name: 'session-probe', version: '1.0.0' },
            };
        } else if (message.method === 'tools/list') {
            result = { tools: [{ name: 'probe', description: 'session probe', inputSchema: { type: 'object', properties: {} } }] };
        } else if (message.method === 'tools/call') {
            result = { content: [{ type: 'text', text: JSON.stringify({
                pid: process.pid,
                sessionId: process.env.AGENT_SESSION_ID,
                sessionDir: process.env.AGENT_SESSION_DIR,
            }) }] };
        } else {
            result = {};
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
    }
});
`;

describe('McpService real stdio session isolation', () => {
    const service = McpService.getInstance();
    let root = '';
    let scopeA: { sessionId: string; sessionDir: string };
    let scopeB: { sessionId: string; sessionDir: string };

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'mcp-session-isolation-'));
        scopeA = { sessionId: 'mcp-session-a', sessionDir: path.join(root, 'session-a') };
        scopeB = { sessionId: 'mcp-session-b', sessionDir: path.join(root, 'session-b') };
        await mkdir(path.join(root, '.mcp'), { recursive: true });
        await writeFile(path.join(root, '.mcp', 'probe.json'), JSON.stringify({
            mcpServers: {
                probe: {
                    command: process.execPath,
                    args: ['-e', MCP_PROBE_SOURCE],
                    description: 'real stdio session probe',
                },
            },
        }), 'utf8');
    });

    afterEach(async () => {
        await Promise.allSettled([
            service.disconnectAll('u', root, scopeA),
            service.disconnectAll('u', root, scopeB),
        ]);
        await rm(root, { recursive: true, force: true });
    });

    it('uses one real process per session/server, injects env, preserves context and disconnects exactly', async () => {
        await service.connectAll('u', root, scopeA);
        await service.connectAll('u', root, scopeB);

        const defsA = service.getBridgeToolDefinitions('u', root, scopeA);
        expect(defsA).toHaveLength(1);
        const readProbe = async (scope: typeof scopeA) => {
            const raw = await defsA[0].execute({}, { userId: 'u', workspaceRoot: root, ...scope });
            return JSON.parse(String(raw)) as { pid: number; sessionId: string; sessionDir: string };
        };
        const resultA = await readProbe(scopeA);
        const resultB = await readProbe(scopeB);
        expect(resultA.pid).toBeGreaterThan(0);
        expect(resultB.pid).toBeGreaterThan(0);
        expect(resultB.pid).not.toBe(resultA.pid);
        expect(resultA).toMatchObject(scopeA);
        expect(resultB).toMatchObject(scopeB);

        // A 的定义在 context 不带 scope 时仍执行 A，不丢失闭包身份。
        const boundA = JSON.parse(String(await defsA[0].execute({}, { userId: 'u', workspaceRoot: root })));
        expect(boundA.sessionId).toBe(scopeA.sessionId);
        expect(service.getCachedConfigs(root).map((config) => config.name)).toEqual(['probe']);

        await service.disconnectAll('u', root, scopeA);
        expect(service.getBridgeToolDefinitions('u', root, scopeA)).toHaveLength(0);
        const stillB = await readProbe(scopeB);
        expect(stillB.pid).toBe(resultB.pid);
        expect(stillB.sessionId).toBe(scopeB.sessionId);
    });

    it('rejects missing session instead of sharing a user/default process', async () => {
        await expect(service.connectAll('u', root, { sessionId: '', sessionDir: '' }))
            .rejects.toThrow('non-empty Agent sessionId and sessionDir');
        await expect(service.connectAll('u', root, { sessionId: 'partial-only' }))
            .rejects.toThrow('provided together');
    });

    it('reuses unchanged MCP servers instead of restarting them on every chat turn', async () => {
        await service.connectAll('u', root, scopeA);
        const readPid = async () => {
            const [definition] = service.getBridgeToolDefinitions('u', root, scopeA);
            const parsed = JSON.parse(String(await definition.execute({}, { userId: 'u', workspaceRoot: root, ...scopeA })));
            return parsed.pid as number;
        };
        const firstPid = await readPid();

        // 每轮对话都会再次调用 connectAll；配置未变时必须复用同一个子进程。
        await service.connectAll('u', root, scopeA);
        expect(await readPid()).toBe(firstPid);

        // 配置变化（这里给 env 增加一个变量）后必须重建，确保新配置生效。
        await writeFile(path.join(root, '.mcp', 'probe.json'), JSON.stringify({
            mcpServers: {
                probe: {
                    command: process.execPath,
                    args: ['-e', MCP_PROBE_SOURCE],
                    env: { PROBE_VARIANT: 'b' },
                    description: 'real stdio session probe',
                },
            },
        }), 'utf8');
        service.invalidateConfigCache(root);
        await service.connectAll('u', root, scopeA);
        expect(await readPid()).not.toBe(firstPid);
    });

    it('keeps healthy MCP servers connected when another server fails to start', async () => {
        await writeFile(path.join(root, '.mcp', 'probe.json'), JSON.stringify({
            mcpServers: {
                probe: { command: process.execPath, args: ['-e', MCP_PROBE_SOURCE] },
                broken: { command: 'definitely-not-a-real-command-xyz', args: [] },
            },
        }), 'utf8');
        service.invalidateConfigCache(root);

        const readProbePid = async () => {
            const definitions = service.getBridgeToolDefinitions('u', root, scopeA);
            const probe = definitions.find((definition) => definition.name.includes('probe'));
            expect(probe).toBeTruthy();
            const parsed = JSON.parse(String(await probe!.execute({}, { userId: 'u', workspaceRoot: root, ...scopeA })));
            return parsed.pid as number;
        };

        await service.connectAll('u', root, scopeA);
        const firstPid = await readProbePid();

        // broken 仍然起不来：probe 必须复用原进程，不能被整组重启。
        await service.connectAll('u', root, scopeA);
        expect(await readProbePid()).toBe(firstPid);
    }, 60_000);
});
