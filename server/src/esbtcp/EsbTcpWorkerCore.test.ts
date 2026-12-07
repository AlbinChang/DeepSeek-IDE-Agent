import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EsbTcpWorkerCore, type EsbTcpSendResult, type EsbTcpSessionInfo } from './EsbTcpWorkerCore.js';
import { ESB_TCP_ERROR_CODES, EsbTcpError, type EsbTcpSessionConfig } from './esbTcpProtocol.js';
import { buildHead } from './esbTcpCodec.js';

interface TestServer {
    port: number;
    connections: number;
    active: number;
    close(): Promise<void>;
}

const cores: EsbTcpWorkerCore[] = [];
const servers: TestServer[] = [];

/** 一个按「字符串头 5 + ishead=true」组包/解包的测试服务端。 */
async function startEchoServer(
    transform: (body: Buffer) => Buffer | null = (body) => Buffer.concat([Buffer.from('OK:'), body]),
    options: { silent?: boolean; dropOnConnect?: boolean } = {},
): Promise<TestServer> {
    const state = { connections: 0, active: 0 };
    const sockets = new Set<import('node:net').Socket>();
    const server: Server = createServer((socket) => {
        state.connections += 1;
        state.active += 1;
        sockets.add(socket);
        socket.on('close', () => {
            sockets.delete(socket);
            state.active -= 1;
        });
        if (options.dropOnConnect) {
            socket.destroy();
            return;
        }
        if (options.silent) return;

        let buffer = Buffer.alloc(0);
        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            for (;;) {
                if (buffer.length < 5) return;
                const total = Number(buffer.subarray(0, 5).toString('ascii'));
                if (!Number.isFinite(total) || total < 5 || buffer.length < total) return;
                const body = buffer.subarray(5, total);
                buffer = buffer.subarray(total);
                const response = transform(Buffer.from(body));
                if (response === null) {
                    socket.end();
                    return;
                }
                socket.write(Buffer.concat([buildHead(response.length + 5, 5, true), response]));
            }
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const handle: TestServer = {
        port,
        get connections() {
            return state.connections;
        },
        get active() {
            return state.active;
        },
        async close() {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
    servers.push(handle);
    return handle;
}

/** 按请求返回一组原始写入；同一数组项中的粘包/分片边界由测试显式控制。 */
async function startResponseServer(
    response: (requestIndex: number) => Buffer | Buffer[] | Promise<Buffer | Buffer[]>,
): Promise<TestServer> {
    const state = { connections: 0, active: 0 };
    const sockets = new Set<import('node:net').Socket>();
    const server = createServer((socket) => {
        state.connections += 1;
        state.active += 1;
        sockets.add(socket);
        socket.on('close', () => {
            sockets.delete(socket);
            state.active -= 1;
        });
        let requestIndex = 0;
        socket.on('data', async () => {
            requestIndex += 1;
            const writes = await response(requestIndex);
            for (const chunk of Array.isArray(writes) ? writes : [writes]) {
                socket.write(chunk);
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const handle: TestServer = {
        port: (server.address() as AddressInfo).port,
        get connections() {
            return state.connections;
        },
        get active() {
            return state.active;
        },
        async close() {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
    servers.push(handle);
    return handle;
}

function responseFrame(body: Buffer): Buffer {
    return Buffer.concat([buildHead(body.length + 5, 5, true), body]);
}

function fragment(buffer: Buffer, size: number): Buffer[] {
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < buffer.length; offset += size) {
        chunks.push(buffer.subarray(offset, Math.min(offset + size, buffer.length)));
    }
    return chunks;
}

function sessionConfig(port: number, overrides: Partial<EsbTcpSessionConfig> = {}): EsbTcpSessionConfig {
    return {
        sessionId: 'echo',
        host: '127.0.0.1',
        port,
        mode: 'SHORT',
        connectTimeoutMs: 1_000,
        readTimeoutMs: 1_000,
        protocol: {
            msglength: 5,
            strhead: true,
            ishead: true,
            encoding: 'UTF-8',
            maxBodyBytes: 1024 * 1024,
        },
        ...overrides,
    };
}

function createCore(maxSessions?: number): EsbTcpWorkerCore {
    const core = new EsbTcpWorkerCore({ log: () => undefined, maxSessions });
    cores.push(core);
    return core;
}

async function send(
    core: EsbTcpWorkerCore,
    config: EsbTcpSessionConfig,
    request: Record<string, unknown>,
): Promise<EsbTcpSendResult> {
    return await core.handle('session.send', {
        sessionId: config.sessionId,
        config,
        request,
    }) as EsbTcpSendResult;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<EsbTcpError> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(EsbTcpError);
        expect((error as EsbTcpError).code).toBe(code);
        return error as EsbTcpError;
    }
    throw new Error(`expected rejection with code ${code}`);
}

afterEach(async () => {
    await Promise.all(cores.splice(0).map(async (core) => { await core.close(); }));
    await Promise.all(servers.splice(0).map(async (server) => { await server.close(); }));
});

describe('EsbTcpWorkerCore 多会话管理', () => {
    it('短连接：一次请求一条连接，收包后立即关闭', async () => {
        const server = await startEchoServer();
        const core = createCore();
        const config = sessionConfig(server.port);

        const result = await send(core, config, { text: 'HELLO' });
        expect(result.responseText).toBe('OK:HELLO');
        expect(result.responseDeclaredLength).toBe(13);
        expect(result.responseBytes).toBe(8);
        expect(result.requestBytes).toBe(10);
        expect(result.mode).toBe('SHORT');
        expect(result.timezone).toBe('Asia/Shanghai');
        expect(server.connections).toBe(1);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(server.active).toBe(0);

        const info = (await core.handle('session.list', {})) as EsbTcpSessionInfo[];
        expect(info).toHaveLength(1);
        expect(info[0]).toMatchObject({ sessionId: 'echo', mode: 'SHORT', sentCount: 1, errorCount: 0 });
    });

    it('长连接：复用同一条 socket', async () => {
        const server = await startEchoServer();
        const core = createCore();
        const config = sessionConfig(server.port, { mode: 'LONG' });

        const first = await send(core, config, { text: 'A' });
        const second = await send(core, config, { text: 'B' });
        expect(first.responseText).toBe('OK:A');
        expect(second.responseText).toBe('OK:B');
        expect(server.connections).toBe(1);

        const info = (await core.handle('session.list', {})) as EsbTcpSessionInfo[];
        expect(info[0].connected).toBe(true);
        expect(info[0].state).toBe('connected');
    });

    it('长连接：协议参数变更后重绑 socket', async () => {
        const server = await startEchoServer();
        const core = createCore();
        const config = sessionConfig(server.port, { mode: 'LONG' });

        await send(core, config, { text: 'A' });
        expect(server.connections).toBe(1);
        await send(core, { ...config, protocol: { ...config.protocol, maxBodyBytes: 2048 } }, { text: 'B' });
        expect(server.connections).toBe(2);
    });

    it('同一 Worker 进程内并行管理多个会话', async () => {
        const echo = await startEchoServer((body) => Buffer.concat([Buffer.from('ECHO:'), body]));
        const pong = await startEchoServer(() => Buffer.from('PONG'));
        const core = createCore();

        const echoConfig = sessionConfig(echo.port, { sessionId: 'svc-echo' });
        const pongConfig = sessionConfig(pong.port, { sessionId: 'svc-pong' });

        const [echoResult, pongResult] = await Promise.all([
            send(core, echoConfig, { text: 'one' }),
            send(core, pongConfig, { text: 'two' }),
        ]);
        expect(echoResult.responseText).toBe('ECHO:one');
        expect(pongResult.responseText).toBe('PONG');
        expect(echo.connections).toBe(1);
        expect(pong.connections).toBe(1);

        const sessions = (await core.handle('session.list', {})) as EsbTcpSessionInfo[];
        expect(sessions.map((item) => item.sessionId).sort()).toEqual(['svc-echo', 'svc-pong']);
    });

    it('dryRun 只组包不建连', async () => {
        const server = await startEchoServer();
        const core = createCore();
        const config = sessionConfig(server.port);

        const result = await send(core, config, { text: 'ABC', dryRun: true });
        expect(result.dryRun).toBe(true);
        expect(result.requestBytes).toBe(8);
        expect(result.requestHead).toBe('00008');
        expect(result.requestHex).toBe('3030303038414243');
        expect(result.responseText).toBeNull();
        expect(server.connections).toBe(0);
    });

    it('十六进制报文体按原字节发送', async () => {
        const server = await startEchoServer((body) => body);
        const core = createCore();
        const result = await send(core, sessionConfig(server.port), { hex: '0x41 42 43' });
        expect(result.requestBytes).toBe(8);
        expect(result.responseText).toBe('ABC');
    });

    it('GBK 编码按字节组包并按同一字符集解码', async () => {
        const server = await startEchoServer((body) => body);
        const core = createCore();
        const config = sessionConfig(server.port, {
            protocol: {
                msglength: 5,
                strhead: true,
                ishead: true,
                encoding: 'GBK',
                maxBodyBytes: 1024 * 1024,
            },
        });
        const result = await send(core, config, { text: '中文' });
        expect(result.requestBytes).toBe(9);
        expect(result.responseText).toBe('中文');
    });

    it('服务端提前关闭时报 E-PROTO-003', async () => {
        const server = await startEchoServer(undefined, { dropOnConnect: true });
        const core = createCore();
        await expectCode(
            send(core, sessionConfig(server.port), { text: 'X' }),
            ESB_TCP_ERROR_CODES.incompletePacket,
        );
    });

    it('服务端不回包时报 E-IO-002 读取超时', async () => {
        const server = await startEchoServer(undefined, { silent: true });
        const core = createCore();
        await expectCode(
            send(core, sessionConfig(server.port, { readTimeoutMs: 300 }), { text: 'X', timeoutMs: 300 }),
            ESB_TCP_ERROR_CODES.readTimeout,
        );
    });

    it('响应头部非法时报 E-PROTO-001', async () => {
        const raw = createServer((socket) => {
            socket.once('data', () => socket.end('*****PONG'));
        });
        await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
        const rawPort = (raw.address() as AddressInfo).port;
        const core = createCore();
        try {
            await expectCode(
                send(core, sessionConfig(rawPort), { text: 'X' }),
                ESB_TCP_ERROR_CODES.headParseFailed,
            );
        } finally {
            await new Promise<void>((resolve) => raw.close(() => resolve()));
        }
    });

    it('空报文体（bodyLen=0）解码为空字符串', async () => {
        const raw = createServer((socket) => {
            socket.once('data', () => socket.end('00005'));
        });
        await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
        const rawPort = (raw.address() as AddressInfo).port;
        const core = createCore();
        try {
            const result = await send(core, sessionConfig(rawPort), { text: 'X' });
            expect(result.responseText).toBe('');
            expect(result.responseBytes).toBe(0);
            expect(result.responseDeclaredLength).toBe(5);
        } finally {
            await new Promise<void>((resolve) => raw.close(() => resolve()));
        }
    });

    it('ishead=false 时头部长度只表示报文体', async () => {
        const raw = createServer((socket) => {
            let buffer = Buffer.alloc(0);
            socket.on('data', (chunk) => {
                buffer = Buffer.concat([buffer, chunk]);
                if (buffer.length < 5) return;
                const bodyLength = Number(buffer.subarray(0, 5).toString('ascii'));
                if (buffer.length < 5 + bodyLength) return;
                socket.end(Buffer.concat([Buffer.from('00004', 'ascii'), Buffer.from('PONG')]));
            });
        });
        await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
        const rawPort = (raw.address() as AddressInfo).port;
        const core = createCore();
        try {
            const result = await send(core, sessionConfig(rawPort, {
                protocol: { msglength: 5, strhead: true, ishead: false, encoding: 'UTF-8', maxBodyBytes: 1024 },
            }), { text: 'PING' });
            expect(result.responseDeclaredLength).toBe(4);
            expect(result.responseBytes).toBe(4);
            expect(result.responseText).toBe('PONG');
        } finally {
            await new Promise<void>((resolve) => raw.close(() => resolve()));
        }
    });

    it('1 字节分片且跨头/体边界时仍读满并保留内容', async () => {
        const frame = responseFrame(Buffer.from('ONE-BYTE-FRAGMENTS'));
        const server = await startResponseServer(() => fragment(frame, 1));
        const core = createCore();

        const result = await send(core, sessionConfig(server.port), { text: 'X' });
        expect(result.responseText).toBe('ONE-BYTE-FRAGMENTS');
        expect(result.responseBytes).toBe(frame.length - 5);
        expect(result.extraBufferedBytes).toBe(0);
    });

    it('大报文仅在头/体读满时各合并一次，复制量为 O(B)', async () => {
        const body = Buffer.alloc(64 * 1024);
        for (let index = 0; index < body.length; index += 1) body[index] = 32 + (index % 95);
        const frame = responseFrame(body);
        const writes = [frame.subarray(0, 5), ...fragment(frame.subarray(5), 997)];
        const server = await startResponseServer(() => writes);
        const core = createCore();
        const originalConcat = Buffer.concat;
        const concat = vi.spyOn(Buffer, 'concat');
        let copiedBytes = 0;
        concat.mockImplementation((list, totalLength) => {
            copiedBytes += list.reduce((sum, chunk) => sum + chunk.length, 0);
            return originalConcat(list, totalLength);
        });

        try {
            const result = await send(core, sessionConfig(server.port, {
                protocol: { ...sessionConfig(server.port).protocol, maxBodyBytes: body.length },
            }), { text: 'large' });
            expect(result.responseBytes).toBe(body.length);
            expect(result.responseText).toBe(body.toString('utf8'));
            // 请求编码另有一次 concat；响应头/体各一次。OS 可能合并首两个写入，
            // 头读取的跨界 remainder 会在体读取再复制一次，但总复制量仍有严格线性上界。
            expect(concat).toHaveBeenCalledTimes(3);
            expect(copiedBytes).toBeGreaterThanOrEqual(frame.length + 10);
            expect(copiedBytes).toBeLessThanOrEqual(2 * frame.length + 10);
        } finally {
            concat.mockRestore();
        }
    });

    it('长连接粘包的 remainder 供下一报文使用且不丢字节', async () => {
        const first = responseFrame(Buffer.from('FIRST'));
        const second = responseFrame(Buffer.from('SECOND'));
        const third = responseFrame(Buffer.from('THIRD'));
        const server = await startResponseServer((requestIndex) => requestIndex === 1
            ? Buffer.concat([first, second])
            : third);
        const core = createCore();
        const config = sessionConfig(server.port, { mode: 'LONG' });

        const firstResult = await send(core, config, { text: '1' });
        expect(firstResult.responseText).toBe('FIRST');
        expect(firstResult.extraBufferedBytes).toBe(second.length);
        const secondResult = await send(core, config, { text: '2' });
        expect(secondResult.responseText).toBe('SECOND');
        expect(secondResult.extraBufferedBytes).toBe(0);
        const thirdResult = await send(core, config, { text: '3' });
        expect(thirdResult.responseText).toBe('THIRD');
        expect(server.connections).toBe(1);
    });

    it('响应体超过 maxBodyBytes 时仍报协议长度错误', async () => {
        const server = await startResponseServer(() => responseFrame(Buffer.from('LIMIT')));
        const core = createCore();
        const config = sessionConfig(server.port, {
            protocol: { ...sessionConfig(server.port).protocol, maxBodyBytes: 4 },
        });
        const error = await expectCode(send(core, config, { text: 'X' }), ESB_TCP_ERROR_CODES.lengthInvalid);
        expect(error.message).toContain('maxBodyBytes=4');
    });

    it('会话数达到上限时回收空闲最久的会话', async () => {
        const server = await startEchoServer();
        const core = createCore(2);
        const configs = ['s1', 's2', 's3'].map((sessionId) => sessionConfig(server.port, { sessionId }));
        for (const config of configs) {
            await core.handle('session.open', { config });
        }
        const sessions = (await core.handle('session.list', {})) as EsbTcpSessionInfo[];
        expect(sessions).toHaveLength(2);
        expect(sessions.map((item) => item.sessionId)).toEqual(['s2', 's3']);
    });

    it('关闭会话后从列表移除，不带 config 发送报 E-SESSION-001', async () => {
        const server = await startEchoServer();
        const core = createCore();
        const config = sessionConfig(server.port);
        await core.handle('session.open', { config });
        const closed = await core.handle('session.close', { sessionId: 'echo' }) as { closed: string[] };
        expect(closed.closed).toEqual(['echo']);
        expect(await core.handle('session.list', {})).toEqual([]);
        await expectCode(
            core.handle('session.send', { sessionId: 'echo', request: { text: 'X' } }),
            ESB_TCP_ERROR_CODES.sessionNotFound,
        );

        // 带 config 时会自动重建会话（无状态化调用）
        const recreated = await send(core, config, { text: 'X' });
        expect(recreated.responseText).toBe('OK:X');
    });

    it('ping 返回进程与会话信息', async () => {
        const core = createCore();
        const pong = await core.handle('ping', {}) as { pong: boolean; pid: number; sessions: number };
        expect(pong.pong).toBe(true);
        expect(pong.pid).toBe(process.pid);
        expect(pong.sessions).toBe(0);
    });
});
