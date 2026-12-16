import * as fs from 'fs';
import * as path from 'path';

export function readUserLlmSettings(userId: string, root: string): any | null {
    const llmSettingsPath = path.join(root, '.llm', 'users', userId, 'settings.json');
    try {
        if (fs.existsSync(llmSettingsPath)) {
            return JSON.parse(fs.readFileSync(llmSettingsPath, 'utf-8'));
        }
    } catch { }
    return null;
}

/** 与 ProviderConfigResolver 保持同一优先级：工作区 .llm > 全局 .llm > electron-store。 */
export function mergeSettingsSources(localSettings: any, projectLlmSettings: any | null, workspaceLlmSettings: any | null): any {
    const llmSettings = { ...(projectLlmSettings || {}), ...(workspaceLlmSettings || {}) };
    return {
        ...(localSettings || {}),
        ...llmSettings,
        _hasLlmConfig: !!(workspaceLlmSettings || projectLlmSettings),
    };
}
