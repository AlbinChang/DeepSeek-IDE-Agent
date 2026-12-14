import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { createLabel, resolveBindingText } from './scene-runtime';

interface MockContext {
    canvas: HTMLCanvasElement;
    font: string;
    fillStyle: string;
    textBaseline: string;
    textAlign: string;
    measureText: (text: string) => { width: number };
    clearRect: ReturnType<typeof vi.fn>;
    fillText: ReturnType<typeof vi.fn>;
    beginPath: ReturnType<typeof vi.fn>;
    moveTo: ReturnType<typeof vi.fn>;
    lineTo: ReturnType<typeof vi.fn>;
    quadraticCurveTo: ReturnType<typeof vi.fn>;
    closePath: ReturnType<typeof vi.fn>;
    fill: ReturnType<typeof vi.fn>;
}

function textPixels(text: string): number {
    return Array.from(text).reduce((sum, char) => sum + (/[\u3000-\u9fff\uff00-\uffef]/.test(char) ? 64 : 64 * 0.55), 0);
}

function makeContext(canvas: HTMLCanvasElement): MockContext {
    return {
        canvas,
        font: '',
        fillStyle: '',
        textBaseline: '',
        textAlign: '',
        measureText: (text) => ({ width: textPixels(text) }),
        clearRect: vi.fn(),
        fillText: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        quadraticCurveTo: vi.fn(),
        closePath: vi.fn(),
        fill: vi.fn(),
    };
}

