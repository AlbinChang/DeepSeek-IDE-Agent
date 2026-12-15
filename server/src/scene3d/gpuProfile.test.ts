import { describe, expect, it } from 'vitest';
import { classifyScene3dRenderer, describeScene3dGpu, planScene3dLaunch, readScene3dGpuPreference, } from './gpuProfile.js';
// 真实实测字符串（2026-12-12，RTX 3080 Laptop + Intel Iris Xe）
const HARDWARE_INTEL = 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x000046A6) Direct3D11 vs_5_0 ps_5_0, D3D11)';
const HARDWARE_NVIDIA = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Laptop GPU Direct3D11 vs_5_0 ps_5_0, D3D11)';
const SOFTWARE_SWIFTSHADER = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
const SOFTWARE_BASIC = 'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)';
describe('classifyScene3dRenderer 后端判定', () => { it('识别真实独显为硬件加速', () => {
        const report = classifyScene3dRenderer({ vendor: 'Google Inc. (NVIDIA)', renderer: HARDWARE_NVIDIA, webgl2: true });
        expect(report.backend).toBe('hardware');
        expect(report.accelerated).toBe(true);
        expect(report.renderer).toContain('RTX 3080');
    });
    it('识别核显（Iris Xe + D3D11）为硬件加速', () => {
        const report = classifyScene3dRenderer({ vendor: 'Google Inc. (Intel)', renderer: HARDWARE_INTEL, webgl2: true });
        expect(report.backend).toBe('hardware');
        expect(report.accelerated).toBe(true);
    });
    // 顺序陷阱：SwiftShader 的 ANGLE 字符串里同时含 "Vulkan"，必须先判软件
    it('SwiftShader 字符串含 Vulkan 也必须判为软件渲染', () => {
        const report = classifyScene3dRenderer({ vendor: 'Google Inc. (Google)', renderer: SOFTWARE_SWIFTSHADER, webgl2: true });
        expect(report.backend).toBe('software');
        expect(report.accelerated).toBe(false);
        expect(report.reason).toMatch(/swiftshader/i);
    });
    it('Microsoft Basic Render Driver 判为软件渲染', () => {
        expect(classifyScene3dRenderer({ renderer: SOFTWARE_BASIC, webgl2: true }).backend).toBe('software');
    });
    it('llvmpipe（Mesa 软件光栅）判为软件渲染', () => {
        expect(classifyScene3dRenderer({ renderer: 'llvmpipe (LLVM 15.0.7, 256 bits)', webgl2: true }).backend).toBe('software');
    });
    it('WebGL1/2 都不可用时判为 unavailable 且不宣称加速', () => {
        const report = classifyScene3dRenderer({ webgl2: false, webgl1: false, vendor: null, renderer: null });
        expect(report.backend).toBe('unavailable');
        expect(report.accelerated).toBe(false);
    });
    it('只有 WebGL1 可用不算 unavailable', () => {
        const report = classifyScene3dRenderer({ webgl2: false, webgl1: true, renderer: HARDWARE_INTEL });
        expect(report.backend).toBe('hardware');
    });
    it('拿不到标识串时保守按软件渲染处理', () => {
        const report = classifyScene3dRenderer({ webgl2: true, vendor: null, renderer: null });
        expect(report.backend).toBe('software');
        expect(report.accelerated).toBe(false);
        expect(report.reason).toMatch(/拿不到/);
    });
    it('未识别标识串也保守按软件渲染，不谎报加速', () => {
        const report = classifyScene3dRenderer({ renderer: 'Some Unknown Adapter v9', webgl2: true });
        expect(report.backend).toBe('software');
        expect(report.reason).toMatch(/未识别/);
    });
});
describe('readScene3dGpuPreference 环境变量解析', () => { it('默认 auto，非法值也回落 auto', () => {
        expect(readScene3dGpuPreference(undefined)).toBe('auto');
        expect(readScene3dGpuPreference('')).toBe('auto');
        expect(readScene3dGpuPreference('whatever')).toBe('auto');
    });
    it('识别软件/硬件别名且不区分大小写', () => { for (const raw of ['software', 'CPU', 'off', '0', 'false']) {
            expect(readScene3dGpuPreference(raw)).toBe('software');
        }
        for (const raw of ['hardware', 'GPU', 'on', '1', 'true']) {
            expect(readScene3dGpuPreference(raw)).toBe('hardware');
        }
    });
});
describe('planScene3dLaunch 启动策略', () => { it('默认 auto 使用完整 Chromium 且不强制软件渲染', () => {
        const plan = planScene3dLaunch({ preference: 'auto' });
        expect(plan.channel).toBe('chromium');
        expect(plan.attemptHardware).toBe(true);
        expect(plan.args).not.toContain('--use-angle=swiftshader');
        // 保留 SwiftShader 许可：真没 GPU 时 Chromium 自己落回软渲染，而不是 WebGL 直接失败
        expect(plan.args).toContain('--enable-unsafe-swiftshader');
        // 颜色配置必须固定，避免两次渲染截图色差
        expect(plan.args).toContain('--force-color-profile=srgb');
        // 双显卡机器优先独显，并避免后台页限频拖慢长动画导出
        expect(plan.args).toContain('--force_high_performance_gpu');
        expect(plan.args).toContain('--disable-background-timer-throttling');
    });
    it('software 偏好保留历史软件路径（强制 ANGLE SwiftShader）', () => { const plan = planScene3dLaunch({ preference: 'software' });
        expect(plan.attemptHardware).toBe(false);
        expect(plan.channel).toBeNull();
        expect(plan.args).toContain('--use-angle=swiftshader');
        expect(plan.args).toContain('--enable-unsafe-swiftshader');
    });
    it('显式配置的 channel 优先于默认 chromium', () => {
        const plan = planScene3dLaunch({ preference: 'auto', configuredChannel: 'msedge' });
        expect(plan.channel).toBe('msedge');
        expect(plan.attemptHardware).toBe(true);
    });
    it('上次探测到软件渲染不做负缓存：仍尝试硬件并解释上次结果', () => { const plan = planScene3dLaunch({ preference: 'auto',
            probed: classifyScene3dRenderer({ renderer: SOFTWARE_SWIFTSHADER, webgl2: true }), });
        expect(plan.channel).toBe('chromium');
        expect(plan.attemptHardware).toBe(true);
        expect(plan.note).toContain('上次探测');
    });
    it('hardware 偏好也不移除 SwiftShader 许可（无 GPU 机型仍要能出图）', () => {
        const plan = planScene3dLaunch({ preference: 'hardware' });
        expect(plan.args).toContain('--enable-unsafe-swiftshader');
    });
});
describe('describeScene3dGpu 文案', () => { it('区分硬件、软件、不可用与未探测', () => {
        expect(describeScene3dGpu(classifyScene3dRenderer({ renderer: HARDWARE_INTEL, webgl2: true }))).toContain('硬件加速');
        expect(describeScene3dGpu(classifyScene3dRenderer({ renderer: SOFTWARE_SWIFTSHADER, webgl2: true }))).toContain('CPU 软件渲染');
        expect(describeScene3dGpu(classifyScene3dRenderer({ webgl2: false, webgl1: false }))).toContain('无可用 WebGL');
        expect(describeScene3dGpu(null)).toContain('未探测');
    });
});
