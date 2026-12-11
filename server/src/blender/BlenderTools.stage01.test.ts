import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BlenderTools } from '@/tools/BlenderTools.js';
import { BlenderProcessClient } from '@/blender/BlenderProcessClient.js';
import { BLENDER_ERROR_CODES } from '@/blender/blenderProtocol.js';

/**
 * 阶段 0 / 阶段 1 的工具层行为：
 * - info 默认静态（不启动 Python）
 * - export 传 scene 走纯 JS（不启动 Python）
 * - render engine=raster 走光栅（不启动 Python），未指定 engine 仍走 Cycles
 *
 * 用 spyOn prototype 断言“没有走 Python 通路”，不依赖本机是否装了 bpy。
 */
const tools = new Map(BlenderTools.getDefinitions().map((definition) => [definition.name, definition]));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blender-stage01-'));

describe('BlenderTools 阶段 0/1', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    afterAll(() => {
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    it('get_blender_info 默认走静态探测，不启动 Python', async () => {
        const infoSpy = vi.spyOn(BlenderProcessClient.prototype, 'info');
        const result = await tools.get('get_blender_info')!.execute({}, { workspaceRoot: workDir });
        expect(infoSpy).not.toHaveBeenCalled();
        if (result.ok) {
            expect(result.source).toBe('static');
            expect(result.runtimeStarted).toBe(false);
            expect(result.capabilitiesSource).toBe('static');
            expect(result.bpyVersion).toBeTruthy();
        } else {
            // 本机未装 venv 时应有结构化降级而不是抛异常
            expect(result.error).toMatchObject({ code: BLENDER_ERROR_CODES.unavailable });
            expect(String(result.error.message)).toContain('setup-blender-venv.ps1');
        }
    });

    it('get_blender_info 传 runtime=true 时改走运行态查询', async () => {
        const infoSpy = vi.spyOn(BlenderProcessClient.prototype, 'info').mockResolvedValue({ bpyVersion: '5.2.2', pid: 1 } as any);
        const result = await tools.get('get_blender_info')!.execute({ runtime: true }, { workspaceRoot: workDir });
        expect(infoSpy).toHaveBeenCalledTimes(1);
        expect(result.ok).toBe(true);
        expect(result.source).toBe('runtime');
        expect(result.runtimeStarted).toBe(true);
    });

    it('export_blender_glb 传 scene 时走纯 JS，不调用 bpy', async () => {
        const exportSpy = vi.spyOn(BlenderProcessClient.prototype, 'exportGlb');
        const result = await tools.get('export_blender_glb')!.execute(
            { output: 'exports/js-cube.glb', scene: { objects: [{ type: 'cube' }] } },
            { workspaceRoot: workDir },
        );
        expect(exportSpy).not.toHaveBeenCalled();
        expect(result.ok).toBe(true);
        expect(result.source).toBe('js');
        expect(result.triangles).toBe(12);
        expect(result.objects).toBe(1);
        expect(fs.existsSync(path.join(workDir, 'exports', 'js-cube.glb'))).toBe(true);
    });

    it('export_blender_glb 的 scene 为空时报 invalidRequest 而不是产出空文件', async () => {
        const result = await tools.get('export_blender_glb')!.execute(
            { output: 'exports/empty.glb', scene: { objects: [{ type: 'monkey' }] } },
            { workspaceRoot: workDir },
        );
        expect(result.ok).toBe(false);
        expect(result.error).toMatchObject({ code: BLENDER_ERROR_CODES.invalidRequest });
        expect(fs.existsSync(path.join(workDir, 'exports', 'empty.glb'))).toBe(false);
    });

    it('export_blender_glb 未传 scene 时仍走 bpy 通路', async () => {
        const exportSpy = vi.spyOn(BlenderProcessClient.prototype, 'exportGlb').mockResolvedValue({
            outputPath: path.join(workDir, 'exports', 'bpy.glb'),
            bytes: 10, triangles: 12, meshes: 1, objects: 1,
            bbox: { min: [0, 0, 0], max: [1, 1, 1] }, durationMs: 1,
        } as any);
        const result = await tools.get('export_blender_glb')!.execute(
            { output: 'exports/bpy.glb' },
            { workspaceRoot: workDir },
        );
        expect(exportSpy).toHaveBeenCalledTimes(1);
        expect(result.ok).toBe(true);
    });

    it('render_blender_scene 的 engine=raster 不启动 Python 并写出 PNG', async () => {
        const renderSpy = vi.spyOn(BlenderProcessClient.prototype, 'render');
        const result = await tools.get('render_blender_scene')!.execute(
            { output: 'renders/raster.png', width: 64, height: 64, engine: 'raster', scene: { objects: [{ type: 'cube' }] } },
            { workspaceRoot: workDir },
        );
        expect(renderSpy).not.toHaveBeenCalled();
        expect(result.ok).toBe(true);
        expect(result.engine).toBe('RASTER');
        expect(result.bytes).toBeGreaterThan(0);
        expect(fs.existsSync(path.join(workDir, 'renders', 'raster.png'))).toBe(true);
    }, 180_000);

    it('engine=raster 缺 scene 时明确报错（读不到 Python 进程内场景）', async () => {
        const result = await tools.get('render_blender_scene')!.execute(
            { output: 'renders/no-scene.png', engine: 'raster' },
            { workspaceRoot: workDir },
        );
        expect(result.ok).toBe(false);
        expect(result.error).toMatchObject({ code: BLENDER_ERROR_CODES.invalidRequest });
        expect(String(result.error.message)).toContain('engine=raster 需要传 scene');
    });

    it('engine=raster 遇到 monkey 时报 invalidRequest 并提示改用 cycles', async () => {
        const result = await tools.get('render_blender_scene')!.execute(
            { output: 'renders/monkey.png', engine: 'raster', scene: { objects: [{ type: 'monkey' }] } },
            { workspaceRoot: workDir },
        );
        expect(result.ok).toBe(false);
        expect(result.error).toMatchObject({ code: BLENDER_ERROR_CODES.invalidRequest });
        expect(String(result.error.message)).toContain('engine=cycles');
    });

    it('未指定 engine 时默认仍走 Cycles（向后兼容）', async () => {
        const renderSpy = vi.spyOn(BlenderProcessClient.prototype, 'render').mockRejectedValue(new Error('cycles-stub'));
        const result = await tools.get('render_blender_scene')!.execute(
            { output: 'renders/cycles.png', scene: { objects: [{ type: 'cube' }] } },
            { workspaceRoot: workDir },
        );
        expect(renderSpy).toHaveBeenCalledTimes(1);
        expect(result.ok).toBe(false);
        expect(result.error.code).toBe(BLENDER_ERROR_CODES.error);
    });
});