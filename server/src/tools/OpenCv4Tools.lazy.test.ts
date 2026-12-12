/**
 * 换脸工具"按需加载 + 资产目录"契约测试。
 *
 * 两个硬性约定（用户要求）：
 * 1) 默认不加载换脸工具（省 token），只在 activate_tool_group('face_swap') 后注册；
 * 2) 换脸资产全部落在工作区 `swap_face/` 下。
 *
 * 这里不启动真实 worker（那由 OpenCvWorker.real.test.ts 覆盖），只验证注册/目录契约。
 */
import * as path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ToolManager } from '@/services/ToolManager.js';
import {
    FACE_SWAP_GROUP_ID,
    LAZY_TOOL_GROUPS,
    buildActivateToolGroupDefinition,
} from '@/tools/LazyToolGroups.js';
import {
    OPENCV_ASSETS_DIR,
    OPENCV_IMAGES_DIR,
    OPENCV_VIDEOS_DIR,
    swapFaceDir,
} from '@/tools/OpenCv4Tools.js';

describe('换脸资产目录（工作区 swap_face/）', () => {
    it('常量固定为 swap_face 下的 images/videos', () => {
        expect(OPENCV_ASSETS_DIR).toBe('swap_face');
        expect(OPENCV_IMAGES_DIR).toBe('swap_face/images');
        expect(OPENCV_VIDEOS_DIR).toBe('swap_face/videos');
    });

    it('swapFaceDir 解析到工作区内，且不逃出 swap_face', () => {
        const root = path.resolve('D:/workspace-demo');
        expect(swapFaceDir(root, 'images')).toBe(path.join(root, 'swap_face', 'images'));
        expect(swapFaceDir(root, 'videos')).toBe(path.join(root, 'swap_face', 'videos'));
        expect(path.relative(root, swapFaceDir(root, 'videos')).startsWith('..')).toBe(false);
    });
});

describe('按需工具组注册表', () => {
    it('face_swap 组声明了 4 个工具与资产目录说明', () => {
        const meta = LAZY_TOOL_GROUPS[FACE_SWAP_GROUP_ID];
        expect(meta).toBeTruthy();
        expect(meta.toolNames).toEqual([
            'inspect_opencv',
            'swap_face_image',
            'swap_face_batch',
            'swap_face_video',
        ]);
        // help 只在激活时返回，必须写明产物目录与能力边界
        expect(meta.help).toContain('swap_face/images/');
        expect(meta.help).toContain('swap_face/videos/');
        expect(meta.help).toContain('FFMPEG_UNAVAILABLE');
        expect(meta.help).toContain('deepfake');
    });
});

describe('activate_tool_group 默认只暴露一个入口', () => {
    it('未激活时 ToolManager 里没有任何 swap_face_* 工具', () => {
        const manager = new ToolManager();
        const registered = new Set<string>();
        manager.registerTool(buildActivateToolGroupDefinition((group) => {
            registered.add(group);
            return LAZY_TOOL_GROUPS[group].help;
        }));
        const names = manager.getAllTools().map((tool) => tool.name);
        expect(names).toEqual(['activate_tool_group']);
        expect(names.some((name) => name.includes('swap_face'))).toBe(false);
    });

    it('调用后激活真实工具，且重复调用幂等', async () => {
        const manager = new ToolManager();
        const activationCount = { value: 0 };
        const activate = vi.fn((group: string) => {
            activationCount.value += 1;
            // 模拟 AgentService：首次激活才注册
            if (activationCount.value === 1) {
                for (const name of LAZY_TOOL_GROUPS[group].toolNames) {
                    manager.registerTool({
                        name,
                        description: name,
                        parameters: { type: 'object', properties: {} },
                        execute: async () => 'ok',
                    });
                }
            }
            return LAZY_TOOL_GROUPS[group].help;
        });
        manager.registerTool(buildActivateToolGroupDefinition(activate));

        const entry = manager.getTool('activate_tool_group')!;
        const help = await entry.execute({ group: FACE_SWAP_GROUP_ID }, {} as any);
        expect(help).toContain('swap_face/images/');
        expect(activate).toHaveBeenCalledTimes(1);

        const names = manager.getAllTools().map((tool) => tool.name);
        for (const name of LAZY_TOOL_GROUPS[FACE_SWAP_GROUP_ID].toolNames) {
            expect(names).toContain(name);
        }

        // 二次激活：幂等，不会再注册（此处由 activate 计数体现）
        await entry.execute({ group: FACE_SWAP_GROUP_ID }, {} as any);
        expect(activate).toHaveBeenCalledTimes(2);
        expect(activationCount.value).toBe(2);
        expect(manager.getAllTools().length).toBe(5);
    });

    it('未知组给出可读错误并列出可用组', async () => {
        const manager = new ToolManager();
        manager.registerTool(buildActivateToolGroupDefinition(() => 'unused'));
        const entry = manager.getTool('activate_tool_group')!;
        await expect(entry.execute({ group: 'not_exists' }, {} as any))
            .rejects.toThrow(/未知工具组：not_exists。可用：face_swap/);
    });

    it('入口工具自身的 schema 很小（只有 group 一个必填项）', () => {
        const def = buildActivateToolGroupDefinition(() => '');
        expect(def.parameters.required).toEqual(['group']);
        expect(Object.keys(def.parameters.properties)).toEqual(['group']);
        expect(def.parameters.properties.group.enum).toContain(FACE_SWAP_GROUP_ID);
    });
});

