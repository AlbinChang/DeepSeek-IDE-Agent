/**
 * 按需（lazy）工具组注册表。
 *
 * 背景：换脸这类"低频、schema 大"的能力若默认注册，每个会话的 system prompt 都要
 * 多背 4 个工具（约 1.2k token），而绝大多数会话根本用不到。这里改成：
 * - 默认只注册一个极小的入口 `activate_tool_group`（约 60 token）；
 * - 模型判断用户确实要换脸时才激活，激活后本轮之后就能看到并使用真实工具；
 * - 详细的用法/边界放在 `help` 里，只在激活时返回一次，不常驻 prompt。
 *
 * 与 session 的关系：`ToolManager` 是 `AgentService` 的实例字段（每会话一个），
 * 因此激活状态天然按会话隔离，不会污染其它会话。
 */
import type { ToolDefinition } from '@/services/ToolManager.js';

export interface LazyToolGroupMeta {
    /** 组 id，作为 activate_tool_group 的参数值 */
    id: string;
    /** 简短标题，用于激活回执 */
    title: string;
    /** 何时该激活（一句话，模型据此判断） */
    hints: string;
    /** 该组包含的工具名（激活后即可见） */
    toolNames: string[];
    /** 激活后返回的使用说明（含能力边界，避免常驻 system prompt） */
    help: string;
}

export const FACE_SWAP_GROUP_ID = 'face_swap';
export const SCENE3D_GROUP_ID = 'scene3d';
export const BLENDER_GROUP_ID = 'blender';

export const LAZY_TOOL_GROUPS: Record<string, LazyToolGroupMeta> = {
    [FACE_SWAP_GROUP_ID]: {
        id: FACE_SWAP_GROUP_ID,
        title: '换脸（OpenCV 计算 worker）',
        hints: '用户要把一张脸换到图片或视频上、做人脸替换/贴脸时使用',
        toolNames: ['inspect_opencv', 'swap_face_image', 'swap_face_batch', 'swap_face_video'],
        help: [
            '换脸工具已启用：inspect_opencv / swap_face_image / swap_face_batch / swap_face_video。',
            '',
            '产物落盘：工作区 `swap_face/images/`（图片）、`swap_face/videos/`（视频）。',
            '',
            '先确定人脸框 `box:{x,y,width,height}`（像素，左上角原点，相对源图/视频分辨率）：',
            '- 本环境没有可靠的自动人脸检测数据源，不要假设能自动找脸；',
            '- 用 view_image / 预览图观察人脸位置自行估算（框可略大于脸部，留出羽化空间）；',
            '- 用户直接给出坐标时以用户为准。',
            '',
            '铁律：',
            '- 视频换脸依赖 ffmpeg；工具返回 FFMPEG_UNAVAILABLE 时如实说明，不要改成"只处理图片"糊过去。',
            '- 视频按固定机位 + 单一人脸框处理；移动镜头须分段调用，每段重新给框。',
            '- 效果是贴合式换脸（椭圆羽化遮罩 + alpha 混合），不是深度学习 deepfake；向用户如实描述，不要夸大。',
            '',
            '推荐流程：inspect_opencv 自检 → 先 swap_face_image 试一张确认框位置正确 → 再批量或整段视频。',
        ].join('\n'),
    },
    [SCENE3D_GROUP_ID]: {
        id: SCENE3D_GROUP_ID,
        title: '3D 场景与渲染（scene3d）',
        hints: '用户要做 3D 场景、算法可视化、空间示意、3D 展示动画/预览时使用',
        toolNames: [
            'create_3d_scene', 'render_3d_preview', 'render_3d_animation', 'render_3d_keyframes',
            'render_3d_audio', 'inspect_3d_asset', 'check_3d_asset', 'list_3d_assets', 'register_3d_asset',
        ],
        help: [
            '3D 场景工具已启用：create_3d_scene / render_3d_preview / render_3d_animation / render_3d_keyframes / render_3d_audio / inspect_3d_asset / check_3d_asset / list_3d_assets / register_3d_asset。',
            '',
            '资产与产物：工作区 `.3d/`（scenes / models / textures / renders）。',
            '写 spec 前先 `read_skill("3d-asset")` 取完整 scene3d/v1 schema 与排版规范，不要凭猜写字段。',
            '',
            '节奏建议：先 create_3d_scene（默认渲预览）确认构图 → 再批量出帧/动画/音轨。',
            '硬约束：单段 ≤900 帧、全片 ≤60s；只有 baseColor（无 PBR 贴图）、无骨骼/蒙皮动画。',
            '渲染是 CPU 软件光栅，无全局光照；要高质量定格图可再激活 blender 组用 cycles。',
        ].join('\n'),
    },
    [BLENDER_GROUP_ID]: {
        id: BLENDER_GROUP_ID,
        title: 'Blender / bpy（CPU 渲染与 GLB 导出）',
        hints: '用户要 bpy 建模脚本、Cycles/光栅渲染、导出 GLB 时使用',
        toolNames: ['get_blender_info', 'run_blender_python', 'render_blender_scene', 'export_blender_glb'],
        help: [
            'Blender 工具已启用：get_blender_info / run_blender_python / render_blender_scene / export_blender_glb。',
            '',
            '引擎选择：engine=raster（软件光栅，快、无全局光照）给预览；engine=cycles（CPU 路径追踪，720p/32spp 约 3s/帧）只做定格。',
            '生产环境无 GPU：不要尝试 WebGPU/GPU 路径。',
            '',
            '先 get_blender_info 查 bpy 是否可用（默认静态探测）。不可用时四个 bpy 工具返回 BLENDER_UNAVAILABLE；',
            'raster 渲染与纯 JS GLB 导出（export_blender_glb 传 scene）不受影响。',
            '若要用 blender 渲染 scene3d 场景，两个组都要激活。',
        ].join('\n'),
    },
};

/**
 * 构造按需激活入口工具。
 * @param activate 由 AgentService 注入：执行真正的注册动作并返回 help 文本
 */
export function buildActivateToolGroupDefinition(activate: (group: string) => string): ToolDefinition {
    const groups = Object.keys(LAZY_TOOL_GROUPS);
    return {
        name: 'activate_tool_group',
        description: `按需启用一组专用工具（默认不加载以节省上下文）。当前可用组：${groups.map((g) => `${g}（${LAZY_TOOL_GROUPS[g].hints}）`).join('；')}。激活后即可在后续步骤调用该组工具。`,
        parameters: {
            type: 'object',
            properties: {
                group: {
                    type: 'string',
                    enum: groups,
                    description: groups.map((g) => `${g} = ${LAZY_TOOL_GROUPS[g].title}：${LAZY_TOOL_GROUPS[g].hints}`).join('；'),
                },
            },
            required: ['group'],
        },
        execute: async (params: any) => {
            const group = String(params?.group ?? '').trim();
            const meta = LAZY_TOOL_GROUPS[group];
            if (!meta) {
                throw new Error(`未知工具组：${group}。可用：${groups.join('、')}`);
            }
            return activate(group);
        },
    };
}