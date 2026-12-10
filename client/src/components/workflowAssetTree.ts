import type { WorkflowSummary } from '@/services/electron-bridge';

export interface WorkflowScenarioGroup {
    scenario: string;
    workflows: WorkflowSummary[];
}

export interface WorkflowTopicGroup {
    topic: string;
    scenarios: WorkflowScenarioGroup[];
    count: number;
}

function classifyFromPath(workflow: WorkflowSummary): { topic: string; scenario: string } {
    const normalized = String(workflow.path || '').replace(/\\/g, '/').replace(/^\.?\/?\.workflow\//, '');
    const segments = normalized.split('/').filter(Boolean);
    if (workflow.topic && workflow.scenario) {
        return { topic: workflow.topic, scenario: workflow.scenario };
    }
    // 兼容旧 preload/server：没有元数据时仍按完整路径分组。
    if (segments.length >= 3) return { topic: segments[0], scenario: segments[1] };
    if (segments.length === 2) return { topic: segments[0], scenario: '默认场景' };
    return { topic: '未分类', scenario: '默认场景' };
}

export function filterWorkflowAssets(workflows: WorkflowSummary[], query: string): WorkflowSummary[] {
    const normalized = query.trim().toLocaleLowerCase('zh-CN');
    if (!normalized) return workflows;
    return workflows.filter((workflow) => {
        const { topic, scenario } = classifyFromPath(workflow);
        return `${topic}/${scenario}/${workflow.title || ''}/${workflow.name}/${workflow.path}`
            .toLocaleLowerCase('zh-CN')
            .includes(normalized);
    });
}

/** O(N + 分组排序)；选择身份始终是完整 workflow.path，不用同名 title 做 key。 */
export function buildWorkflowAssetTree(workflows: WorkflowSummary[]): WorkflowTopicGroup[] {
    const topics = new Map<string, Map<string, WorkflowSummary[]>>();
    for (const workflow of workflows) {
        const { topic, scenario } = classifyFromPath(workflow);
        let scenarios = topics.get(topic);
        if (!scenarios) {
            scenarios = new Map();
            topics.set(topic, scenarios);
        }
        const group = scenarios.get(scenario) || [];
        group.push(workflow);
        scenarios.set(scenario, group);
    }

    return [...topics.entries()]
        .sort(([left], [right]) => left.localeCompare(right, 'zh-CN'))
        .map(([topic, scenarios]) => ({
            topic,
            scenarios: [...scenarios.entries()]
                .sort(([left], [right]) => left.localeCompare(right, 'zh-CN'))
                .map(([scenario, items]) => ({
                    scenario,
                    workflows: [...items].sort((left, right) =>
                        (left.title || left.name).localeCompare(right.title || right.name, 'zh-CN')
                        || left.path.localeCompare(right.path)),
                })),
            count: [...scenarios.values()].reduce((total, items) => total + items.length, 0),
        }));
}
