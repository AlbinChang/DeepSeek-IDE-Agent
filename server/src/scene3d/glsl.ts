/**
 * GLSL 着色器静态分析：不依赖 WebGL 就能在写盘/渲染前发现大多数编译与链接错误。
 *
 * 运行时使用 three.js ShaderMaterial（GLSL ES 1.00 风格，three 自动转换为 WebGL2），
 * 因此这里按同一约定校验：不写 #version，顶点写 gl_Position，片元写 gl_FragColor。
 * 同时校验 uniform 声明、varying 跨阶段一致性、scene3d material.shader 引用与默认 uniform 类型。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { PathUtils } from '@/utils/PathUtils.js';
export type GlslStage = 'vertex' | 'fragment';
export interface GlslIssue {
    severity: 'error' | 'warning';
    code: string;
    line?: number;
    message: string;
    fix?: string;
}
export interface GlslDeclaration {
    name: string;
    type: string;
    arrayLength?: number;
    line: number;
}
export interface GlslParsedDeclaration extends GlslDeclaration {
    qualifier: 'uniform' | 'varying' | 'attribute';
}
export interface GlslAnalysis {
    stage: GlslStage;
    ok: boolean;
    errors: GlslIssue[];
    warnings: GlslIssue[];
    stats: { lines: number;
        bytes: number;
        uniforms: GlslDeclaration[];
        varyings: GlslDeclaration[];
        attributes: GlslDeclaration[];
        samplers: string[];
        hasMain: boolean;
        usesTime: boolean;
        usesResolution: boolean;
    };
}
export const GLSL_MAX_BYTES = 256 * 1024;
/** 运行时自动维护的 uniform（作者声明后即可直接使用，不需要在 material.shader.uniforms 传值） */
export const GLSL_MANAGED_UNIFORMS: Readonly<Record<string, string>> = Object.freeze({ uTime: 'float',
    uResolution: 'vec2', uAspect: 'float', uEnvMap: 'sampler2D', uEnvIntensity: 'float',
    uSunDirection: 'vec3', uSunColor: 'vec3', uFogColor: 'vec3', uFogDensity: 'float', });
const POST_MANAGED_UNIFORMS = new Set(['tDiffuse', 'uTime', 'uResolution', 'uAspect']);
/** three.ShaderMaterial 自动注入的 uniform；用户 shader 不能再声明同名 uniform */
export const GLSL_THREE_BUILTIN_UNIFORMS = new Set([
    'modelMatrix', 'modelViewMatrix', 'projectionMatrix', 'viewMatrix', 'normalMatrix',
    'cameraPosition', 'isOrthographic', ]);
