import { describe, expect, it } from 'vitest';
import { buildWorkflowAssetTree, filterWorkflowAssets } from './workflowAssetTree';
import type { WorkflowSummary } from '@/services/electron-bridge';

const asset = (name: string, path: string, extra: Partial<WorkflowSummary> = {}): WorkflowSummary => ({
    name, path, title: name, inputs: [], stepCount: 1, ...extra,
});

describe('workflow asset tree', () => {
    it('groups hierarchical and legacy assets without changing path identity', () => {
        const workflows = [
            asset('日报', '.workflow/data-analysis/daily-report/build.yaml', {
                topic: 'data-analysis', scenario: 'daily-report', layout: 'hierarchical',
            }),
            asset('周报', '.workflow/data-analysis/weekly-report/build.yaml'),
            asset('旧示例', '.workflow/examples/legacy.yaml'),
            asset('根目录旧资产', '.workflow/legacy.yaml'),
        ];
        const tree = buildWorkflowAssetTree(workflows);

        expect(tree.find(group => group.topic === 'data-analysis')?.scenarios.map(group => group.scenario))
            .toEqual(['daily-report', 'weekly-report']);
        expect(tree.find(group => group.topic === 'examples')?.scenarios[0].scenario).toBe('默认场景');
        expect(tree.find(group => group.topic === '未分类')?.scenarios[0].workflows[0].path)
            .toBe('.workflow/legacy.yaml');
    });

    it('filters by topic, scenario, title and full path and keeps same-name assets independent', () => {
        const workflows = [
            asset('同名', '.workflow/topic-a/scene-a/one.yaml'),
            asset('同名', '.workflow/topic-b/scene-b/two.yaml'),
        ];
        const tree = buildWorkflowAssetTree(filterWorkflowAssets(workflows, 'scene-b'));
        expect(tree).toHaveLength(1);
        expect(tree[0].scenarios[0].workflows[0].path).toBe('.workflow/topic-b/scene-b/two.yaml');
        expect(filterWorkflowAssets(workflows, '不存在的资产')).toEqual([]);
    });

    it('builds a tree for 5000 assets within the CPU budget', () => {
        const workflows = Array.from({ length: 5000 }, (_, index) =>
            asset(`资产-${index}`, `.workflow/topic-${index % 20}/scene-${index % 50}/asset-${index}.yaml`));
        const startedAt = performance.now();
        const tree = buildWorkflowAssetTree(filterWorkflowAssets(workflows, '资产-'));
        expect(tree.reduce((total, topic) => total + topic.count, 0)).toBe(5000);
        expect(performance.now() - startedAt).toBeLessThan(1000);
    });
});
