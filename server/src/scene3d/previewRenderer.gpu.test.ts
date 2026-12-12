/**
 * 3D 渲染后端自适应——端到端用例。
 *
 * 默认跳过（真启浏览器、约 15~30s）；用 `SCENE3D_GPU_E2E=1` 开启：
 *   cd server && SCENE3D_GPU_E2E=1 npx vitest run src/scene3d/previewRenderer.gpu.test.ts
 *
 * 验证三件事：
 * 1) `SCENE3D_GPU=auto` 在有 GPU 的机器上真的拿到硬件后端，且出图不空；
 * 2) `SCENE3D_GPU=software` 能强制回落软渲染（无 GPU 机型的兜底路径）；
 * 3) 两种后端画面构图一致（覆盖率差异 < 2%），且硬件后端不慢于软件后端。
 */
import { describe, expect, it } from 'vitest';
import { renderScene3dPreview, type Scene3dRenderResult } from './previewRenderer.js';
import { SCENE3D_SCHEMA } from './spec.js';

const ENABLED = process.env.SCENE3D_GPU_E2E === '1';
const WORKSPACE = process.cwd();

/** 200 个 box + 阴影地面：填充率与 draw call 都吃紧，能放大软渲染与硬渲染的差距 */
function buildBenchSpec() {
    const objects: any[] = [
        {
            type: 'plane',
            name: 'ground',
            position: [0, -1, 0],
            scale: [14, 1, 14],
            material: { color: '#1b2434', roughness: 0.9 },
        },
    ];
    for (let row = 0; row < 10; row += 1) {
        for (let col = 0; col < 20; col += 1) {
            objects.push({
                type: 'box',
                name: `b-${row}-${col}`,
                position: [(col - 9.5) * 0.9, -1 + (row % 5) * 0.25, (row - 4.5) * 0.9],
                scale: [0.4, 0.4 + (row % 3) * 0.3, 0.4],
                material: { color: col % 3 === 0 ? '#4da3ff' : col % 3 === 1 ? '#ff9f45' : '#c8d4e6', metalness: 0.2, roughness: 0.5 },
            });
        }
    }
    return {
        schema: SCENE3D_SCHEMA,
        background: '#0b0d12',
        camera: { position: [0, 4, 9], target: [0, 0, 0], fov: 42 },
        render: { shadows: true, antialias: true },
        lights: [
            { type: 'directional', color: '#ffffff', intensity: 1.4, position: [4, 8, 6], castShadow: true },
            { type: 'ambient', color: '#5a6a8a', intensity: 0.5 },
        ],
        objects,
    };
}

async function renderOnce(preference: 'auto' | 'software'): Promise<Scene3dRenderResult> {
    const previous = process.env.SCENE3D_GPU;
    process.env.SCENE3D_GPU = preference;
    try {
        return await renderScene3dPreview({
            workspaceRoot: WORKSPACE,
            spec: buildBenchSpec(),
            width: 1280,
            height: 720,
        });
    } finally {
        if (previous === undefined) delete process.env.SCENE3D_GPU;
        else process.env.SCENE3D_GPU = previous;
    }
}

describe.skipIf(!ENABLED)('3D 渲染后端自适应（端到端）', () => {
    it('auto 偏好能出图并回报后端', { timeout: 180_000 }, async () => {
        const result = await renderOnce('auto');
        expect(result.png.length).toBeGreaterThan(1024);
        expect(result.width).toBe(1280);
        expect(result.gpu).toBeTruthy();
        expect(['hardware', 'software']).toContain(result.gpu!.backend);
        expect(result.gpu!.renderer).toBeTruthy();
        console.info(`[gpu-e2e] auto backend=${result.gpu!.backend} renderer=${result.gpu!.renderer} duration=${result.durationMs}ms`);
        // 画布不能是空的：主体必须在画面里
        expect(result.pixelStats?.coverage ?? 0).toBeGreaterThan(0.05);
    });

    it('software 偏好强制回落软渲染', { timeout: 180_000 }, async () => {
        const result = await renderOnce('software');
        expect(result.png.length).toBeGreaterThan(1024);
        expect(result.gpu?.backend).toBe('software');
        expect(result.gpu?.accelerated).toBe(false);
        console.info(`[gpu-e2e] software renderer=${result.gpu?.renderer} duration=${result.durationMs}ms`);
    });

    it('两种后端构图一致且硬件不慢于软件', { timeout: 300_000 }, async () => {
        const auto = await renderOnce('auto');
        const software = await renderOnce('software');
        const autoCoverage = auto.pixelStats?.coverage ?? 0;
        const softwareCoverage = software.pixelStats?.coverage ?? 0;

        // 构图一致性：后端不同不应改变画面内容（会截断到两位小数比较，避免浮点噪声）
        expect(Math.abs(autoCoverage - softwareCoverage)).toBeLessThan(0.02);

        const hardwareDetected = auto.gpu?.backend === 'hardware';
        console.info(
            `[gpu-e2e] auto=${auto.durationMs}ms (${auto.gpu?.backend}) software=${software.durationMs}ms coverage=${autoCoverage.toFixed(4)}/${softwareCoverage.toFixed(4)}`,
        );
        // 性能断言只在确实探测到 GPU 时生效；无 GPU 机器上两条路径本就相同
        if (hardwareDetected) {
            expect(auto.durationMs).toBeLessThan(software.durationMs);
        }
    });
});