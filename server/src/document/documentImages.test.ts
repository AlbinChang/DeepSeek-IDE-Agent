import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    DOCUMENT_IMAGE_LIMITS,
    documentArtifactsDirName,
    writeDocumentImageArtifacts,
} from '@/document/documentImages.js';

let root = '';
let outputPath = '';

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'document-images-'));
    outputPath = path.join(root, 'tools', 'document-markdown', 'report-abc.md');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
});

afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
});

const png = (value = 1) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, value]);

describe('document referenced image artifacts', () => {
    it('writes validated images into a document-local assets directory', async () => {
        const assetsName = documentArtifactsDirName(outputPath);
        const result = await writeDocumentImageArtifacts(outputPath, [
            { path: `${assetsName}/image_000000.png`, data: png(1) },
            { path: `${assetsName}/nested/photo.jpeg`, data: png(2) },
        ]);

        expect(result.imageCount).toBe(2);
        expect(result.imageBytes).toBe(10);
        expect(result.assetsDir).toBe(path.join(path.dirname(outputPath), assetsName));
        expect(await fs.readFile(path.join(result.assetsDir!, 'image_000000.png'))).toEqual(Buffer.from(png(1)));
        expect(await fs.readFile(path.join(result.assetsDir!, 'nested', 'photo.jpeg'))).toEqual(Buffer.from(png(2)));
    });

    it.each([
        '../outside.png',
        'assets/../outside.png',
        'assets\\image.png',
        '/absolute/image.png',
        'C:/absolute/image.png',
        'assets/image.svg',
        'assets/empty.png',
    ])('rejects unsafe or unsupported artifact path %s without a formal assets directory', async (candidate) => {
        const assetsName = documentArtifactsDirName(outputPath);
        const imagePath = candidate === 'assets/empty.png' ? `${assetsName}/empty.png` : candidate;
        await expect(writeDocumentImageArtifacts(outputPath, [{
            path: imagePath,
            data: candidate === 'assets/empty.png' ? new Uint8Array() : png(),
        }])).rejects.toMatchObject({ code: 'IMAGE_EXPORT_FAILED' });
        await expect(fs.stat(path.join(path.dirname(outputPath), assetsName))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects duplicate artifact paths and excessive image counts before writing', async () => {
        const assetsName = documentArtifactsDirName(outputPath);
        const image = { path: `${assetsName}/image.png`, data: png() };
        await expect(writeDocumentImageArtifacts(outputPath, [image, { ...image }])).rejects.toMatchObject({
            code: 'IMAGE_EXPORT_FAILED', message: expect.stringContaining('重复'),
        });
        await expect(writeDocumentImageArtifacts(outputPath,
            Array.from({ length: DOCUMENT_IMAGE_LIMITS.maxCount + 1 }, () => ({ ...image })),
        )).rejects.toMatchObject({ code: 'IMAGE_EXPORT_FAILED', message: expect.stringContaining('上限') });
        await expect(fs.stat(path.join(path.dirname(outputPath), assetsName))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('does not overwrite an existing assets directory or leave a temporary directory', async () => {
        const assetsName = documentArtifactsDirName(outputPath);
        const assetsDir = path.join(path.dirname(outputPath), assetsName);
        await fs.mkdir(assetsDir);
        await fs.writeFile(path.join(assetsDir, 'keep.txt'), 'keep');

        await expect(writeDocumentImageArtifacts(outputPath, [{
            path: `${assetsName}/image.png`, data: png(),
        }])).rejects.toMatchObject({ code: 'IMAGE_EXPORT_FAILED' });

        expect(await fs.readFile(path.join(assetsDir, 'keep.txt'), 'utf8')).toBe('keep');
        const siblings = await fs.readdir(path.dirname(outputPath));
        expect(siblings).toEqual([assetsName]);
    });

    it('returns zero metadata without creating assets for image-free documents', async () => {
        await expect(writeDocumentImageArtifacts(outputPath, [])).resolves.toEqual({
            imageCount: 0, imageBytes: 0,
        });
        expect(await fs.readdir(path.dirname(outputPath))).toEqual([]);
    });
});
