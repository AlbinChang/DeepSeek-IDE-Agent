import { describe, expect, it } from 'vitest';
import { buildGlbFromObjects } from '@/blender/glbBuilder.js';
/**
 * 阶段 0：纯 JS glb 导出。这里不比对 bpy 的输出字节（两者 writer 不同），
 * 而是校验 GLB 容器结构合法、几何统计与 bpy_worker 的图元参数一致。
 */
describe('glbBuilder（纯 JS glb 导出）', () => { const parseGlb = (glb: Buffer) => { const magic = glb.readUInt32LE(0);
        const version = glb.readUInt32LE(4);
        const total = glb.readUInt32LE(8);
        const jsonLength = glb.readUInt32LE(12);
        const jsonType = glb.readUInt32LE(16);
        const json = JSON.parse(glb.subarray(20, 20 + jsonLength).toString('utf8'));
        const binOffset = 20 + jsonLength;
        const binLength = glb.readUInt32LE(binOffset);
        const binType = glb.readUInt32LE(binOffset + 4);
        return { magic, version, total, jsonLength, jsonType, json, binLength, binType, actual: glb.length };
    };
    it('生成结构合法的 GLB 容器（magic/version/chunk 类型/长度自洽）', () => { const built = buildGlbFromObjects([{ type: 'cube' }]);
        const parsed = parseGlb(built.glb);
        expect(parsed.magic).toBe(0x46546c67);
        expect(parsed.version).toBe(2);
        expect(parsed.total).toBe(parsed.actual);
        expect(parsed.jsonLength % 4).toBe(0);
        expect(parsed.jsonType).toBe(0x4e4f534a);
        expect(parsed.binType).toBe(0x004e4942);
        expect(parsed.binLength % 4).toBe(0);
        expect(parsed.json.asset.version).toBe('2.0');
        expect(parsed.json.scenes).toHaveLength(1);
        expect(parsed.json.nodes).toHaveLength(1);
        expect(parsed.json.meshes[0].primitives[0].attributes.POSITION).toBeTypeOf('number');
        expect(parsed.json.accessors).toHaveLength(3);
        expect(parsed.json.bufferViews).toHaveLength(3);
        // POSITION accessor 必须带 min/max（glTF 规范要求）
        expect(parsed.json.accessors[0].min).toHaveLength(3);
        expect(parsed.json.accessors[0].max).toHaveLength(3);
    });
    it('cube 的三角形数与包围盒与 Blender 默认 size=1 一致', () => { const built = buildGlbFromObjects([{ type: 'cube' }]);
        expect(built.triangles).toBe(12);
        expect(built.objects).toBe(1);
        expect(built.meshes).toBe(1);
        expect(built.bbox.min).toEqual([-0.5, -0.5, -0.5]);
        expect(built.bbox.max).toEqual([0.5, 0.5, 0.5]);
    });
    it('位置偏移只烘焙进顶点，node 不得再挂一次变换', () => { const built = buildGlbFromObjects([{ type: 'cube', location: [1, 2, 3] }]);
        expect(built.bbox.min).toEqual([0.5, 1.5, 2.5]);
        expect(built.bbox.max).toEqual([1.5, 2.5, 3.5]);
        const parsed = parseGlb(built.glb);
        // 顶点已经是世界坐标；node 再写 translation 会让导入后的位置翻倍。
        expect(parsed.json.nodes[0].translation).toBeUndefined();
        expect(parsed.json.nodes[0].rotation).toBeUndefined();
        expect(parsed.json.nodes[0].scale).toBeUndefined();
    });
    it('sphere 三角形数与 bpy 的 32x16 分段一致（1024）', () => { const built = buildGlbFromObjects([{ type: 'sphere' }]);
        expect(built.triangles).toBe(32 * 16 * 2);
    });
    it('多对象累加三角形数并各自生成 node/mesh', () => { const built = buildGlbFromObjects([{ type: 'cube' }, { type: 'plane' }]);
        expect(built.objects).toBe(2);
        expect(built.meshes).toBe(2);
        expect(built.triangles).toBe(12 + 2);
        const parsed = parseGlb(built.glb);
        expect(parsed.json.scenes[0].nodes).toEqual([0, 1]);
    });
    it('不支持的图元被跳过并记录，不抛异常', () => {
        const built = buildGlbFromObjects([{ type: 'monkey', name: 'Suzanne' }, { type: 'cube' }]);
        expect(built.objects).toBe(1);
        expect(built.skipped).toEqual(['Suzanne(monkey)']);
        expect(built.triangles).toBe(12);
    });
    it('空场景返回 0 对象、包围盒归零', () => { const built = buildGlbFromObjects([]);
        expect(built.objects).toBe(0);
        expect(built.triangles).toBe(0);
        expect(built.bbox.min).toEqual([0, 0, 0]);
        expect(built.bbox.max).toEqual([0, 0, 0]);
    });
    it('材质因子按传入值写入并做 0..1 截断', () => {
        const built = buildGlbFromObjects([{ type: 'cube', color: [1, 0.5, 0], metallic: 2, roughness: -1 }]);
        const parsed = parseGlb(built.glb);
        const material = parsed.json.materials[0].pbrMetallicRoughness;
        expect(material.baseColorFactor).toEqual([1, 0.5, 0, 1]);
        expect(material.metallicFactor).toBe(1);
        expect(material.roughnessFactor).toBe(0);
    });
    it('非法材质数值不产生 null/NaN（JSON.stringify 会把 NaN 变成 null 导致 GLB 被拒收）', () => {
        const built = buildGlbFromObjects([{ type: 'cube', color: [Number.NaN, Number.POSITIVE_INFINITY, 0.5],
            metallic: Number.NaN, roughness: Number.POSITIVE_INFINITY, emission: [1, 0, 0],
            emissionStrength: Number.NaN, }]);
        const parsed = parseGlb(built.glb);
        const material = parsed.json.materials[0];
        expect(JSON.stringify(parsed.json)).not.toContain('null');
        expect(material.pbrMetallicRoughness.baseColorFactor).toEqual([0.8, 0.8, 0.5, 1]);
        expect(material.pbrMetallicRoughness.metallicFactor).toBe(0);
        expect(material.pbrMetallicRoughness.roughnessFactor).toBe(0.5);
        expect(material.emissiveFactor).toEqual([1, 0, 0]);
    });
});
