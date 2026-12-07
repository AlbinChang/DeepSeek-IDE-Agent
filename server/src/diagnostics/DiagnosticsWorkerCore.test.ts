import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagnosticsWorkerCore } from './DiagnosticsWorkerCore.js';
import {
    isDiagnosticsWorkerToMainMessage,
    isMainToDiagnosticsWorkerMessage,
} from './diagnosticsWorkerProtocol.js';

const tempDirs: string[] = [];
afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('DiagnosticsWorkerCore', () => {
    it('检查不存在的磁盘路径上的未保存 TS 快照并返回真实行列', async () => {
        const core = new DiagnosticsWorkerCore();
        const filePath = path.join(os.tmpdir(), 'diagnostics-not-on-disk.ts');
        const result = await core.analyze({ filePath, content: 'const ok = 1;\nconst value: string = ;\n' });
        expect(result.success).toBe(true);
        expect(result.passed).toBe(false);
        expect(result.checker).toBe('ts-parse');
        expect(result.diagnostics.length).toBeGreaterThan(0);
        expect(result.diagnostics[0]).toMatchObject({ line: 2, severity: 'error' });
        expect(result.diagnostics[0].message).toContain('Expression expected');
    });

    it('同路径连续分析不会泄漏旧快照', async () => {
        const core = new DiagnosticsWorkerCore();
        const filePath = path.join(os.tmpdir(), 'diagnostics-sequence.json');
        const invalid = await core.analyze({ filePath, content: '{"broken": }' });
        const valid = await core.analyze({ filePath, content: '{"fixed": true}' });
        expect(invalid.passed).toBe(false);
        expect(valid.passed).toBe(true);
        expect(valid.diagnostics).toEqual([]);
    });

    it('无快照时保留 tsconfig 项目级类型检查', async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'diagnostics-project-'));
        tempDirs.push(dir);
        const filePath = path.join(dir, 'typed.ts');
        await writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, include: ['**/*'] }));
        await writeFile(filePath, 'export const value: string = 1;\n');
        const result = await new DiagnosticsWorkerCore().analyze({ filePath });
        expect(result.checker).toBe('ts-program');
        expect(result.passed).toBe(false);
        expect(result.diagnostics.some(entry => entry.code === '2322')).toBe(true);
    });

    it('Python 未保存快照通过标准输入检查，不依赖磁盘文件', async () => {
        const filePath = path.join(os.tmpdir(), 'diagnostics-not-on-disk.py');
        const result = await new DiagnosticsWorkerCore().analyze({ filePath, content: 'def broken(:\n    pass\n' });
        expect(result.passed).toBe(false);
        expect(result.diagnostics[0]?.line).toBe(1);
    });
});

describe('diagnosticsWorkerProtocol', () => {
    it('拒绝缺失路径或非法快照类型的请求', () => {
        expect(isMainToDiagnosticsWorkerMessage({ type: 'diagnostics.analyze', requestId: '1', params: { filePath: 'a.ts', content: '' } })).toBe(true);
        expect(isMainToDiagnosticsWorkerMessage({ type: 'diagnostics.analyze', requestId: '1', params: { filePath: '', content: '' } })).toBe(false);
        expect(isMainToDiagnosticsWorkerMessage({ type: 'diagnostics.analyze', requestId: '1', params: { filePath: 'a.ts', content: 1 } })).toBe(false);
    });

    it('校验 ready 协议版本与结果结构', () => {
        expect(isDiagnosticsWorkerToMainMessage({ type: 'worker.ready', protocolVersion: 1, pid: 123 })).toBe(true);
        expect(isDiagnosticsWorkerToMainMessage({ type: 'worker.ready', protocolVersion: 2, pid: 123 })).toBe(false);
        expect(isDiagnosticsWorkerToMainMessage({ type: 'diagnostics.analyze.result', requestId: '1', result: { filePath: 'a.ts', diagnostics: [] } })).toBe(true);
    });
});