describe('3D 文字标签纹理更新', () => {
    const contexts = new WeakMap<HTMLCanvasElement, MockContext>();

    beforeEach(() => {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
            if (kind !== '2d') return null;
            if (!contexts.has(this)) contexts.set(this, makeContext(this));
            return contexts.get(this)! as unknown as CanvasRenderingContext2D;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function materialOf(label: ReturnType<typeof createLabel>): THREE.MeshBasicMaterial {
        return label.mesh.material as THREE.MeshBasicMaterial;
    }

    function contextOf(label: ReturnType<typeof createLabel>): MockContext {
        const texture = materialOf(label).map as THREE.CanvasTexture;
        return contexts.get(texture.image as HTMLCanvasElement)!;
    }

    it('文字变短导致画布变窄时必须重建纹理并释放旧纹理', () => {
        const label = createLabel({ text: '数组 [5, 2, 5, 1, 2, 3] · 先数，再写回', size: 0.6, color: '#f1f5f9' });
        const material = materialOf(label);
        const first = material.map as THREE.CanvasTexture;
        const firstCanvas = first.image as HTMLCanvasElement;
        const firstWidth = firstCanvas.width;
        const disposed = vi.fn();
        first.addEventListener('dispose', disposed);

        label.setText('前缀和 · count[2] = 2 + 1 = 3');

        const second = material.map as THREE.CanvasTexture;
        expect(second).not.toBe(first);
        expect(disposed).toHaveBeenCalledTimes(1);
        expect(firstCanvas.width).toBeLessThan(firstWidth);
        expect(second.image).toBe(firstCanvas);
        expect((label.mesh.geometry as THREE.PlaneGeometry).parameters.width)
            .toBeCloseTo(0.6 * (firstCanvas.width / firstCanvas.height));
        expect(contextOf(label).fillText).toHaveBeenLastCalledWith(
            '前缀和 · count[2] = 2 + 1 = 3',
            firstCanvas.width / 2,
            expect.any(Number),
        );
        label.dispose();
    });

    it('画布尺寸不变时复用纹理，只标脏，不重复分配', () => {
        const label = createLabel({ text: 'AB', size: 0.6, color: '#ffffff' });
        const texture = materialOf(label).map as THREE.CanvasTexture;
        const disposed = vi.fn();
        texture.addEventListener('dispose', disposed);
        const version = texture.version;
        const fills = contextOf(label).fillText.mock.calls.length;

        label.setText('CD');

        expect(materialOf(label).map).toBe(texture);
        expect(texture.version).toBeGreaterThan(version);
        expect(disposed).not.toHaveBeenCalled();
        expect(contextOf(label).fillText.mock.calls.length).toBe(fills + 1);
        label.dispose();
    });

    it('画布尺寸不变时复用平面几何，不逐帧释放/重建顶点缓冲（第 67 轮）', () => {
        const label = createLabel({ text: 'AB', size: 0.6, color: '#ffffff' });
        const geometry = label.mesh.geometry;
        const disposed = vi.fn();
        geometry.addEventListener('dispose', disposed);

        // 同宽同高的换字：宽高比没变，几何必须原地复用
        label.setText('CD');
        expect(label.mesh.geometry).toBe(geometry);
        expect(disposed).not.toHaveBeenCalled();

        // 文字变长 → 画布变宽、宽高比变化 → 必须换几何
        label.setText('ABCDEFGH');
        expect(label.mesh.geometry).not.toBe(geometry);
        expect(disposed).toHaveBeenCalledTimes(1);
        label.dispose();
    });

    it('行数变化导致高度变化时同样重建纹理', () => {
        const label = createLabel({ text: '一行', size: 0.5, color: '#ffffff' });
        const first = materialOf(label).map as THREE.CanvasTexture;
        label.setText('第一行\n第二行');

        const second = materialOf(label).map as THREE.CanvasTexture;
        expect(second).not.toBe(first);
        expect((second.image as HTMLCanvasElement).height).toBeGreaterThan((first.image as HTMLCanvasElement).height - 1);
        expect((label.mesh.geometry as THREE.PlaneGeometry).parameters.height).toBe(0.5);
        label.dispose();
    });

    it('文字变长导致画布变宽时也必须重建纹理（旧存储无法扩容）', () => {
        const label = createLabel({ text: 'AB', size: 0.5, color: '#ffffff' });
        const first = materialOf(label).map as THREE.CanvasTexture;
        const firstCanvas = first.image as HTMLCanvasElement;
        const oldWidth = firstCanvas.width;
        const disposed = vi.fn();
        first.addEventListener('dispose', disposed);

        label.setText('数组 [5, 2, 5, 1, 2, 3] · 先数，再写回');

        const second = materialOf(label).map as THREE.CanvasTexture;
        expect(second).not.toBe(first);
        expect(disposed).toHaveBeenCalledTimes(1);
        expect(firstCanvas.width).toBeGreaterThan(oldWidth);
        expect((label.mesh.geometry as THREE.PlaneGeometry).parameters.width)
            .toBeCloseTo(0.5 * (firstCanvas.width / firstCanvas.height));
        label.dispose();
    });

    it('相同文本不重复绘制，dispose 释放当前纹理', () => {
        const label = createLabel({ text: '不变', size: 0.5, color: '#ffffff' });
        const texture = materialOf(label).map as THREE.CanvasTexture;
        const disposed = vi.fn();
        texture.addEventListener('dispose', disposed);
        const fills = contextOf(label).fillText.mock.calls.length;

        label.setText('不变');
        expect(contextOf(label).fillText.mock.calls.length).toBe(fills);

        label.dispose();
        expect(disposed).toHaveBeenCalledTimes(1);
    });
});

describe('3D 文字轨道的时间可逆性', () => {
    const textTrack = {
        property: 'text',
        keys: [
            { time: 1.3, value: '① 找最大值' },
            { time: 25.67, value: '✓ 排好了' },
        ],
    };

    it('轨道生效前回到基准文字（不被后续采样残留污染）', () => {
        expect(resolveBindingText('① 找最大值', [textTrack], 0)).toBe('① 找最大值');
        expect(resolveBindingText('① 找最大值', [textTrack], 29.07)).toBe('✓ 排好了');
        expect(resolveBindingText('① 找最大值', [textTrack], 0)).toBe('① 找最大值');
    });

    it('在关键帧之间可反复前进/后退得到同一结果', () => {
        const base = 'base';
        const at10 = resolveBindingText(base, [textTrack], 10);
        const at26 = resolveBindingText(base, [textTrack], 26);
        expect(at10).toBe('① 找最大值');
        expect(at26).toBe('✓ 排好了');
        expect(resolveBindingText(base, [textTrack], 10)).toBe(at10);
        expect(resolveBindingText(base, [textTrack], 26)).toBe(at26);
    });

    it('忽略非文本轨道', () => {
        const positionTrack = { property: 'position.x', keys: [{ time: 0, value: 5 }] };
        expect(resolveBindingText('base', [textTrack, positionTrack], 0)).toBe('base');
    });
});
