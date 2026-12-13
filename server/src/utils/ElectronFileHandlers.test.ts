import { promises as nativeFsPromises } from 'fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

import type { IpcMain } from 'electron';
import iconv from 'iconv-lite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('fs', async importOriginal => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        promises: { ...actual.promises, access: vi.fn(actual.promises.access) },
    };
});
vi.mock('node:zlib', async importOriginal => {
    const actual = await importOriginal<typeof import('node:zlib')>();
    return { ...actual, inflateRaw: vi.fn(actual.inflateRaw) };
});
vi.mock('electron', () => ({}));
vi.mock('../../../electron/src/main/index.js', () => ({ PROJECT_ROOT: process.cwd() }));

import { registerFileIpc } from '../../../electron/src/main/ipc/file-handlers.js';

type IpcHandler = (event: unknown, params: any) => Promise<any>;

type TestZipEntry = {
    name: string;
    content: Buffer;
    compressionMethod?: 0 | 8;
    declaredUncompressedSize?: number;
};

function createZip(entries: TestZipEntry[]): Buffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let localOffset = 0;

    for (const entry of entries) {
        const name = Buffer.from(entry.name, 'utf8');
        const compressionMethod = entry.compressionMethod ?? 0;
        const compressed = compressionMethod === 8
            ? zlib.deflateRawSync(entry.content)
            : entry.content;
        const uncompressedSize = entry.declaredUncompressedSize ?? entry.content.length;

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(compressionMethod, 8);
        localHeader.writeUInt32LE(compressed.length, 18);
        localHeader.writeUInt32LE(uncompressedSize, 22);
        localHeader.writeUInt16LE(name.length, 26);
        localParts.push(localHeader, name, compressed);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(compressionMethod, 10);
        centralHeader.writeUInt32LE(compressed.length, 20);
        centralHeader.writeUInt32LE(uncompressedSize, 24);
        centralHeader.writeUInt16LE(name.length, 28);
        centralHeader.writeUInt32LE(localOffset, 42);
        centralParts.push(centralHeader, name);

        localOffset += localHeader.length + name.length + compressed.length;
    }

    const centralDirectory = Buffer.concat(centralParts);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralDirectory.length, 12);
    end.writeUInt32LE(localOffset, 16);
    return Buffer.concat([...localParts, centralDirectory, end]);
}