/** three.ShaderMaterial 自动注入的顶点属性（WebGL2 下转为 in） */
export const GLSL_THREE_BUILTIN_ATTRIBUTES = new Set(['position', 'normal', 'uv']);
const COLOR_PATTERN = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)$/;
export function glslStageFromPath(relPath: string): GlslStage | null {
    const lower = String(relPath ?? '').replace(/\\/g, '/').toLowerCase();
    if (/\.(?:vert|vertex|vs)\.glsl$/.test(lower) || /\.(?:vert|vs)$/.test(lower))
        return 'vertex';
    if (/\.(?:frag|fragment|fs)\.glsl$/.test(lower) || /\.(?:frag|fs)$/.test(lower))
        return 'fragment';
    return null;
}
export function isGlslPath(relPath: string): boolean { return /\.(?:glsl|vert|frag)$/i.test(String(relPath ?? ''));
}
/** 把注释替换为空格（保留换行与字符位置），便于后续正则/括号匹配不误伤注释内容 */
export function stripGlslComments(source: string): string { const input = String(source ?? '');
    let output = '';
    let index = 0;
    let state: 'code' | 'line' | 'block' | 'string' = 'code';
    let quote = '';
    while (index < input.length) { const ch = input[index];
        const next = input[index + 1];
        if (state === 'code') { if (ch === '/' && next === '/') { state = 'line';
                output += '  ';
                index += 2;
                continue;
            }
            if (ch === '/' && next === '*') { state = 'block';
                output += '  ';
                index += 2;
                continue;
            }
            if (ch === '"' || ch === "'") { state = 'string';
                quote = ch;
                output += ch;
                index += 1;
                continue;
            }
            output += ch;
            index += 1;
            continue;
        }
        if (state === 'line') { if (ch === '\n') { state = 'code';
                output += '\n';
            } else { output += ' ';
            }
            index += 1;
            continue;
        }
        if (state === 'block') { if (ch === '*' && next === '/') { state = 'code';
                output += '  ';
                index += 2;
                continue;
            }
            output += ch === '\n' ? '\n' : ' ';
            index += 1;
            continue;
        }
        if (ch === '\\' && index + 1 < input.length) { output += '  ';
            index += 2;
            continue;
        }
        if (ch === quote) { state = 'code';
            output += ch;
            index += 1;
            continue;
        }
        output += ch === '\n' ? '\n' : ' ';
        index += 1;
    }
    return output;
}
function lineAt(source: string, index: number): number { let line = 1;
    const limit = Math.max(0, Math.min(index, source.length));
    for (let cursor = 0; cursor < limit; cursor += 1) { if (source.charCodeAt(cursor) === 10)
            line += 1;
    }
    return line;
}
/** 解析 uniform / varying / attribute 声明（支持 `uniform vec3 a, b;` 与数组声明） */
export function parseGlslDeclarations(source: string): GlslParsedDeclaration[] { const code = stripGlslComments(source);
    const declarations: GlslParsedDeclaration[] = [];
    const statement = /\b(uniform|varying|attribute)\s+(?:(?:highp|mediump|lowp)\s+)?(?:layout\s*\([^)]*\)\s*)?([A-Za-z_]\w*)\s+([^;{}]+);/g;
    let match: RegExpExecArray | null;
    while ((match = statement.exec(code)) !== null) { const qualifier = match[1] as GlslParsedDeclaration['qualifier'];
        const type = match[2];
        const line = lineAt(source, match.index);
        const declarators = match[3].split(',');
        for (const rawDeclarator of declarators) {
            const parsed = /^\s*([A-Za-z_]\w*)\s*(?:\[\s*(\d+)\s*\])?\s*$/.exec(rawDeclarator);
            if (!parsed)
                continue;
            declarations.push({ qualifier, type, name: parsed[1],
                ...(parsed[2] ? { arrayLength: Number(parsed[2]) } : {}), line, });
        }
    }
    return declarations;
}
export function inferGlslStageFromSource(source: string): GlslStage | null { const code = stripGlslComments(source);
    if (/\bgl_Position\b/.test(code))
        return 'vertex';
    if (/\bgl_FragColor\b/.test(code) || /\bgl_FragData\b/.test(code))
        return 'fragment';
    if (/\battribute\b/.test(code))
        return 'vertex';
    return null;
}
function checkBalancedDelimiters(source: string, code: string, errors: GlslIssue[]): void {
    const pairs: Record<string, string> = { '{': '}', '(': ')', '[': ']' };
    const closers: Record<string, string> = { '}': '{', ')': '(', ']': '[' };
    const names: Record<string, string> = { '{': '花括号', '(': '圆括号', '[': '方括号' };
    const stack: Array<{ ch: string;
        index: number;
    }> = [];
    for (let index = 0; index < code.length; index += 1) { const ch = code[index];
        if (pairs[ch]) { stack.push({ ch, index });
        } else if (closers[ch]) { const top = stack.pop();
            if (!top || pairs[top.ch] !== ch) { errors.push({ severity: 'error', code: 'GLSL_SYNTAX_DELIMITER',
                    line: lineAt(source, index),
                    message: `多余的 ${names[ch] || ch} "${ch}"`,
                });
                break;
            }
        }
    }
    for (const item of stack.slice(0, 3)) { errors.push({ severity: 'error', code: 'GLSL_SYNTAX_DELIMITER',
            line: lineAt(source, item.index),
            message: `未闭合的 ${names[item.ch] || item.ch} "${item.ch}"`,
        });
    }
}
export function analyzeGlsl(sourceInput: string, stage: GlslStage): GlslAnalysis {
    const source = String(sourceInput ?? '').replace(/\r\n?/g, '\n');
    const bytes = Buffer.byteLength(source, 'utf8');
    const lines = source.length === 0 ? 0 : source.split('\n').length;
    const errors: GlslIssue[] = [];
    const warnings: GlslIssue[] = [];
    const code = stripGlslComments(source);
    const declarations = parseGlslDeclarations(source);
    const uniforms = declarations.filter((item) => item.qualifier === 'uniform');
    const varyings = declarations.filter((item) => item.qualifier === 'varying');
    const attributes = declarations.filter((item) => item.qualifier === 'attribute');
    if (!source.trim()) { errors.push({ severity: 'error', code: 'GLSL_EMPTY', message: '着色器源码为空' });
    }
    if (bytes > GLSL_MAX_BYTES) { errors.push({ severity: 'error', code: 'GLSL_TOO_LARGE',
            message: `着色器 ${bytes} 字节，超过 ${GLSL_MAX_BYTES} 字节上限`,
            fix: '精简着色器，或把复杂逻辑拆成更小的程序', });
    }
    if (/^\s*#\s*version\b/m.test(code)) { errors.push({ severity: 'error', code: 'GLSL_VERSION_DIRECTIVE',
            message: '不要写 #version：three ShaderMaterial 会自动注入版本与精度声明',
            fix: '删除 #version 行，并保持 GLSL ES 1.00 写法（varying / gl_FragColor / texture2D）', });
    }
    checkBalancedDelimiters(source, code, errors);
    const hasMain = /\bvoid\s+main\s*\(\s*(?:void)?\s*\)/.test(code);
    if (!hasMain) { errors.push({ severity: 'error', code: 'GLSL_MAIN_MISSING', message: '缺少 void main() 入口函数', });
    }
    if (stage === 'vertex') { if (!/\bgl_Position\s*=/.test(code)) { errors.push({ severity: 'error',
                code: 'GLSL_VERTEX_POSITION_MISSING', message: '顶点着色器必须给 gl_Position 赋值',
                fix: '在 main() 中写 gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);', });
        }
        if (/\bgl_FragColor\b/.test(code)) { errors.push({ severity: 'error', code: 'GLSL_STAGE_BUILTIN',
                message: '顶点着色器不能使用 gl_FragColor', });
        }
    } else { if (!/\bgl_FragColor\s*=/.test(code)) { errors.push({ severity: 'error',
                code: 'GLSL_FRAGMENT_OUTPUT_MISSING', message: '片元着色器必须给 gl_FragColor 赋值',
                fix: '在 main() 末尾写 gl_FragColor = vec4(color, alpha);', });
        }
        if (/\bgl_Position\b/.test(code)) { errors.push({ severity: 'error', code: 'GLSL_STAGE_BUILTIN',
                message: '片元着色器不能使用 gl_Position', });
        }
        if (/\bout\s+(?:highp\s+|mediump\s+|lowp\s+)?vec[234]\b/.test(code) || /\bin\s+(?:highp\s+|mediump\s+|lowp\s+)?vec[234]\b/.test(code)) {
            errors.push({ severity: 'error', code: 'GLSL_FRAGMENT_OUT_UNSUPPORTED',
                message: '不支持 in/out 声明：运行时按 GLSL ES 1.00 风格编译，片元输出用 gl_FragColor、阶段间通信用 varying',
                fix: '删除 out vec4，改用 gl_FragColor = vec4(...)', });
        }
    }
    const seenGlobal = new Map<string, GlslParsedDeclaration>();
    for (const declaration of declarations) { const { qualifier, name, type, line } = declaration;
        if (qualifier === 'uniform') { if (GLSL_THREE_BUILTIN_UNIFORMS.has(name)) { errors.push({ severity: 'error',
                    code: 'GLSL_BUILTIN_REDECLARED', line,
                    message: `uniform "${name}" 由 three ShaderMaterial 自动提供，不能重复声明`,
                });
            }
            const managedType = GLSL_MANAGED_UNIFORMS[name];
            if (managedType && type !== managedType) { errors.push({ severity: 'error',
                    code: 'GLSL_MANAGED_UNIFORM_TYPE', line,
                    message: `uniform "${name}" 的类型应为 ${managedType}，实际为 ${type}`,
                });
            }
            if (/^sampler/.test(type) && type !== 'sampler2D') { warnings.push({ severity: 'warning',
                    code: 'GLSL_UNSUPPORTED_SAMPLER', line,
                    message: `uniform "${name}" 使用了 ${type}；运行时只支持 sampler2D，其它采样器不会加载纹理`,
                });
            }
        } else if (qualifier === 'attribute') { if (stage === 'fragment') { errors.push({ severity: 'error',
                    code: 'GLSL_ATTRIBUTE_IN_FRAGMENT', line,
                    message: `片元着色器不能声明 attribute "${name}"`,
                    fix: '顶点属性只在 vertex 声明；传给 fragment 请用 varying', });
            } else if (GLSL_THREE_BUILTIN_ATTRIBUTES.has(name)) { errors.push({ severity: 'error',
                    code: 'GLSL_BUILTIN_REDECLARED', line,
                    message: `attribute "${name}" 由 three ShaderMaterial 自动提供，不能重复声明`,
                });
            }
        }
        const existing = seenGlobal.get(name);
        if (existing) { errors.push({ severity: 'error', code: 'GLSL_DUPLICATE_DECLARATION', line,
                message: `重复声明的全局变量 "${name}"（首次出现在第 ${existing.line} 行）`,
            });
        } else { seenGlobal.set(name, declaration);
        }
    }
    const ok = errors.length === 0;
    const stats = { lines, bytes,
        uniforms: uniforms.map(({ name, type, arrayLength, line }) => ({ name, type, ...(arrayLength ? { arrayLength } : {}), line })),
        varyings: varyings.map(({ name, type, arrayLength, line }) => ({ name, type, ...(arrayLength ? { arrayLength } : {}), line })),
        attributes: attributes.map(({ name, type, arrayLength, line }) => ({ name, type, ...(arrayLength ? { arrayLength } : {}), line })),
        samplers: uniforms.filter((item) => item.type === 'sampler2D').map((item) => item.name), hasMain,
        usesTime: /\buTime\b/.test(code), usesResolution: /\buResolution\b/.test(code), };
    return { stage, ok, errors, warnings, stats };
}
/** 检查 vertex / fragment 之间 varying 的一致性（WebGL 链接阶段常见错误） */
export function checkGlslPair(vertex: GlslAnalysis, fragment: GlslAnalysis): GlslIssue[] {
    const issues: GlslIssue[] = [];
    const vertexVaryings = new Map(vertex.stats.varyings.map((item) => [item.name, item]));
    const fragmentVaryings = new Map(fragment.stats.varyings.map((item) => [item.name, item]));
    for (const declaration of fragment.stats.varyings) { const counterpart = vertexVaryings.get(declaration.name);
        if (!counterpart) { issues.push({ severity: 'error', code: 'GLSL_VARYING_MISSING', line: declaration.line,
                message: `fragment 声明的 varying "${declaration.name}" 未在 vertex 中声明`,
                fix: `在顶点着色器声明并赋值与片元一致的 varying ${declaration.type} ${declaration.name};`,
            });
        } else if (counterpart.type !== declaration.type) { issues.push({ severity: 'error', code: 'GLSL_VARYING_TYPE',
                line: declaration.line,
                message: `varying "${declaration.name}" 类型不一致：vertex=${counterpart.type}，fragment=${declaration.type}`,
            });
        }
    }
    for (const declaration of vertex.stats.varyings) { if (!fragmentVaryings.has(declaration.name)) { issues.push({
                severity: 'warning', code: 'GLSL_VARYING_UNUSED', line: declaration.line,
                message: `vertex 声明的 varying "${declaration.name}" 未在 fragment 中声明（可删除或补齐）`,
            });
        }
    }
    return issues;
}
export interface GlslUniformDescriptor {
    type?: string;
    value: unknown;
    colorSpace?: 'srgb' | 'linear';
    explicit: boolean;
}
/** 展开 uniform 配置：支持裸值或 { type, value, colorSpace } 描述符 */
export function unwrapGlslUniformValue(raw: unknown): GlslUniformDescriptor {
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, 'value')) {
        const record = raw as Record<string, unknown>;
        const type = typeof record.type === 'string' && record.type.trim() ? record.type.trim() : undefined;
        const colorSpace = record.colorSpace === 'srgb' || record.colorSpace === 'linear' ? record.colorSpace : undefined;
        return { type, value: record.value, colorSpace, explicit: true };
    }
    return { value: raw, explicit: false };
}
function isFiniteNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value);
}
function isNumberArray(value: unknown, length: number): boolean {
    return Array.isArray(value) && value.length === length && value.every(isFiniteNumber);
}
/** 校验 material.shader.uniforms 中的值是否匹配 GLSL uniform 类型；合法返回 null */
export function validateGlslUniformValue(typeInput: string, value: unknown, arrayLength?: number): string | null {
    let type = String(typeInput ?? '').trim();
    let length = arrayLength;
    const arrayMatch = /^([A-Za-z_]\w*)\s*\[\s*(\d+)\s*\]$/.exec(type);
    if (arrayMatch) { type = arrayMatch[1];
        length = length ?? Number(arrayMatch[2]);
    }
    if (length !== undefined) { if (!Array.isArray(value))
            return `应为长度为 ${length} 的数组`;
        if (value.length !== length)
            return `数组长度应为 ${length}，实际 ${value.length}`;
        for (let index = 0; index < value.length; index += 1) {
            const nested = validateGlslUniformValue(type, value[index]);
            if (nested)
                return `[${index}] ${nested}`;
        }
        return null;
    }
    switch (type) { case 'float': return isFiniteNumber(value) ? null : '应为有限数值（float）';
        case 'int': return isFiniteNumber(value) && Number.isInteger(value) ? null : '应为整数（int）';
        case 'uint': return isFiniteNumber(value) && Number.isInteger(value) && value >= 0 ? null : '应为非负整数（uint）';
        case 'bool': return typeof value === 'boolean' ? null : '应为布尔值（bool）';
        case 'vec2': return isNumberArray(value, 2) ? null : '应为 [x, y] 数值数组（vec2）';
        case 'vec3': return isNumberArray(value, 3) || (typeof value === 'string' && COLOR_PATTERN.test(value.trim()))
            ? null
            : '应为 [x, y, z] 数值数组或颜色字符串（vec3）';
        case 'vec4': return isNumberArray(value, 4) || (typeof value === 'string' && COLOR_PATTERN.test(value.trim()))
            ? null
            : '应为 [x, y, z, w] 数值数组或颜色字符串（vec4）';
        case 'ivec2':
            return isNumberArray(value, 2) && (value as number[]).every(Number.isInteger) ? null : '应为 [x, y] 整数数组（ivec2）';
        case 'ivec3':
            return isNumberArray(value, 3) && (value as number[]).every(Number.isInteger) ? null : '应为 [x, y, z] 整数数组（ivec3）';
        case 'ivec4':
            return isNumberArray(value, 4) && (value as number[]).every(Number.isInteger) ? null : '应为 [x, y, z, w] 整数数组（ivec4）';
        case 'bvec2':
            return Array.isArray(value) && value.length === 2 && value.every((item) => typeof item === 'boolean')
                ? null
                : '应为 [x, y] 布尔数组（bvec2）';
        case 'bvec3':
            return Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === 'boolean')
                ? null
                : '应为 [x, y, z] 布尔数组（bvec3）';
        case 'bvec4':
            return Array.isArray(value) && value.length === 4 && value.every((item) => typeof item === 'boolean')
                ? null
                : '应为 [x, y, z, w] 布尔数组（bvec4）';
        case 'mat2': return isNumberArray(value, 4) ? null : '应为 4 个数值的数组（mat2）';
        case 'mat3': return isNumberArray(value, 9) ? null : '应为 9 个数值的数组（mat3）';
        case 'mat4': return isNumberArray(value, 16) ? null : '应为 16 个数值的数组（mat4）';
        case 'sampler2D':
            return typeof value === 'string' && value.trim() ? null : '应为贴图路径字符串（相对场景文件）或 data: URL（sampler2D）';
        default: if (/^sampler/.test(type))
                return `不支持的采样器类型 ${type}（仅支持 sampler2D）`;
            return `不支持的 uniform 类型 ${type}`;
    }
}
export interface SceneShaderIssue {
    severity: 'error' | 'warning';
    code: string;
    location: string;
    message: string;
    fix?: string;
}
export interface SceneShaderCheckResult {
    issues: SceneShaderIssue[];
    stats: { shaders: number;
        uniforms: number;
        samplers: number;
        varyings: number;
    };
}
export interface SceneShaderTarget {
    location: string;
    shader: Record<string, any>;
}
function walkShaderTargets(objects: unknown, prefix: string, output: SceneShaderTarget[]): void {
    if (!Array.isArray(objects))
        return;
    objects.forEach((object, index) => { if (!object || typeof object !== 'object')
            return;
        const location = `${prefix}[${index}]`;
        const material = (object as Record<string, any>).material;
        const shader = material && typeof material === 'object' && !Array.isArray(material)
            ? material.shader
            : undefined;
        if (shader && typeof shader === 'object' && !Array.isArray(shader)) {
            output.push({ location: `${location}.material.shader`, shader: shader as Record<string, any> });
        }
        walkShaderTargets((object as Record<string, any>).children, `${location}.children`, output);
    });
}
export function collectSceneShaderTargets(spec: Record<string, any>): SceneShaderTarget[] {
    const output: SceneShaderTarget[] = [];
    walkShaderTargets(spec?.objects, 'objects', output);
    return output;
}
function looksLikeColor(value: string): boolean { return COLOR_PATTERN.test(value.trim());
}
function collectUniformRefs(uniforms: unknown, refs: Set<string>): void {
    if (!uniforms || typeof uniforms !== 'object' || Array.isArray(uniforms))
        return;
    for (const raw of Object.values(uniforms as Record<string, unknown>)) { const descriptor = unwrapGlslUniformValue(raw);
        if (typeof descriptor.value !== 'string')
            continue;
        const value = descriptor.value.trim();
        if (!value)
            continue;
        if (descriptor.type === 'sampler2D' || /^(?:\.|\/|[a-zA-Z]:[\\/])/.test(value)
            || (!value.startsWith('#') && !looksLikeColor(value) && /[\\/]|\.\w{2,6}$/.test(value))) {
            refs.add(value);
        }
    }
}
/** 收集 scene3d 场景内自定义 shader 引用的资源（顶点/片元文件与贴图 uniform） */
export function collectSceneShaderRefs(spec: Record<string, any>): string[] { const refs = new Set<string>();
    for (const target of collectSceneShaderTargets(spec)) { const shader = target.shader;
        if (typeof shader.vertex === 'string' && shader.vertex.trim())
            refs.add(shader.vertex.trim());
        if (typeof shader.fragment === 'string' && shader.fragment.trim())
            refs.add(shader.fragment.trim());
        collectUniformRefs(shader.uniforms, refs);
    }
    const passes = Array.isArray(spec?.render?.post?.passes) ? spec.render.post.passes : [];
    for (const pass of passes) { if (!pass || typeof pass !== 'object')
            continue;
        if (typeof pass.fragment === 'string' && pass.fragment.trim())
            refs.add(pass.fragment.trim());
        collectUniformRefs(pass.uniforms, refs);
    }
    return Array.from(refs);
}
/**
 * 检查 scene3d 中所有 material.shader：读取 .glsl 文件或内联源码，做静态分析与 uniform 校验。
 * 供 create_3d_scene 写前门禁、check_3d_asset 编译检查、render/ loadSceneSpec 复用。
 */
