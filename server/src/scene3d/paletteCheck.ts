/**
 * 3D 场景配色审美检查（可判定规则，不做主观打分）。
 *
 * 与 SVG 侧的区别：SVG 有"面积"，3D 没有，所以这里用**语义关系**做判据：
 *   - 背景 ↔ 主体材质（对比太低 → 主体糊进背景，看不见轮廓）
 *   - 物体 ↔ 物体（双高饱和近互补 → 视觉抖动）
 *   - 全场景高饱和色相数量（过多 → 没有主色，杂乱）
 *   - 光源 ↔ 物体（同色光打同类材质 → 吃掉明暗层次，物体变平）
 *
 * 刻意保守（沿用 SVG 侧的「宁漏不误报」）：
 *   - 只统计**显式写了** material.color / lights[].color / background 的对象；
 *     没写就是默认白，不算用户配色，一律不判；
 *   - particles / beam / graph / text / line / group 属点缀或非实体，不参与撞色；
 *   - scale 三轴都 < 0.15 的小装饰不参与撞色（避免把点缀当主体）；
 *   - 高饱和门槛 S≥70%、L 25~75，色相距离 ≥150° 才判撞色。
 */
import {
    contrastRatio,
    hueDistance,
    parseCssColor,
    rgbToHsl,
    toHex,
    type HslColor,
    type RgbColor,
} from '@/services/SvgCheckService.js';
import type { Scene3dIssue } from './spec.js';

/** 点缀/非实体类型：有颜色但不代表"主体配色" */
const NON_SOLID_TYPES = new Set(['particles', 'beam', 'graph', 'text', 'line', 'group']);

/** 高饱和门槛与面积无关，按饱和度/明度筛 */
const HIGH_SATURATION = 70;
const MIN_SMALL_SCALE = 0.15;

interface SolidColor {
    path: string;
    label: string;
    rgb: RgbColor;
    hsl: HslColor;
    hex: string;
    isSmall: boolean;
}

function isSmallObject(object: Record<string, any>): boolean {
    const scale = object.scale;
    // 不写 scale 视为正常尺寸（生成式 spec 常省略），只有明确写小才排除
    if (!Array.isArray(scale) || scale.length !== 3) return false;
    const values = scale.map(Number);
    return values.every((value) => Number.isFinite(value) && Math.abs(value) < MIN_SMALL_SCALE);
}

function labelOf(object: Record<string, any>, index: number): string {
    const type = typeof object.type === 'string' ? object.type : 'object';
    const name = typeof object.name === 'string' && object.name.trim() ? object.name.trim() : '';
    return name ? `${type}#${name}` : `${type}#${index}`;
}

/**
 * 分析 3D 场景 spec 的配色。
 * 返回的 issue 全部是 warning：配色问题不该阻断渲染（渲染出来再改成本更低），
 * 但必须明确告诉模型"哪几组颜色互斥、为什么、怎么改"。
 */