describe('Electron file read/write IPC', () => {
    let workspaceRoot: string;
    let handlers: Map<string, IpcHandler>;

    const invoke = (
        channel: 'file:read' | 'file:write' | 'file:list' | 'file:listJar' | 'file:readJarEntry' | 'file:readBinary' | 'file:exists',
        params: Record<string, unknown>,
    ) => {
        const handler = handlers.get(channel);
        expect(handler).toBeDefined();
        return handler!({}, params);
    };

    beforeEach(async () => {
        workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'electron-file-ipc-'));
        handlers = new Map();
        const ipcMain = {
            handle(channel: string, handler: IpcHandler) {
                handlers.set(channel, handler);
            },
        } as unknown as IpcMain;
        registerFileIpc(ipcMain);
    });

    afterEach(async () => {
        vi.clearAllMocks();
        await fs.rm(workspaceRoot, { recursive: true, force: true });
    });

    it('walks nested directories and merges every child entry (depth>1 path)', async () => {
        await fs.mkdir(path.join(workspaceRoot, 'dir1', 'deep'), { recursive: true });
        await fs.writeFile(path.join(workspaceRoot, 'a.txt'), '', 'utf8');
        await fs.writeFile(path.join(workspaceRoot, 'dir1', 'b.txt'), '', 'utf8');
        await fs.writeFile(path.join(workspaceRoot, 'dir1', 'deep', 'c.txt'), '', 'utf8');

        const result = await invoke('file:list', { dirPath: workspaceRoot, depth: 3, root: workspaceRoot });

        expect(result.success).toBe(true);
        const relative = result.files
            .map((entry: any) => path.relative(workspaceRoot, entry.path).split(path.sep).join('/'))
            .sort();
        // 递归合并（逐项 push 而非展开实参）不能漏掉任何层级，也不能重复
        expect(relative).toEqual([
            'a.txt',
            'dir1',
            'dir1/b.txt',
            'dir1/deep',
            'dir1/deep/c.txt',
        ]);
        expect(result.totalCount).toBe(5);
    });

    it('reads the complete file without changing CRLF or the trailing empty line', async () => {
        const filePath = path.join(workspaceRoot, 'crlf.txt');
        const original = 'first\r\nsecond\r\n';
        await fs.writeFile(filePath, original, 'utf8');

        const result = await invoke('file:read', { filePath, root: workspaceRoot });

        expect(result).toEqual({
            success: true,
            content: original,
            encoding: 'utf-8',
            lineCount: 3,
            filePath,
        });
    });

    it('preserves the existing range slicing semantics, including CR and the final line', async () => {
        const filePath = path.join(workspaceRoot, 'range.txt');
        await fs.writeFile(filePath, 'first\r\nsecond\r\n', 'utf8');

        const middle = await invoke('file:read', {
            filePath,
            root: workspaceRoot,
            startLine: 2,
            endLine: 2,
        });
        const throughTrailingLine = await invoke('file:read', {
            filePath,
            root: workspaceRoot,
            startLine: 2,
            endLine: 3,
        });

        expect(middle).toMatchObject({ success: true, content: 'second\r', lineCount: 3 });
        expect(throughTrailingLine).toMatchObject({ success: true, content: 'second\r\n', lineCount: 3 });
    });

    it('keeps empty-file and unterminated-final-line counts compatible with split', async () => {
        const emptyPath = path.join(workspaceRoot, 'empty.txt');
        const finalLinePath = path.join(workspaceRoot, 'final-line.txt');
        await fs.writeFile(emptyPath, '', 'utf8');
        await fs.writeFile(finalLinePath, 'one\ntwo', 'utf8');

        const empty = await invoke('file:read', { filePath: emptyPath, root: workspaceRoot });
        const finalLine = await invoke('file:read', { filePath: finalLinePath, root: workspaceRoot });

        expect(empty).toMatchObject({ success: true, content: '', lineCount: 1 });
        expect(finalLine).toMatchObject({ success: true, content: 'one\ntwo', lineCount: 2 });
    });

    it('returns the established errors for missing files and directories', async () => {
        const missing = await invoke('file:read', { filePath: 'missing.txt', root: workspaceRoot });
        const directory = await invoke('file:read', { filePath: workspaceRoot, root: workspaceRoot });

        expect(missing).toEqual({ success: false, error: 'File not found: missing.txt' });
        expect(directory).toEqual({ success: false, error: `Path is a directory: ${workspaceRoot}` });
    });

    it('enforces the same 2.5 MiB read limit as FileIO.readFile', async () => {
        const filePath = path.join(workspaceRoot, 'too-large.txt');
        await fs.writeFile(filePath, Buffer.alloc(Math.floor(2.5 * 1024 * 1024) + 1, 0x61));

        const result = await invoke('file:read', { filePath, root: workspaceRoot });

        expect(result.success).toBe(false);
        expect(result.error).toBe('File is too large for system processing (2.5MB). Limit is 2.5MB.');
    });

    it('creates parent directories asynchronously and round-trips the requested encoding', async () => {
        const relativePath = path.join('nested', 'gbk.txt');
        const resolvedPath = path.join(workspaceRoot, relativePath);
        const content = '中文编码写入测试';

        const writeResult = await invoke('file:write', {
            filePath: relativePath,
            root: workspaceRoot,
            content,
            encoding: 'gbk',
        });
        const written = await fs.readFile(resolvedPath);
        const readResult = await invoke('file:read', {
            filePath: relativePath,
            root: workspaceRoot,
            encoding: 'gbk',
        });

        expect(writeResult).toEqual({ success: true, filePath: resolvedPath });
        expect(written.equals(iconv.encode(content, 'gbk'))).toBe(true);
        expect(readResult).toMatchObject({
            success: true,
            content,
            encoding: 'gbk',
            lineCount: 1,
            filePath: resolvedPath,
        });
    });

    it('preserves UTF-8 BOM writes and encoding-loss errors', async () => {
        const bomPath = path.join(workspaceRoot, 'bom.txt');
        const writeResult = await invoke('file:write', {
            filePath: bomPath,
            root: workspaceRoot,
            content: 'BOM content',
            encoding: 'UTF-8-BOM',
        });
        const bomBytes = await fs.readFile(bomPath);
        const lossResult = await invoke('file:write', {
            filePath: path.join(workspaceRoot, 'loss.txt'),
            root: workspaceRoot,
            content: 'emoji: 😀',
            encoding: 'gbk',
        });

        expect(writeResult).toEqual({ success: true, filePath: bomPath });
        expect([...bomBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
        expect(bomBytes.subarray(3).toString('utf8')).toBe('BOM content');
        expect(lossResult.success).toBe(false);
        expect(lossResult.error).toContain('[ENCODING_LOSS]');
    });

    it('lists and reads STORE text JAR entries without changing the IPC shape', async () => {
        const jarPath = path.join(workspaceRoot, 'store.jar');
        await fs.writeFile(jarPath, createZip([
            { name: 'docs/readme.txt', content: Buffer.from('stored\ntext', 'utf8') },
        ]));

        const listing = await invoke('file:listJar', { jarPath, root: workspaceRoot });
        const result = await invoke('file:readJarEntry', {
            jarPath,
            entryPath: 'docs/readme.txt',
            root: workspaceRoot,
        });

        expect(listing).toMatchObject({
            success: true,
            totalCount: 1,
            files: [{ name: 'docs', type: 'directory', isDirectory: true, isFile: false }],
        });
        expect(result).toEqual({
            success: true,
            content: 'stored\ntext',
            encoding: 'utf-8',
            lineCount: 2,
            isBinary: false,
            entryPath: 'docs/readme.txt',
        });
    });

    it('inflates DEFLATE binary JAR entries and preserves the base64 preview response', async () => {
        const jarPath = path.join(workspaceRoot, 'deflate.jar');
        const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x41]);
        await fs.writeFile(jarPath, createZip([
            { name: 'data.bin', content: binary, compressionMethod: 8 },
        ]));

        const result = await invoke('file:readJarEntry', {
            jarPath,
            entryPath: 'data.bin',
            root: workspaceRoot,
        });

        expect(result).toEqual({
            success: true,
            content: `[BINARY] 此文件为二进制内容（6 bytes），无法以文本形式显示。\n` +
                `Base64 编码（前 2000 字符）:\n${binary.toString('base64')}`,
            encoding: 'base64',
            lineCount: 1,
            isBinary: true,
            entryPath: 'data.bin',
        });
    });

    it('rejects a JAR entry whose declared uncompressed size exceeds 50 MiB before reading content', async () => {
        const jarPath = path.join(workspaceRoot, 'declared-too-large.jar');
        await fs.writeFile(jarPath, createZip([{
            name: 'bomb.bin',
            content: Buffer.from('tiny'),
            declaredUncompressedSize: 50 * 1024 * 1024 + 1,
        }]));

        const result = await invoke('file:readJarEntry', {
            jarPath,
            entryPath: 'bomb.bin',
            root: workspaceRoot,
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('JAR entry too large: bomb.bin');
        expect(result.error).toContain('50.0MB limit');
    });

    it('checks actual inflated length and applies the 2.5 MiB text limit despite a false declaration', async () => {
        const jarPath = path.join(workspaceRoot, 'actual-too-large.jar');
        await fs.writeFile(jarPath, createZip([{
            name: 'large.txt',
            content: Buffer.alloc(Math.floor(2.5 * 1024 * 1024) + 1, 0x61),
            compressionMethod: 8,
            declaredUncompressedSize: 1,
        }]));

        const result = await invoke('file:readJarEntry', {
            jarPath,
            entryPath: 'large.txt',
            root: workspaceRoot,
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('JAR entry too large: large.txt');
        expect(result.error).toContain('text content > 2.5MB limit');
    });

    it('serializes concurrent inflations FIFO and releases the permit after a failure', async () => {
        const jarPath = path.join(workspaceRoot, 'concurrent.jar');
        await fs.writeFile(jarPath, createZip([
            { name: 'first.txt', content: Buffer.from('first'), compressionMethod: 8 },
            { name: 'second.txt', content: Buffer.from('second'), compressionMethod: 8 },
        ]));

        type InflateCallback = (error: Error | null, data: Buffer) => void;
        const callbacks: InflateCallback[] = [];
        const controlledInflate = ((
            _buffer: zlib.InputType,
            _options: zlib.ZlibOptions,
            callback: InflateCallback,
        ) => {
            callbacks.push(callback);
        }) as typeof zlib.inflateRaw;
        const inflateMock = vi.mocked(zlib.inflateRaw)
            .mockImplementationOnce(controlledInflate)
            .mockImplementationOnce(controlledInflate);
        const waitForInflateCalls = async (count: number) => {
            await vi.waitFor(() => expect(callbacks).toHaveLength(count), {
                timeout: 1000,
                interval: 10,
            });
        };

        const first = invoke('file:readJarEntry', {
            jarPath,
            entryPath: 'first.txt',
            root: workspaceRoot,
        });
        await waitForInflateCalls(1);
        const second = invoke('file:readJarEntry', {
            jarPath,
            entryPath: 'second.txt',
            root: workspaceRoot,
        });
        await new Promise(resolve => setImmediate(resolve));

        expect(callbacks).toHaveLength(1);
        callbacks[0]!(new Error('injected inflate failure'), Buffer.alloc(0));
        expect(await first).toMatchObject({ success: false, error: 'injected inflate failure' });

        await waitForInflateCalls(2);
        callbacks[1]!(null, Buffer.from('second'));
        expect(await second).toMatchObject({ success: true, content: 'second' });
        expect(inflateMock).toHaveBeenCalledTimes(2);
    });

    it('reads ordinary binary files as base64 with the existing metadata', async () => {
        const filePath = path.join(workspaceRoot, 'image.bin');
        const content = Buffer.from([0x00, 0xff, 0x10, 0x80]);
        await fs.writeFile(filePath, content);

        const result = await invoke('file:readBinary', { filePath, root: workspaceRoot });

        expect(result).toEqual({
            success: true,
            base64: content.toString('base64'),
            size: content.length,
            mimeType: 'application/octet-stream',
        });
    });

    it.each(['EACCES', 'EPERM'])('treats file:exists %s access failures as exists:false', async code => {
        const filePath = path.join(workspaceRoot, 'denied.txt');
        const accessError = Object.assign(new Error('permission denied'), { code });
        vi.mocked(nativeFsPromises.access).mockRejectedValueOnce(accessError);

        const result = await invoke('file:exists', { filePath, root: workspaceRoot });

        expect(result).toEqual({ success: true, exists: false, resolvedPath: filePath });
    });
});
