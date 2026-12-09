import { afterEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveWorkerEntry } from '@/image/ImageProcessClient.js';
import { resolveDocumentWorkerEntry } from '@/document/DocumentProcessClient.js';
import { resolveOfficeWorkerEntry } from '@/office/OfficeProcessClient.js';

const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

afterEach(() => {
    if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
    else delete (process as any).resourcesPath;
});

describe.sequential('packaged worker entry resolution', () => {
    it('prefers process.resourcesPath before project roots and cwd', async () => {
        const resources = await fs.mkdtemp(path.join(os.tmpdir(), 'worker-resources-'));
        const workers = path.join(resources, 'workers');
        await fs.mkdir(workers, { recursive: true });
        const names = ['imageWorker.cjs', 'documentWorker.cjs', 'officeWorker.cjs'];
        await Promise.all(names.map((name) => fs.writeFile(path.join(workers, name), '// probe', 'utf8')));
        Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
        try {
            expect(resolveWorkerEntry()).toBe(path.join(workers, 'imageWorker.cjs'));
            expect(resolveDocumentWorkerEntry()).toBe(path.join(workers, 'documentWorker.cjs'));
            expect(resolveOfficeWorkerEntry()).toBe(path.join(workers, 'officeWorker.cjs'));
        } finally {
            await fs.rm(resources, { recursive: true, force: true });
        }
    });
});
