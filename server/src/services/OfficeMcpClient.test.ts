import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    OfficeMcpClient,
    OfficeMcpTransportError,
    extractOfficeMcpContent,
} from '@/services/OfficeMcpClient.js';

const fakeServerScript = `const readline = require('node:readline');
const requireInit = process.argv.includes('--require-init');
let initialized = false;
let initializeCalls = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
process.stdout.write('fake mcp server starting\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    initializeCalls += 1;
    initialized = true;
    send({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
    });
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method !== 'tools/call') return;
  if (requireInit && !initialized) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Server not initialized' } });
    return;
  }
  const command = msg.params?.arguments?.command || [];
  if (command[0] === 'crash') process.exit(7);
  if (command[0] === 'hang') return;
  const reply = () => {
    if (command[0] === 'fail') {
      send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } });
      return;
    }
    if (command[0] === 'multiline') {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [
        { type: 'text', text: 'part-a' },
        { type: 'image', data: 'ignored', mimeType: 'image/png' },
        { type: 'text', text: 'part-b' },
      ], isError: false } });
      return;
    }
    const text = JSON.stringify({ pid: process.pid, command, initialized, initializeCalls });
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], isError: false } });
  };
  if (command[0] === 'slow') {
    setTimeout(reply, Number(command[1] || 50));
    return;
  }
  reply();
});
`;

describe('OfficeMcpClient', () => {
    let root: string;
    let serverPath: string;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'office-mcp-client-'));
        serverPath = path.join(root, 'fake-mcp-server.cjs');
        await writeFile(serverPath, fakeServerScript, 'utf8');
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    function createClient(extraArgs: string[] = []): OfficeMcpClient {
        return new OfficeMcpClient({
            binaryPath: process.execPath,
            args: [serverPath, ...extraArgs],
            cwd: root,
            env: {},
        });
    }

    function parseResultText(result: { text: string }): any {
        return JSON.parse(result.text);
    }

    it('packs tool content text and error flags', () => {
        const extracted = extractOfficeMcpContent({
            content: [
                { type: 'text', text: 'a' },
                { type: 'image', data: 'x', mimeType: 'image/png' },
                { type: 'text', text: 'b' },
            ],
            isError: true,
        });
        expect(extracted.text).toBe('ab');
        expect(extracted.isError).toBe(true);
        expect(extracted.content).toHaveLength(3);
        expect(extractOfficeMcpContent(null)).toEqual({ text: '', isError: false, content: [] });
    });

    it('reuses one child process and avoids the initialize roundtrip when the server accepts direct calls', async () => {
        const client = createClient();
        try {
            const first = await client.callCommand(['ping'], { timeoutMs: 5000 });
            const firstPayload = parseResultText(first);
            const second = await client.callCommand(['ping'], { timeoutMs: 5000 });
            const secondPayload = parseResultText(second);
            expect(first.isError).toBe(false);
            expect(firstPayload.pid).toBe(secondPayload.pid);
            expect(firstPayload.initialized).toBe(false);
            expect(secondPayload.initializeCalls).toBe(0);
            expect(secondPayload.command).toEqual(['ping']);
        } finally {
            await client.dispose();
        }
    });

    it('falls back to initialize when a strict MCP server rejects direct tool calls', async () => {
        const client = createClient(['--require-init']);
        try {
            const result = await client.callCommand(['strict'], { timeoutMs: 5000 });
            const payload = parseResultText(result);
            expect(payload.initialized).toBe(true);
            expect(payload.initializeCalls).toBe(1);
            const second = parseResultText(await client.callCommand(['strict'], { timeoutMs: 5000 }));
            expect(second.initializeCalls).toBe(1);
        } finally {
            await client.dispose();
        }
    });

    it('joins multiple text blocks and exposes tool-level errors without killing the server', async () => {
        const client = createClient();
        try {
            const multi = await client.callCommand(['multiline'], { timeoutMs: 5000 });
            expect(multi.text).toBe('part-apart-b');
            const failed = await client.callCommand(['fail'], { timeoutMs: 5000 });
            expect(failed.isError).toBe(true);
            expect(failed.text).toBe('boom');
            const after = parseResultText(await client.callCommand(['ping'], { timeoutMs: 5000 }));
            expect(typeof after.pid).toBe('number');
        } finally {
            await client.dispose();
        }
    });

    it('kills and restarts the server after a command timeout', async () => {
        const client = createClient();
        try {
            const before = parseResultText(await client.callCommand(['ping'], { timeoutMs: 5000 }));
            await expect(client.callCommand(['hang'], { timeoutMs: 80 }))
                .rejects.toMatchObject({ code: 'timeout' } satisfies Partial<OfficeMcpTransportError>);
            const after = parseResultText(await client.callCommand(['ping'], { timeoutMs: 5000 }));
            expect(after.pid).not.toBe(before.pid);
        } finally {
            await client.dispose();
        }
    });

    it('kills and restarts the server when a command is aborted', async () => {
        const client = createClient();
        try {
            const before = parseResultText(await client.callCommand(['ping'], { timeoutMs: 5000 }));
            const controller = new AbortController();
            const pending = client.callCommand(['slow', '2000'], { timeoutMs: 5000, signal: controller.signal });
            setTimeout(() => controller.abort(), 30);
            await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
            const after = parseResultText(await client.callCommand(['ping'], { timeoutMs: 5000 }));
            expect(after.pid).not.toBe(before.pid);
        } finally {
            await client.dispose();
        }
    });

    it('reports child crashes and recovers on the next call', async () => {
        const client = createClient();
        try {
            await client.callCommand(['ping'], { timeoutMs: 5000 });
            await expect(client.callCommand(['crash'], { timeoutMs: 5000 }))
                .rejects.toMatchObject({ code: 'closed', phase: 'request' });
            const recovered = parseResultText(await client.callCommand(['ping'], { timeoutMs: 5000 }));
            expect(recovered.initializeCalls).toBe(0);
        } finally {
            await client.dispose();
        }
    });

    it('rejects new calls after dispose and disposeSync is idempotent', async () => {
        const client = createClient();
        await client.callCommand(['ping'], { timeoutMs: 5000 });
        await client.dispose();
        await client.dispose();
        await expect(client.callCommand(['ping'], { timeoutMs: 5000 }))
            .rejects.toMatchObject({ code: 'closed' });
        client.disposeSync();
    });
});