export function analyzeScene3dPalette(spec: Record<string, any>): Scene3dIssue[] {
    const issues: Scene3dIssue[] = [];
    const objects = Array.isArray(spec?.objects) ? spec.objects : [];

    const solids: SolidColor[] = [];
    // 场景里大量物体复用同一颜色（如 #4f9cff）：缓存解析/HSL/hex 结果，避免重复计算。
    const colorCache = new Map<string, { rgb: RgbColor; hsl: HslColor; hex: string } | null>();
    const resolveColor = (raw: string) => {
        if (colorCache.has(raw)) return colorCache.get(raw) ?? null;
        const rgb = parseCssColor(raw);
        const resolved = rgb ? { rgb, hsl: rgbToHsl(rgb), hex: toHex(rgb) } : null;
        colorCache.set(raw, resolved);
        return resolved;
    };
    objects.forEach((object: unknown, index: number) => {
        if (!object || typeof object !== 'object') return;
        const record = object as Record<string, any>;
        const type = typeof record.type === 'string' ? record.type : '';
        if (NON_SOLID_TYPES.has(type)) return;
        const material = record.material;
        if (!material || typeof material !== 'object') return;
        const raw = typeof material.color === 'string' ? material.color : undefined;
        if (!raw) return;
        const resolved = resolveColor(raw);
        if (!resolved) return;
        solids.push({
            path: `objects[${index}].material.color`,
            label: labelOf(record, index),
            rgb: resolved.rgb,
            hsl: resolved.hsl,
            hex: resolved.hex,
            isSmall: isSmallObject(record),
        });
    });

    const mainSolids = solids.filter((item) => !item.isSmall);

    // 1) 主体糊进背景
    const backgroundRaw = typeof spec?.background === 'string' ? spec.background : undefined;
    const background = backgroundRaw ? parseCssColor(backgroundRaw) : null;
    if (background && mainSolids.length > 0) {
        // 3D 没有面积权重：用「出现次数最多的材质色」作为主体色更稳
        const counts = new Map<string, { entry: SolidColor; count: number }>();
        for (const item of mainSolids) {
            const hit = counts.get(item.hex);
            if (hit) hit.count += 1;
            else counts.set(item.hex, { entry: item, count: 1 });
        }
        const dominant = Array.from(counts.values()).sort((left, right) => right.count - left.count)[0].entry;
        const ratio = contrastRatio(dominant.rgb, background);
        if (ratio < 1.25) {
            issues.push({
                severity: 'warning',
                path: 'background',
                message: `主体与背景几乎同色：背景 ${toHex(background)} 与 ${dominant.hex}（${dominant.label}）对比仅 ${ratio.toFixed(2)}:1，主体会"糊进"背景，渲染后看不出轮廓。`,
                fix: '把背景调亮或调暗到与主体对比 ≥1.5:1（深色场景用更深的底、浅色主体用更浅的底），或给主体加环境光/描边来分离。',
            });
        }
    }

    // 2) 高饱和近互补撞色
    const saturated = mainSolids.filter((item) => item.hsl.s >= HIGH_SATURATION
        && item.hsl.l >= 25 && item.hsl.l <= 75);
    const clashes: Array<{ a: SolidColor; b: SolidColor; dist: number }> = [];
    for (let i = 0; i < saturated.length; i += 1) {
        for (let j = i + 1; j < saturated.length; j += 1) {
            const a = saturated[i];
            const b = saturated[j];
            if (a.hex === b.hex) continue;
            const dist = hueDistance(a.hsl.h, b.hsl.h);
            if (dist < 150) continue;
            clashes.push({ a, b, dist });
        }
    }
    clashes.sort((left, right) => right.dist - left.dist);
    for (const clash of clashes.slice(0, 3)) {
        issues.push({
            severity: 'warning',
            path: clash.a.path,
            message: `配色互斥：${clash.a.hex}（${clash.a.label}）与 ${clash.b.hex}（${clash.b.label}）色相相距 ${Math.round(clash.dist)}°，属近互补高饱和撞色，同场景大面积物体并置会视觉抖动。`,
            fix: '保留一个主色，另一物体降饱和到 40% 以下或换成同色系深浅；需要区分时用明度差与粗糙度，而不是高饱和撞色。',
        });
    }

    // 3) 高饱和色相过多（没有主色）
    if (saturated.length > 0) {
        const buckets = new Set(saturated.map((item) => Math.round(item.hsl.h / 30) % 12));
        if (buckets.size >= 6) {
            issues.push({
                severity: 'warning',
                path: 'objects',
                message: `高饱和色相多达 ${buckets.size} 种（${saturated.slice(0, 6).map((item) => item.hex).join('、')} 等），场景没有主色，观感杂乱。`,
                fix: '收敛成 1 个主色 + 1 个辅助色，其余物体用同色系明度阶或中性灰表达层级。',
            });
        }
    }

    // 4) 光源与主体同色（同色光吃掉明暗层次）
    const lights = Array.isArray(spec?.lights) ? spec.lights : [];
    for (let index = 0; index < lights.length; index += 1) {
        const light = lights[index];
        if (!light || typeof light !== 'object') continue;
        const raw = typeof (light as Record<string, any>).color === 'string'
            ? (light as Record<string, any>).color
            : undefined;
        if (!raw) continue;
        const lightRgb = parseCssColor(raw);
        if (!lightRgb) continue;
        const lightHsl = rgbToHsl(lightRgb);
        // 近白光（S 低）是通用主光，不判
        if (lightHsl.s < 25) continue;
        for (const solid of mainSolids) {
            const dist = hueDistance(lightHsl.h, solid.hsl.h);
            const ratio = contrastRatio(lightRgb, solid.rgb);
            if (dist > 8 || ratio > 1.2) continue;
            issues.push({
                severity: 'warning',
                path: `lights[${index}].color`,
                message: `灯光与物体同色：lights[${index}].color ${toHex(lightRgb)} 与 ${solid.hex}（${solid.label}）色相仅差 ${Math.round(dist)}°，同色光打在同类材质上会吃掉明暗层次，物体显得平。`,
                fix: '让光色与物体色错开：暖光（#ffd9a0）配冷色物体、冷光（#cfe4ff）配暖色物体；或白色主光 + 彩色补光。',
            });
            break;
        }
    }

    return issues;
}