export async function checkScene3dShaders(workspaceRoot: string, sceneRelPath: string, spec: Record<string, any>): Promise<SceneShaderCheckResult> {
    const issues: SceneShaderIssue[] = [];
    const stats = { shaders: 0, uniforms: 0, samplers: 0, varyings: 0 };
    const targets = collectSceneShaderTargets(spec);
    const postPasses = Array.isArray(spec?.render?.post?.passes)
        ? spec.render.post.passes.filter((pass: unknown) => pass && typeof pass === 'object' && !Array.isArray(pass))
        : [];
    if (targets.length === 0 && postPasses.length === 0)
        return { issues, stats };
    const scenePath = String(sceneRelPath || '').replace(/\\/g, '/');
    const baseDir = path.posix.dirname(scenePath);
    const readShaderFile = async (src: string, location: string): Promise<string | null> => {
        const normalized = src.trim();
        if (/^(?:[a-zA-Z]:[\\/]|\/|https?:|data:)/.test(normalized)) { issues.push({ severity: 'error',
                code: 'SCENE3D_SHADER_PATH', location,
                message: `着色器路径应为相对场景文件的 .glsl 路径：${normalized}`,
                fix: '把 .glsl 放进 .3d/shaders/，用 ../shaders/x.frag.glsl 引用', });
            return null;
        }
        const targetRel = path.posix.normalize(path.posix.join(baseDir, normalized));
        try { const absolute = PathUtils.resolveReadPath(targetRel, workspaceRoot);
            const stat = await fs.stat(absolute);
            if (!stat.isFile())
                throw new Error('not a file');
            return await fs.readFile(absolute, 'utf8');
        } catch { issues.push({ severity: 'error', code: 'SCENE3D_SHADER_FILE_MISSING', location,
                message: `着色器文件不存在：${normalized}（解析为 ${targetRel}）`,
                fix: '先调用 create_3d_shader 生成 .3d/shaders/*.glsl，或修正相对路径',
            });
            return null;
        }
    };
    for (const target of targets) { stats.shaders += 1;
        const { location, shader } = target;
        const vertexInline = typeof shader.vertexSource === 'string' ? shader.vertexSource : null;
        const fragmentInline = typeof shader.fragmentSource === 'string' ? shader.fragmentSource : null;
        let vertexSource: string | null = vertexInline;
        let fragmentSource: string | null = fragmentInline;
        let vertexLocation = `${location}.vertexSource`;
        let fragmentLocation = `${location}.fragmentSource`;
        if (vertexSource === null && typeof shader.vertex === 'string' && shader.vertex.trim()) {
            vertexSource = await readShaderFile(shader.vertex, `${location}.vertex`);
            vertexLocation = `${location}.vertex`;
        }
        if (fragmentSource === null && typeof shader.fragment === 'string' && shader.fragment.trim()) {
            fragmentSource = await readShaderFile(shader.fragment, `${location}.fragment`);
            fragmentLocation = `${location}.fragment`;
        }
        const vertexAnalysis = vertexSource !== null ? analyzeGlsl(vertexSource, 'vertex') : null;
        const fragmentAnalysis = fragmentSource !== null ? analyzeGlsl(fragmentSource, 'fragment') : null;
        const pushAnalysis = (analysis: GlslAnalysis | null, locationPath: string) => { if (!analysis)
                return;
            for (const issue of [...analysis.errors, ...analysis.warnings]) { issues.push({ severity: issue.severity,
                    code: issue.code, location: locationPath,
                    message: `${issue.line ? `第 ${issue.line} 行：` : ''}${issue.message}`,
                    fix: issue.fix, });
            }
        };
        pushAnalysis(vertexAnalysis, vertexLocation);
        pushAnalysis(fragmentAnalysis, fragmentLocation);
        if (vertexAnalysis && fragmentAnalysis) { for (const issue of checkGlslPair(vertexAnalysis, fragmentAnalysis)) {
                issues.push({ severity: issue.severity, code: issue.code, location: fragmentLocation,
                    message: `${issue.line ? `第 ${issue.line} 行：` : ''}${issue.message}`,
                    fix: issue.fix, });
            }
            stats.varyings += vertexAnalysis.stats.varyings.length;
        } else if (vertexAnalysis) { stats.varyings += vertexAnalysis.stats.varyings.length;
        }
        const mergedUniforms = new Map<string, GlslDeclaration>();
        for (const analysis of [vertexAnalysis, fragmentAnalysis]) { if (!analysis)
                continue;
            for (const declaration of analysis.stats.uniforms) { const existing = mergedUniforms.get(declaration.name);
                if (existing && existing.type !== declaration.type) { issues.push({ severity: 'error',
                        code: 'GLSL_UNIFORM_STAGE_TYPE', location,
                        message: `uniform "${declaration.name}" 在 vertex/fragment 中类型不一致：${existing.type} vs ${declaration.type}`,
                    });
                } else if (!existing) { mergedUniforms.set(declaration.name, declaration);
                }
            }
        }
        stats.uniforms += mergedUniforms.size;
        const uniformsRaw = shader.uniforms && typeof shader.uniforms === 'object' && !Array.isArray(shader.uniforms)
            ? shader.uniforms as Record<string, unknown>
            : {};
        for (const [name, raw] of Object.entries(uniformsRaw)) { const descriptor = unwrapGlslUniformValue(raw);
            const uniformLocation = `${location}.uniforms.${name}`;
            if (Object.prototype.hasOwnProperty.call(GLSL_MANAGED_UNIFORMS, name)) { issues.push({ severity: 'warning',
                    code: 'SCENE3D_SHADER_BUILTIN_UNIFORM', location: uniformLocation,
                    message: `${name} 由运行时按时间轴提供，配置值会被忽略`,
                });
                continue;
            }
            const declared = mergedUniforms.get(name);
            if (!declared) { issues.push({ severity: 'warning', code: 'SCENE3D_SHADER_UNIFORM_UNKNOWN',
                    location: uniformLocation,
                    message: `着色器未声明 uniform "${name}"，该配置会被忽略`,
                    fix: `在 GLSL 中声明 uniform <type> ${name};，或删除该键`,
                });
                continue;
            }
            if (descriptor.type && descriptor.type !== declared.type) { issues.push({ severity: 'error',
                    code: 'SCENE3D_SHADER_UNIFORM_TYPE', location: uniformLocation,
                    message: `uniform "${name}" 声明为 ${declared.type}，但配置指定 type=${descriptor.type}`,
                    fix: `去掉 type 或改为 ${declared.type}`,
                });
                continue;
            }
            const error = validateGlslUniformValue(declared.type, descriptor.value, declared.arrayLength);
            if (error) { issues.push({ severity: 'error', code: 'SCENE3D_SHADER_UNIFORM_TYPE',
                    location: uniformLocation,
                    message: `uniform "${name}"（${declared.type}）默认值不合法：${error}`,
                    fix: `按 ${declared.type} 类型提供默认值`,
                });
            }
            if (declared.type === 'sampler2D')
                stats.samplers += 1;
        }
        for (const declaration of mergedUniforms.values()) {
            if (Object.prototype.hasOwnProperty.call(GLSL_MANAGED_UNIFORMS, declaration.name))
                continue;
            if (declaration.type === 'sampler2D' && !Object.prototype.hasOwnProperty.call(uniformsRaw, declaration.name)) {
                stats.samplers += 1;
                issues.push({ severity: 'warning', code: 'SCENE3D_SHADER_SAMPLER_UNSET',
                    location: `${location}.uniforms.${declaration.name}`,
                    message: `sampler2D uniform "${declaration.name}" 未配置贴图，采样结果会为空/黑`,
                    fix: `在 material.shader.uniforms 中提供 "${declaration.name}": "../textures/xxx.png"`,
                });
            }
        }
    }
    for (let index = 0; index < postPasses.length; index += 1) { const pass = postPasses[index];
        stats.shaders += 1;
        const location = `render.post.passes[${index}]`;
        const inline = typeof pass.fragmentSource === 'string' ? pass.fragmentSource : null;
        let source: string | null = inline;
        let sourceLocation = `${location}.fragmentSource`;
        if (source === null && typeof pass.fragment === 'string' && pass.fragment.trim()) {
            source = await readShaderFile(pass.fragment, `${location}.fragment`);
            sourceLocation = `${location}.fragment`;
        }
        if (source === null)
            continue;
        const analysis = analyzeGlsl(source, 'fragment');
        for (const issue of [...analysis.errors, ...analysis.warnings]) { issues.push({ severity: issue.severity,
                code: issue.code, location: sourceLocation,
                message: `${issue.line ? `第 ${issue.line} 行：` : ''}${issue.message}`, fix: issue.fix, });
        }
        const mergedUniforms = new Map<string, GlslDeclaration>();
        for (const declaration of analysis.stats.uniforms) { if (!mergedUniforms.has(declaration.name))
                mergedUniforms.set(declaration.name, declaration);
        }
        stats.uniforms += mergedUniforms.size;
        const uniformsRaw = pass.uniforms && typeof pass.uniforms === 'object' && !Array.isArray(pass.uniforms)
            ? pass.uniforms as Record<string, unknown>
            : {};
        for (const [name, raw] of Object.entries(uniformsRaw)) { const descriptor = unwrapGlslUniformValue(raw);
            const uniformLocation = `${location}.uniforms.${name}`;
            if (POST_MANAGED_UNIFORMS.has(name)) { issues.push({ severity: 'warning',
                    code: 'SCENE3D_SHADER_BUILTIN_UNIFORM', location: uniformLocation,
                    message: `${name} 由后期运行时自动提供，配置值会被忽略`,
                });
                continue;
            }
            const declared = mergedUniforms.get(name);
            if (!declared) { issues.push({ severity: 'warning', code: 'SCENE3D_SHADER_UNIFORM_UNKNOWN',
                    location: uniformLocation, message: `后期着色器未声明 uniform "${name}"，该配置会被忽略`,
                    fix: `在 GLSL 中声明 uniform <type> ${name};，或删除该键`,
                });
                continue;
            }
            if (descriptor.type && descriptor.type !== declared.type) { issues.push({ severity: 'error',
                    code: 'SCENE3D_SHADER_UNIFORM_TYPE', location: uniformLocation,
                    message: `uniform "${name}" 声明为 ${declared.type}，但配置指定 type=${descriptor.type}`,
                    fix: `去掉 type 或改为 ${declared.type}`,
                });
                continue;
            }
            const error = validateGlslUniformValue(declared.type, descriptor.value, declared.arrayLength);
            if (error) { issues.push({ severity: 'error', code: 'SCENE3D_SHADER_UNIFORM_TYPE',
                    location: uniformLocation,
                    message: `uniform "${name}"（${declared.type}）默认值不合法：${error}`,
                    fix: `按 ${declared.type} 类型提供默认值`,
                });
            }
            if (declared.type === 'sampler2D')
                stats.samplers += 1;
        }
        for (const declaration of mergedUniforms.values()) { if (POST_MANAGED_UNIFORMS.has(declaration.name))
                continue;
            if (declaration.type === 'sampler2D' && !Object.prototype.hasOwnProperty.call(uniformsRaw, declaration.name)) {
                stats.samplers += 1;
                issues.push({ severity: 'warning', code: 'SCENE3D_SHADER_SAMPLER_UNSET',
                    location: `${location}.uniforms.${declaration.name}`,
                    message: `sampler2D uniform "${declaration.name}" 未配置贴图，采样结果会为空/黑`,
                    fix: `在 render.post.passes[${index}].uniforms 中提供 "${declaration.name}": "../textures/xxx.png"`,
                });
            }
        }
    }
    return { issues, stats };
}
export function formatGlslIssues(issues: GlslIssue[]): string { return issues
        .map((issue) => `${issue.severity === 'error' ? '✗' : '⚠'} ${issue.code}${issue.line ? ` line ${issue.line}` : ''}: ${issue.message}${issue.fix ? `（${issue.fix}）` : ''}`)
        .join('\n');
}
export function formatSceneShaderIssues(issues: SceneShaderIssue[]): string { return issues
        .map((issue) => `${issue.severity === 'error' ? '✗' : '⚠'} ${issue.code} ${issue.location}: ${issue.message}${issue.fix ? `（${issue.fix}）` : ''}`)
        .join('\n');
}
