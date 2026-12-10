import type { WorkflowSummary } from './types.js';

export const LEGACY_WORKFLOW_TOPIC = '未分类';
export const LEGACY_WORKFLOW_SCENARIO = '默认场景';

export type WorkflowAssetLayout = 'hierarchical' | 'legacy-directory' | 'legacy-root';

export interface WorkflowAssetClassification {
    topic: string;
    scenario: string;
    layout: WorkflowAssetLayout;
}

/** 目录约定：主题/场景/资产；旧根目录与单层目录仅做展示分组，不改变文件路径。 */
export function classifyWorkflowAssetPath(relativePath: string): WorkflowAssetClassification {
    const normalized = String(relativePath || '').replace(/\\/g, '/').replace(/^\.?\/?\.workflow\//, '');
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length >= 3) {
        return { topic: segments[0], scenario: segments[1], layout: 'hierarchical' };
    }
    if (segments.length === 2) {
        return { topic: segments[0], scenario: LEGACY_WORKFLOW_SCENARIO, layout: 'legacy-directory' };
    }
    return {
        topic: LEGACY_WORKFLOW_TOPIC,
        scenario: LEGACY_WORKFLOW_SCENARIO,
        layout: 'legacy-root',
    };
}

export function withWorkflowAssetClassification<T extends WorkflowSummary>(
    summary: T,
    relativePath: string,
): T {
    return { ...summary, path: relativePath, ...classifyWorkflowAssetPath(relativePath) };
}
