import { describe, expect, it } from 'vitest';
import { BlenderTools } from '@/tools/BlenderTools.js';
import { KnowledgeGraphTools } from '@/tools/KnowledgeGraphTools.js';
import { buildActivateToolGroupDefinition, BLENDER_GROUP_ID, KNOWLEDGE_GRAPH_GROUP_ID, LAZY_TOOL_GROUPS, SCENE3D_GROUP_ID, } from '@/tools/LazyToolGroups.js';
import { Scene3dTools } from '@/tools/Scene3dTools.js';

const implementations: Record<string, () => { name: string }[]> = {
    [SCENE3D_GROUP_ID]: () => Scene3dTools.getDefinitions(),
    [BLENDER_GROUP_ID]: () => BlenderTools.getDefinitions(),
    [KNOWLEDGE_GRAPH_GROUP_ID]: () => KnowledgeGraphTools.getDefinitions(),
};

describe('LazyToolGroups 按需工具组注册表', () => {
    it('知识图谱作为独立按需组，工具名与实现完全一致', () => {
        const meta = LAZY_TOOL_GROUPS[KNOWLEDGE_GRAPH_GROUP_ID];
        expect(meta).toBeDefined();
        expect(meta.toolNames).toEqual(KnowledgeGraphTools.getDefinitions().map((def) => def.name));
    });

    it('所有声明工具组的工具名均与实现定义一致', () => {
        expect(Object.keys(LAZY_TOOL_GROUPS).sort()).toEqual(Object.keys(implementations).sort());
        for (const [groupId, meta] of Object.entries(LAZY_TOOL_GROUPS)) {
            const impl = implementations[groupId];
            expect(impl, `缺少 ${groupId} 的实现校验`).toBeDefined();
            expect(meta.toolNames).toEqual(impl().map((def) => def.name));
        }
    });

    it('activate_tool_group 暴露 knowledge_graph 且回调收到组 id', async () => {
        const activated: string[] = [];
        const definition = buildActivateToolGroupDefinition((group) => {
            activated.push(group);
            return `activated:${group}`;
        });
        expect(definition.parameters.properties.group.enum).toContain(KNOWLEDGE_GRAPH_GROUP_ID);
        expect(definition.description).toContain(KNOWLEDGE_GRAPH_GROUP_ID);
        await expect(definition.execute({ group: KNOWLEDGE_GRAPH_GROUP_ID })).resolves.toBe(`activated:${KNOWLEDGE_GRAPH_GROUP_ID}`);
        expect(activated).toEqual([KNOWLEDGE_GRAPH_GROUP_ID]);
        await expect(definition.execute({ group: 'not-a-group' })).rejects.toThrow(/未知工具组/);
    });
});
