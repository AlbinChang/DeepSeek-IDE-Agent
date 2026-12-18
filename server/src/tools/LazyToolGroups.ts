/**
 * 按需（lazy）工具组注册表。
 *
 * 背景：3D / Blender / 知识图谱这类"低频、schema 大"的能力若默认注册，每个会话的 system prompt 都要
 * 多背几个工具，而绝大多数会话根本用不到。这里改成：
 * - 默认只注册一个极小的入口 `activate_tool_group`（约 60 token）；
 * - 模型判断用户确实要用时才激活，激活后本轮之后就能看到并使用真实工具；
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
export const SCENE3D_GROUP_ID = 'scene3d';
export const BLENDER_GROUP_ID = 'blender';
export const KNOWLEDGE_GRAPH_GROUP_ID = 'knowledge_graph';
export const LAZY_TOOL_GROUPS: Record<string, LazyToolGroupMeta> = { [SCENE3D_GROUP_ID]: { id: SCENE3D_GROUP_ID,
        title: '3D 场景与渲染（scene3d）', hints: '用户要做 3D 场景、算法可视化、空间示意、GLSL 自定义着色器、3D 展示动画/预览时使用', toolNames: [
            'create_3d_scene', 'create_3d_shader', 'render_3d_preview', 'render_3d_animation', 'render_3d_keyframes',
            'render_3d_audio', 'inspect_3d_asset', 'check_3d_asset', 'list_3d_assets', 'register_3d_asset', ], help: [
            '3D 场景工具已启用：create_3d_scene / create_3d_shader / render_3d_preview / render_3d_animation / render_3d_keyframes / render_3d_audio / inspect_3d_asset / check_3d_asset / list_3d_assets / register_3d_asset。',
            '', '资产与产物：工作区 `.3d/`（scenes / models / textures / shaders / renders）。',
            '写 spec 前先 `read_skill("3d-asset")` 取完整 scene3d/v1 schema 与排版规范，不要凭猜写字段。', '',
            'GLSL 运行时着色：create_3d_shader 写 `.3d/shaders/<slug>.vert.glsl` + `.frag.glsl`（写前静态校验）→ 在 objects[].material.shader 引用（vertex/fragment 路径或 vertexSource/fragmentSource 内联）→ render_3d_preview 验证（返回会报告编译错误）。',
            '内置 uniform：uTime/uResolution/uAspect；uniform 值可为 number/boolean/string/array 或 { type, value }；sampler2D 用相对贴图路径。',
            '复杂模型由 Blender 建模导出 .glb，再用 GLSL 做运行时着色。', '', '节奏建议：先 create_3d_scene（默认渲预览）确认构图 → 再批量出帧/动画/音轨。',
            '硬约束：单段 ≤900 帧、全片 ≤60s；只有 baseColor（无 PBR 贴图）、无骨骼/蒙皮动画。',
            '渲染是 CPU 软件光栅，无全局光照；要高质量定格图可再激活 blender 组用 cycles。', ].join('\n'), }, [BLENDER_GROUP_ID]: {
        id: BLENDER_GROUP_ID, title: 'Blender / bpy（CPU 渲染、动画与 GLB 导出）', hints: '用户要 bpy 建模脚本、超写实真人/角色动画、Cycles/光栅渲染、导入扫描模型或导出 GLB 时使用',
        toolNames: ['get_blender_info', 'run_blender_python', 'render_blender_scene', 'render_blender_animation', 'import_blender_asset', 'export_blender_glb'], help: [
            'Blender 工具已启用：get_blender_info / run_blender_python / render_blender_scene / render_blender_animation / import_blender_asset / export_blender_glb。', '',
            '写实真人/角色动画：read_skill("3d-asset") 的「超写实真人动画」章节有完整配方（扫描资产导入、PBR 皮肤/SSS/眼睛/头发、三灯、骨骼动画、抽帧质检、成品渲染）。',
            '高质量资产优先：import_blender_asset 导入工作区 .glb/.gltf/.fbx/.obj/.stl/.usd 扫描/绑定角色，再 run_blender_python 调骨骼、表情、灯光与镜头。',
            '引擎选择：engine=raster（软件光栅，快、无全局光照）给预览；engine=cycles（CPU 路径追踪，默认 OIDN 降噪 + 自适应采样）做写实定格与动画。',
            '定格探索用 render_blender_scene（可传 frame 定格任意帧），确认后 render_blender_animation 输出 PNG 序列 + MP4/WebM；低采样/半分辨率预览，samples 64~256 出成品。',
            '导出 Web 预览/交付用 export_blender_glb：默认带 animations/skins/morph（人脸表情），+Y Up，先检查返回的 animations/skins/morphTargets。', '',
            '先 get_blender_info 查 bpy 是否可用（默认静态探测）。不可用时 bpy 工具返回 BLENDER_UNAVAILABLE；',
            'raster 渲染与纯 JS GLB 导出（export_blender_glb 传 scene）不受影响。', '生产环境无 GPU：不要尝试 WebGPU/GPU 路径（Cycles 走 CPU）。',
        ].join('\n'), }, [KNOWLEDGE_GRAPH_GROUP_ID]: { id: KNOWLEDGE_GRAPH_GROUP_ID,
        title: '知识图谱（DuckDB kg_*）', hints: '用户要做实体关系建模、图谱查询/遍历/最短路径、社区发现/PageRank、批量导入或本体推理时使用',
        toolNames: ['kg_admin', 'kg_query', 'kg_upsert', 'kg_delete', 'kg_traverse', 'kg_path', 'kg_analyze',
            'kg_import', 'kg_define_attr', 'kg_list_attrs', 'kg_delete_attr', 'kg_find', 'kg_vocab', 'kg_lint',
            'kg_merge', 'kg_model', 'kg_compile', 'kg_reason'],
        help: ['知识图谱工具已启用：kg_admin / kg_query / kg_upsert / kg_delete / kg_traverse / kg_path / kg_analyze / kg_import / kg_define_attr / kg_list_attrs / kg_delete_attr / kg_find / kg_vocab / kg_lint / kg_merge / kg_model / kg_compile / kg_reason。', '',
            '先 `read_skill("knowledge-graph")` 取完整建模/校验/推理规范；只经 kg_* 读写工作区 `.duckdb`，禁止直接读写 `.duckdb`/`.wal` 文件。',
            '常用流程：kg_admin status/schema 查看 → kg_vocab 声明类型与关系 → kg_define_attr 声明属性 → kg_upsert/kg_import 写入 → kg_lint {strict:true} 校验；大结果用 outputPath 导出，遍历 depth≤3。',
            '模型推理：kg_model → kg_compile → kg_reason（仅使用 ok:true 的 buildId）。'].join('\n'), }, };
/**
 * 构造按需激活入口工具。
 * @param activate 由 AgentService 注入：执行真正的注册动作并返回 help 文本
 */
export function buildActivateToolGroupDefinition(activate: (group: string) => string): ToolDefinition {
    const groups = Object.keys(LAZY_TOOL_GROUPS);
    return { name: 'activate_tool_group',
        description: `按需启用一组专用工具（默认不加载以节省上下文）。当前可用组：${groups.map((g) => `${g}（${LAZY_TOOL_GROUPS[g].hints}）`).join('；')}。激活后即可在后续步骤调用该组工具。`,
        parameters: { type: 'object', properties: { group: { type: 'string', enum: groups,
                    description: groups.map((g) => `${g} = ${LAZY_TOOL_GROUPS[g].title}：${LAZY_TOOL_GROUPS[g].hints}`).join('；'),
                }, }, required: ['group'], }, execute: async (params: any) => {
            const group = String(params?.group ?? '').trim();
            const meta = LAZY_TOOL_GROUPS[group];
            if (!meta) {
                throw new Error(`未知工具组：${group}。可用：${groups.join('、')}`);
            }
            return activate(group);
        }, };
}
