/**
 * Blender 运行时静态探测（阶段 0）：不启动 Python 就能回答“有没有装、装的什么版本”。
 *
 * 背景：venv 约 734MiB，已改为可选安装。未安装时工具必须立刻结构化降级，
 * 而不是拉起 Python 再等 60s 启动窗口；已安装时查一次 info 也不必付 0.9–1.1s 冷启动。
 *
 * 依赖方向：本模块只读文件系统 + 复用 BlenderProcessClient 的候选解析；
 * BlenderProcessClient 不反向依赖本模块，避免循环依赖。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBlenderPython } from './BlenderProcessClient.js';

export interface BlenderEnvironmentInfo {
    available: boolean;
    pythonPath: string | null;
    venvRoot: string | null;
    bpyVersion: string | null;
    bpyPackageDir: string | null;
    source: 'env' | 'project' | 'packaged' | 'none';
    hint: string;
}

export const BLENDER_MISSING_HINT =
    '未找到 Blender 专用 Python（bpy 未安装）。可选安装：仓库根执行 `tools/setup-blender-venv.ps1`，'
    + '或设置环境变量 BLENDER_PYTHON 指向已装 bpy 的 python 可执行文件。'
    + '其余 3D 能力（scene3d 光栅预览、纯 JS glb 导出）不依赖 bpy，可继续使用。';

/** 从 `<venv>/Scripts/python.exe` 反推 venv 根目录。 */
function venvRootOf(pythonPath: string): string {
    return path.dirname(path.dirname(pythonPath));
}

function sitePackagesCandidates(venvRoot: string): string[] {
    const candidates = [path.join(venvRoot, 'Lib', 'site-packages')];
    const libDir = path.join(venvRoot, 'lib');
    try {
        for (const entry of fs.readdirSync(libDir)) {
            if (/^python\d+\.\d+$/.test(entry)) {
                candidates.push(path.join(libDir, entry, 'site-packages'));
            }
        }
    } catch {
        // 非 POSIX 布局或目录不存在：忽略
    }
    return candidates;
}

/** 读 bpy 的 dist-info METADATA，不 import（否则就要启动 Python）。 */
export function readBpyMetadata(venvRoot: string): { version: string | null; packageDir: string | null } {
    for (const sitePackages of sitePackagesCandidates(venvRoot)) {
        let entries: string[];
        try {
            entries = fs.readdirSync(sitePackages);
        } catch {
            continue;
        }
        const packageDir = entries.includes('bpy') ? path.join(sitePackages, 'bpy') : null;
        const distInfo = entries.find((name) => /^bpy-.*\.dist-info$/.test(name));
        if (!distInfo) continue;
        const metadataPath = path.join(sitePackages, distInfo, 'METADATA');
        try {
            const metadata = fs.readFileSync(metadataPath, 'utf8');
            const match = metadata.match(/^Version:\s*(\S+)/m);
            if (match) return { version: match[1], packageDir };
        } catch {
            // METADATA 缺失/不可读：退化为按目录名解析
            const fromName = distInfo.replace(/^bpy-/, '').replace(/\.dist-info$/, '');
            return { version: fromName || null, packageDir };
        }
    }
    return { version: null, packageDir: null };
}

function resolveSource(pythonPath: string): BlenderEnvironmentInfo['source'] {
    const explicit = process.env.BLENDER_PYTHON ? path.resolve(process.env.BLENDER_PYTHON) : null;
    if (explicit && path.resolve(pythonPath) === explicit) return 'env';
    const resources = process.resourcesPath ? path.resolve(process.resourcesPath) : null;
    if (resources && path.resolve(pythonPath).startsWith(resources + path.sep)) return 'packaged';
    return 'project';
}

export function describeBlenderEnvironment(explicitPython?: string): BlenderEnvironmentInfo {
    const pythonPath = resolveBlenderPython(explicitPython);
    if (!pythonPath) {
        return {
            available: false,
            pythonPath: null,
            venvRoot: null,
            bpyVersion: null,
            bpyPackageDir: null,
            source: 'none',
            hint: BLENDER_MISSING_HINT,
        };
    }
    const venvRoot = venvRootOf(pythonPath);
    const { version, packageDir } = readBpyMetadata(venvRoot);
    // venv 存在但 bpy 包不在：视为不可用（否则启动 Python 才会暴露 ImportError）
    const available = Boolean(version && packageDir);
    return {
        available,
        pythonPath,
        venvRoot,
        bpyVersion: version,
        bpyPackageDir: packageDir,
        source: resolveSource(pythonPath),
        hint: available ? '' : BLENDER_MISSING_HINT,
    };
}