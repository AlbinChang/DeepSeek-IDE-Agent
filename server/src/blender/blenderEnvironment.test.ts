import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describeBlenderEnvironment, readBpyMetadata, BLENDER_MISSING_HINT } from '@/blender/blenderEnvironment.js';

/**
 * 阶段 0：静态探测必须在不启动 Python 的前提下判断“有没有装、装的什么版本”。
 * 这里用临时目录伪造一个 venv 的目录结构，直接读 METADATA。
 */
describe('blenderEnvironment（静态探测）', () => {
    let tempRoot: string;
    let previousPython: string | undefined;

    const makeFakeVenv = (options: { bpyVersion?: string; withPackageDir?: boolean } = {}) => {
        const venvRoot = fs.mkdtempSync(path.join(tempRoot, 'venv-'));
        fs.mkdirSync(path.join(venvRoot, 'Scripts'), { recursive: true });
        const python = path.join(venvRoot, 'Scripts', 'python.exe');
        fs.writeFileSync(python, '', 'utf8');
        if (options.bpyVersion !== undefined) {
            const distInfo = path.join(venvRoot, 'Lib', 'site-packages', `bpy-${options.bpyVersion}.dist-info`);
            fs.mkdirSync(distInfo, { recursive: true });
            fs.writeFileSync(
                path.join(distInfo, 'METADATA'),
                `Metadata-Version: 2.1\nName: bpy\nVersion: ${options.bpyVersion}\n\nbpy wheel\n`,
                'utf8',
            );
        }
        if (options.withPackageDir !== false) {
            fs.mkdirSync(path.join(venvRoot, 'Lib', 'site-packages', 'bpy'), { recursive: true });
        }
        return python;
    };

    beforeAll(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'blender-env-test-'));
        previousPython = process.env.BLENDER_PYTHON;
    });

    afterAll(() => {
        if (previousPython === undefined) delete process.env.BLENDER_PYTHON;
        else process.env.BLENDER_PYTHON = previousPython;
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    it('从 dist-info METADATA 读出 bpy 版本，且不启动 Python', () => {
        const python = makeFakeVenv({ bpyVersion: '5.2.2' });
        process.env.BLENDER_PYTHON = python;
        const info = describeBlenderEnvironment();
        expect(info.available).toBe(true);
        expect(info.bpyVersion).toBe('5.2.2');
        expect(info.pythonPath).toBe(python);
        expect(info.venvRoot).toBe(path.dirname(path.dirname(python)));
        expect(info.source).toBe('env');
        expect(info.hint).toBe('');
    });

    it('venv 存在但缺 bpy 包目录时判定为不可用', () => {
        const python = makeFakeVenv({ bpyVersion: '5.2.2', withPackageDir: false });
        process.env.BLENDER_PYTHON = python;
        const info = describeBlenderEnvironment();
        expect(info.available).toBe(false);
        expect(info.hint).toBe(BLENDER_MISSING_HINT);
    });

    it('METADATA 缺失时退化为按 dist-info 目录名解析版本', () => {
        const python = makeFakeVenv({ bpyVersion: '5.1.0' });
        const metadata = path.join(
            path.dirname(path.dirname(python)), 'Lib', 'site-packages', 'bpy-5.1.0.dist-info', 'METADATA',
        );
        fs.rmSync(metadata);
        const { version } = readBpyMetadata(path.dirname(path.dirname(python)));
        expect(version).toBe('5.1.0');
    });

    it('未安装时给出可执行的安装提示，且不抛异常', () => {
        delete process.env.BLENDER_PYTHON;
        // 用一个不存在的显式路径，避免命中本机真实 venv
        const info = describeBlenderEnvironment(path.join(tempRoot, 'no-such-venv', 'Scripts', 'python.exe'));
        // 若本机存在 tools/blender-venv，回退解析会命中真实环境；此时只校验提示字段的非空约定
        if (!info.available) {
            expect(info.source).toBe('none');
            expect(info.hint).toContain('setup-blender-venv.ps1');
        } else {
            expect(info.bpyVersion).toBeTruthy();
        }
    });
});