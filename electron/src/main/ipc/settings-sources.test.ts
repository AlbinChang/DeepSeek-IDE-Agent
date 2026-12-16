import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { mergeSettingsSources, readUserLlmSettings } from './settings-sources.js';

const writeSettings = (root: string, userId: string, settings: any) => {
    const dir = path.join(root, '.llm', 'users', userId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings), 'utf8');
};

describe('settings-sources', () => {
    const tempDirs: string[] = [];
    afterEach(() => {
        for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    it('prefers workspace .llm over global .llm over electron-store', () => {
        const projectRoot = mkdtempSync(path.join(tmpdir(), 'settings-project-'));
        const workspaceRoot = mkdtempSync(path.join(tmpdir(), 'settings-workspace-'));
        tempDirs.push(projectRoot, workspaceRoot);
        writeSettings(projectRoot, 'u', { providers: [{ id: 'deepseek', modelId: 'global-model' }], activeModel: 'global-model' });
        writeSettings(workspaceRoot, 'u', { providers: [{ id: 'deepseek', modelId: 'workspace-model' }], activeModel: 'workspace-model' });
        const local = { providers: [{ id: 'deepseek', modelId: 'local-model' }], activeModel: 'local-model' };

        const merged = mergeSettingsSources(local, readUserLlmSettings('u', projectRoot), readUserLlmSettings('u', workspaceRoot));
        expect(merged).toMatchObject({
            activeModel: 'workspace-model',
            providers: [{ id: 'deepseek', modelId: 'workspace-model' }],
            _hasLlmConfig: true,
        });
    });

    it('falls back to electron-store when no .llm config exists', () => {
        const projectRoot = mkdtempSync(path.join(tmpdir(), 'settings-project-'));
        tempDirs.push(projectRoot);
        const local = { providers: [{ id: 'deepseek', modelId: 'local-model' }], activeModel: 'local-model' };
        expect(mergeSettingsSources(local, readUserLlmSettings('u', projectRoot), null)).toMatchObject({
            activeModel: 'local-model',
            _hasLlmConfig: false,
        });
    });
});