describe('3D 工具（scene3d / blender）同样默认不加载', () => {
    it('注册表有 3 个组，3D 两组共 13 个工具', () => {
        expect(Object.keys(LAZY_TOOL_GROUPS).sort()).toEqual(['blender', 'face_swap', 'scene3d']);
        expect(LAZY_TOOL_GROUPS.scene3d.toolNames).toHaveLength(9);
        expect(LAZY_TOOL_GROUPS.blender.toolNames).toEqual([
            'get_blender_info', 'run_blender_python', 'render_blender_scene', 'export_blender_glb',
        ]);
    });

    it('默认 ToolManager 里没有任何 3D 工具（只有激活入口）', () => {
        const manager = new ToolManager();
        manager.registerTool(buildActivateToolGroupDefinition(() => ''));
        const names = manager.getAllTools().map((tool) => tool.name);
        for (const name of [
            ...LAZY_TOOL_GROUPS.scene3d.toolNames,
            ...LAZY_TOOL_GROUPS.blender.toolNames,
        ]) {
            expect(names).not.toContain(name);
        }
        expect(names).toEqual(['activate_tool_group']);
    });

    it('3D 组 help 写明资产目录与能力边界（只在激活时进上下文）', () => {
        expect(LAZY_TOOL_GROUPS.scene3d.help).toContain('.3d/');
        expect(LAZY_TOOL_GROUPS.scene3d.help).toContain('read_skill("3d-asset")');
        expect(LAZY_TOOL_GROUPS.scene3d.help).toContain('900 帧');
        expect(LAZY_TOOL_GROUPS.blender.help).toContain('BLENDER_UNAVAILABLE');
        expect(LAZY_TOOL_GROUPS.blender.help).toContain('无 GPU');
        expect(LAZY_TOOL_GROUPS.blender.help).toContain('raster');
    });

    it('激活入口的 enum 覆盖全部三组', () => {
        const def = buildActivateToolGroupDefinition(() => '');
        expect([...def.parameters.properties.group.enum].sort()).toEqual(['blender', 'face_swap', 'scene3d']);
    });

    it('分别激活两组时互不牵连（只注册本组工具）', async () => {
        const manager = new ToolManager();
        const activate = (group: string) => {
            for (const name of LAZY_TOOL_GROUPS[group].toolNames) {
                manager.registerTool({
                    name,
                    description: name,
                    parameters: { type: 'object', properties: {} },
                    execute: async () => 'ok',
                });
            }
            return LAZY_TOOL_GROUPS[group].help;
        };
        manager.registerTool(buildActivateToolGroupDefinition(activate));
        const entry = manager.getTool('activate_tool_group')!;

        await entry.execute({ group: 'scene3d' }, {} as any);
        let names = manager.getAllTools().map((tool) => tool.name);
        expect(names).toContain('create_3d_scene');
        expect(names).not.toContain('run_blender_python');

        await entry.execute({ group: 'blender' }, {} as any);
        names = manager.getAllTools().map((tool) => tool.name);
        expect(names).toContain('run_blender_python');
        expect(names).toContain('create_3d_scene');
    });
});