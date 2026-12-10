import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DocumentMarkdownTool } from '@/tools/DocumentMarkdownTool.js';
import { DocumentProcessClient } from '@/document/DocumentProcessClient.js';
import { ToolManager } from '@/services/ToolManager.js';
import type { DocumentConversionResult } from '@/document/documentProtocol.js';

let root: string;
let workspaceRoot: string;
let sessionDir: string;

function result(outputPath: string): DocumentConversionResult {
    return {
        sessionId: 'session-a', inputPath: 'input.docx', outputPath,
        format: 'docx', engine: 'docling.rs', engineVersion: '2.100.1', mode: 'quality',
        status: 'success', degraded: false, warnings: [], inputBytes: 10, outputBytes: 20,
        chars: 6, lines: 1, headings: 1, tableRows: 0, durationMs: 1,
        imageCount: 0, imageBytes: 0, imagePlaceholders: 0,
        preview: 'abcdef', previewTruncated: false,
    };
}

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'document-tool-'));
    workspaceRoot = path.join(root, 'workspace');
    sessionDir = path.join(root, 'session-a');
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(path.join(workspaceRoot, 'sample.docx'), 'fixture');
});
afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
});

describe('DocumentMarkdownTool', () => {
    it('routes conversion to the session client and bounds only the returned preview', async () => {
        const convert = vi.fn(async (payload) => result(payload.outputPath));
        const getInstance = vi.spyOn(DocumentProcessClient, 'getInstance')
            .mockReturnValue({ convert } as unknown as DocumentProcessClient);
        const output = await DocumentMarkdownTool.execute({ file: 'sample.docx', maxPreviewChars: 3 }, {
            workspaceRoot, sessionId: 'session-a', sessionDir,
        });
        expect(getInstance).toHaveBeenCalledWith({ sessionId: 'session-a', sessionDir });
        expect(convert).toHaveBeenCalledOnce();
        const payload = convert.mock.calls[0][0];
        expect(path.normalize(payload.inputPath)).toBe(path.join(workspaceRoot, 'sample.docx'));
        expect(payload.outputPath.startsWith(path.join(sessionDir, 'tools', 'document-markdown'))).toBe(true);
        expect(payload.mode).toBe('quality');
        expect(output.preview).toBe('abc');
        expect(output.previewTruncated).toBe(true);
    });

    it('normalizes path/profile aliases and forwards explicit fast mode', async () => {
        const convert = vi.fn(async (payload) => ({ ...result(payload.outputPath), mode: 'fast' }));
        vi.spyOn(DocumentProcessClient, 'getInstance').mockReturnValue({ convert } as unknown as DocumentProcessClient);
        const normalized = DocumentMarkdownTool.normalizeArgs({ path: 'sample.docx', profile: 'fast' });
        expect(normalized).toEqual({ file: 'sample.docx', mode: 'fast' });
        await DocumentMarkdownTool.execute(normalized, { workspaceRoot, sessionId: 'session-a', sessionDir });
        expect(convert.mock.calls[0][0].mode).toBe('fast');
    });

    it('rejects missing session context and unsupported files before spawning', async () => {
        const spy = vi.spyOn(DocumentProcessClient, 'getInstance');
        await expect(DocumentMarkdownTool.execute({ file: 'sample.docx' }, {})).rejects.toMatchObject({
            code: 'INVALID_REQUEST',
        });
        await expect(DocumentMarkdownTool.execute({ file: 'sample.txt' }, {
            workspaceRoot, sessionId: 'session-a', sessionDir,
        })).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
        expect(spy).not.toHaveBeenCalled();
    });

    it('receives runtime session identity through ToolManager without model-supplied context', async () => {
        const convert = vi.fn(async (payload) => result(payload.outputPath));
        vi.spyOn(DocumentProcessClient, 'getInstance')
            .mockReturnValue({ convert } as unknown as DocumentProcessClient);
        const previousSessionId = process.env.AGENT_SESSION_ID;
        const previousSessionDir = process.env.AGENT_SESSION_DIR;
        process.env.AGENT_SESSION_ID = 'runtime-session';
        process.env.AGENT_SESSION_DIR = sessionDir;

        try {
            const manager = new ToolManager();
            manager.registerTool(DocumentMarkdownTool);
            await manager.executeTool('user', 'document_to_markdown', {
                file: 'sample.docx',
                maxPreviewChars: 3,
            }, 'trace', { workspaceRoot });

            expect(convert).toHaveBeenCalledOnce();
            const payload = convert.mock.calls[0][0];
            expect(payload.sessionId).toBe('runtime-session');
            expect(path.resolve(payload.sessionDir)).toBe(path.resolve(sessionDir));
            expect(path.normalize(payload.inputPath)).toBe(path.join(workspaceRoot, 'sample.docx'));
        } finally {
            if (previousSessionId === undefined) delete process.env.AGENT_SESSION_ID;
            else process.env.AGENT_SESSION_ID = previousSessionId;
            if (previousSessionDir === undefined) delete process.env.AGENT_SESSION_DIR;
            else process.env.AGENT_SESSION_DIR = previousSessionDir;
        }
    });
});
