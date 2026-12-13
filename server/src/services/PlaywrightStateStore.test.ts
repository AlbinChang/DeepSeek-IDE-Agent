import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    COLLECT_FORM_FIELDS_SCRIPT,
    MAX_FORM_FIELDS,
    buildApplyFormFieldsScript,
    cookieKey,
    formMemoryFile,
    formatFormMemorySummary,
    formatStorageStateSummary,
    hostOfUrl,
    listFormMemories,
    normalizeStorageState,
    playwrightStateRoot,
    readFormMemory,
    readStorageStateFile,
    removeStorageStateFile,
    resolvePlaywrightPersistMode,
    safeSegment,
    sanitizeFormFields,
    shouldAdoptStorageState,
    storageStateFile,
    summarizeStorageState,
    withStorageCapability,
    writeFileAtomic,
    writeFormMemory,
    writeStorageStateFile,
} from '@/services/PlaywrightStateStore.js';

/** 构造一个未过期的 cookie（expires 单位：秒） */
function cookie(name: string, domain = 'example.com', extra: Record<string, unknown> = {}) {
    return { name, value: `v-${name}`, domain, path: '/', expires: -1, ...extra };
}

describe('Playwright 持久化模式', () => {
    it('默认走 storage（跨会话复用登录态）', () => {
        expect(resolvePlaywrightPersistMode({})).toBe('storage');
    });

    it('显式 profile / off 生效', () => {
        expect(resolvePlaywrightPersistMode({ BROWSER_MCP_PERSIST_MODE: 'profile' })).toBe('profile');
        expect(resolvePlaywrightPersistMode({ BROWSER_MCP_PERSIST_MODE: 'persistent' })).toBe('profile');
        expect(resolvePlaywrightPersistMode({ BROWSER_MCP_PERSIST_MODE: 'off' })).toBe('off');
    });

    it('旧的隔离开关等价于 off，非法值回退默认', () => {
        expect(resolvePlaywrightPersistMode({ BROWSER_MCP_ISOLATED: 'true' })).toBe('off');
        expect(resolvePlaywrightPersistMode({ BROWSER_MCP_PERSIST_MODE: 'whatever' })).toBe('storage');
        // 显式模式优先级高于兼容开关
        expect(resolvePlaywrightPersistMode({ BROWSER_MCP_PERSIST_MODE: 'profile', BROWSER_MCP_ISOLATED: 'true' }))
            .toBe('profile');
    });
});

describe('--caps 合并', () => {
    it('总是补上 storage 且不重复', () => {
        expect(withStorageCapability(undefined)).toBe('storage');
        expect(withStorageCapability('')).toBe('storage');
        expect(withStorageCapability('storage')).toBe('storage');
        expect(withStorageCapability(' VISION , pdf ')).toBe('vision,pdf,storage');
        expect(withStorageCapability('storage,pdf')).toBe('storage,pdf');
    });
});

describe('路径安全与落点', () => {
    it('路径片段拒绝穿越与非法字符', () => {
        const segment = safeSegment('../../etc/passwd');
        expect(segment).not.toContain('/');
        expect(segment).not.toContain('..');
        expect(safeSegment('')).toBe('default');
        expect(safeSegment('..')).toBe('default');
        expect(safeSegment('架构图_2026')).toBe('架构图_2026');
    });

    it('登录态落在工作区 .playwright/state/<user>/ 下', () => {
        // 用与 path.resolve 一致的绝对根，避免 Windows 下 POSIX 风格路径的盘符差异
        const root = path.resolve(tmpdir(), 'ws-case');
        const file = storageStateFile(root, 'zhang', 'admin');
        expect(file.startsWith(root)).toBe(true);
        expect(file.startsWith(playwrightStateRoot(root, 'zhang'))).toBe(true);
        expect(file.endsWith('admin.json')).toBe(true);
        expect(path.relative(root, file)).toBe(path.join('.playwright', 'state', 'zhang', 'admin.json'));
        // 恶意 label 不能逃出目录
        expect(storageStateFile(root, 'zhang', '../../evil').startsWith(root)).toBe(true);
    });

    it('表单记忆按站点分桶，非法 URL 归到 unknown-host', () => {
        expect(hostOfUrl('http://oa.example.com:8080/app?x=1#h')).toBe('oa.example.com:8080');
        expect(hostOfUrl('not a url')).toBe('unknown-host');
        expect(hostOfUrl(undefined)).toBe('unknown-host');
        expect(formMemoryFile('/workspace', 'u1', 'oa.example.com', 'form1'))
            .toContain(path.join('.playwright', 'forms', 'u1', 'oa.example.com', 'form1.json'));
    });
});

describe('storageState 规范化', () => {
    const now = Date.UTC(2026, 11, 12);

    it('丢弃已过期 cookie，保留会话 cookie', () => {
        const snapshot = normalizeStorageState({
            cookies: [
                { name: 'alive', value: '1', domain: 'a.com', path: '/', expires: -1 },
                { name: 'expired', value: '2', domain: 'a.com', path: '/', expires: Math.floor(now / 1000) - 60 },
                { name: 'future', value: '3', domain: 'a.com', path: '/', expires: Math.floor(now / 1000) + 3600 },
            ],
        }, { now });
        expect(snapshot.cookies.map((item) => item.name)).toEqual(['alive', 'future']);
    });

    it('去重、丢弃非法项、给 path 兜底', () => {
        const snapshot = normalizeStorageState({
            cookies: [
                { name: 'dup', value: '1', domain: 'a.com', expires: -1 },
                { name: 'dup', value: '2', domain: 'a.com', expires: -1 },
                { name: '', value: 'x', domain: 'a.com' },
                { name: 'nodomain', value: 'x' },
                'garbage',
            ],
        }, { now });
        expect(snapshot.cookies).toHaveLength(1);
        expect(snapshot.cookies[0].path).toBe('/');
        expect(snapshot.cookies[0].value).toBe('1');
    });

    it('数量上限裁剪时优先保留会话 cookie', () => {
        const cookies = [
            { name: 'p1', value: '1', domain: 'a.com', path: '/', expires: Math.floor(now / 1000) + 3600 },
            { name: 's1', value: '1', domain: 'a.com', path: '/', expires: -1 },
            { name: 'p2', value: '1', domain: 'a.com', path: '/', expires: Math.floor(now / 1000) + 3600 },
        ];
        const snapshot = normalizeStorageState({ cookies }, { now, maxCookies: 1 });
        expect(snapshot.cookies).toHaveLength(1);
        expect(snapshot.cookies[0].name).toBe('s1');
    });

    it('非法输入退化为空快照而不是抛错', () => {
        expect(normalizeStorageState(null).cookies).toEqual([]);
        expect(normalizeStorageState(undefined).origins).toEqual([]);
        expect(normalizeStorageState({ cookies: 'nope' }).cookies).toEqual([]);
    });

    it('摘要只含统计信息', () => {
        const snapshot = normalizeStorageState({
            cookies: [cookie('sid'), cookie('uid', 'b.com', { expires: Math.floor(now / 1000) + 86400 })],
            origins: [{ origin: 'https://a.com', localStorage: [{ name: 'k', value: 'v' }] }],
        }, { now });
        const summary = summarizeStorageState(snapshot);
        expect(summary.cookieCount).toBe(2);
        expect(summary.sessionCookieCount).toBe(1);
        expect(summary.domains).toEqual(['b.com', 'example.com']);
        expect(summary.originCount).toBe(1);
        expect(summary.localStorageEntryCount).toBe(1);
        expect(summary.earliestExpiry).toBe((Math.floor(now / 1000) + 86400) * 1000);

        const text = formatStorageStateSummary(summary, { path: 'C:/w/.playwright/state/u/default.json' });
        expect(text).toContain('cookie 2 个');
        // 绝不输出 cookie 值
        for (const item of snapshot.cookies) {
            expect(text).not.toContain(item.value);
        }
    });
});

describe('自动覆盖守卫', () => {
    it('空状态与首次保存', () => {
        const empty = normalizeStorageState({ cookies: [] });
        expect(shouldAdoptStorageState(empty, null)).toEqual({ adopt: false, reason: 'empty' });
        const first = normalizeStorageState({ cookies: [cookie('sid')] });
        expect(shouldAdoptStorageState(first, null)).toEqual({ adopt: true, reason: 'bootstrap' });
    });

    it('超集才覆盖，子集拒绝并报缺失键', () => {
        const previous = normalizeStorageState({ cookies: [cookie('sid'), cookie('uid')] });
        const superset = normalizeStorageState({ cookies: [cookie('sid'), cookie('uid'), cookie('new', 'b.com')] });
        expect(shouldAdoptStorageState(superset, previous)).toEqual({ adopt: true, reason: 'superset' });

        const subset = normalizeStorageState({ cookies: [cookie('sid')] });
        const decision = shouldAdoptStorageState(subset, previous);
        expect(decision.adopt).toBe(false);
        expect(decision.reason).toBe('subset');
        expect(decision.missingKeys).toEqual([cookieKey(previous.cookies[1])]);

        const same = normalizeStorageState({ cookies: [cookie('sid'), cookie('uid')] });
        expect(shouldAdoptStorageState(same, previous)).toEqual({ adopt: false, reason: 'unchanged' });
    });

    it('登出页的空 cookie 不会覆盖登录态', () => {
        const loggedIn = normalizeStorageState({ cookies: [cookie('JSESSIONID')] });
        const loggedOut = normalizeStorageState({ cookies: [] });
        expect(shouldAdoptStorageState(loggedOut, loggedIn).adopt).toBe(false);
    });
});

describe('登录态文件读写', () => {
    let workDir = '';

    beforeEach(async () => {
        workDir = await mkdtemp(path.join(tmpdir(), 'pw-state-'));
    });

    afterEach(async () => {
        if (workDir) await rm(workDir, { recursive: true, force: true });
    });

    it('写读往返且不残留临时文件', async () => {
        const file = storageStateFile(workDir, 'u1');
        const snapshot = normalizeStorageState({ cookies: [cookie('sid')], origins: [{ origin: 'https://a.com', localStorage: [{ name: 'k', value: 'v' }] }] });
        const { bytes } = await writeStorageStateFile(file, snapshot);
        expect(bytes).toBeGreaterThan(0);

        const loaded = await readStorageStateFile(file);
        expect(loaded?.cookies).toHaveLength(1);
        expect(loaded?.origins[0].localStorage).toEqual([{ name: 'k', value: 'v' }]);

        const dirEntries = await readdir(path.dirname(file));
        expect(dirEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    it('并发写入不产生半截文件', async () => {
        const file = storageStateFile(workDir, 'u1');
        const a = normalizeStorageState({ cookies: [cookie('a')] });
        const b = normalizeStorageState({ cookies: [cookie('b')] });
        await Promise.all([writeStorageStateFile(file, a), writeStorageStateFile(file, b)]);
        const loaded = await readStorageStateFile(file);
        expect(loaded?.cookies).toHaveLength(1);
        expect(['a', 'b']).toContain(loaded?.cookies[0].name);
    });

    it('损坏文件与缺失文件返回 null', async () => {
        const file = storageStateFile(workDir, 'u1');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, '{ not json', 'utf-8');
        expect(await readStorageStateFile(file)).toBeNull();
        expect(await readStorageStateFile(storageStateFile(workDir, 'u2'))).toBeNull();
    });

    it('超上限拒绝写入', async () => {
        const file = storageStateFile(workDir, 'u1');
        const huge = normalizeStorageState({
            cookies: [cookie('big', 'a.com', { value: 'x'.repeat(1024 * 1024) })],
        }, { maxValueLength: 1024 * 1024 });
        // 多个大 cookie 累计超过 4MiB
        huge.cookies.push(...Array.from({ length: 5 }, (_, index) => ({
            name: `big${index}`, value: 'x'.repeat(1024 * 1024), domain: 'a.com', path: '/', expires: -1,
        })));
        await expect(writeStorageStateFile(file, huge)).rejects.toThrow(/过大/);
    });

    it('删除登录态', async () => {
        const file = storageStateFile(workDir, 'u1');
        await writeStorageStateFile(file, normalizeStorageState({ cookies: [cookie('sid')] }));
        expect(await removeStorageStateFile(file)).toBe(true);
        expect(await removeStorageStateFile(file)).toBe(false);
    });
});

describe('表单记忆脱敏', () => {
    it('密码、令牌类字段与空值一律不记录', () => {
        const result = sanitizeFormFields([
            { key: 'username', name: 'username', type: 'text', value: 'zhang' },
            { key: 'password', name: 'password', type: 'password', value: 'secret' },
            { key: 'authToken', name: 'authToken', type: 'text', value: 'abc' },
            { key: 'smsCode', name: 'smsCode', type: 'text', value: '123456' },
            { key: 'empty', name: 'empty', type: 'text', value: '' },
            { key: 'file', name: 'file', type: 'file', value: 'C:/x.txt' },
            { key: 'hidden', name: 'hidden', type: 'hidden', value: 'h' },
        ]);
        expect(result.fields.map((field) => field.key)).toEqual(['username']);
        expect(result.fields[0].value).toBe('zhang');
        expect(result.skippedSensitive).toBe(5);
        expect(result.skippedInvalid).toBe(1);
    });

    it('数量与长度上限', () => {
        const fields = Array.from({ length: MAX_FORM_FIELDS + 20 }, (_, index) => ({
            key: `f${index}`, name: `f${index}`, type: 'text', value: 'v'.repeat(5000),
        }));
        const result = sanitizeFormFields(fields);
        expect(result.fields).toHaveLength(MAX_FORM_FIELDS);
        expect(result.fields[0].value.length).toBeLessThanOrEqual(2000);
    });

    it('明确允许时可记录敏感字段', () => {
        const result = sanitizeFormFields(
            [{ key: 'password', name: 'password', type: 'password', value: 'secret' }],
            { allowSensitive: true },
        );
        expect(result.fields).toHaveLength(1);
    });
});

describe('表单记忆文件', () => {
    let workDir = '';

    beforeEach(async () => {
        workDir = await mkdtemp(path.join(tmpdir(), 'pw-form-'));
    });

    afterEach(async () => {
        if (workDir) await rm(workDir, { recursive: true, force: true });
    });

    it('按站点写入、读取与列目录', async () => {
        const file = formMemoryFile(workDir, 'u1', 'oa.example.com', 'leave');
        await writeFormMemory(file, {
            host: 'oa.example.com',
            url: 'https://oa.example.com/leave',
            savedAt: Date.now(),
            fields: [{ key: 'applicant', name: 'applicant', type: 'text', value: 'zhang' }],
        });

        const loaded = await readFormMemory(file);
        expect(loaded?.fields).toHaveLength(1);
        expect(loaded?.host).toBe('oa.example.com');

        const list = await listFormMemories(workDir, 'u1');
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ host: 'oa.example.com', label: 'leave', fieldCount: 1 });

        const summary = formatFormMemorySummary(loaded!, file);
        expect(summary).toContain('字段 1 个');
        expect(summary).toContain('oa.example.com');
    });

    it('损坏文件与缺失目录安全退化', async () => {
        const file = formMemoryFile(workDir, 'u1', 'a.com');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, 'not-json', 'utf-8');
        expect(await readFormMemory(file)).toBeNull();
        expect(await listFormMemories(workDir, 'no-such-user')).toEqual([]);
    });
});

describe('页面脚本', () => {
    it('采集脚本是合法函数表达式', () => {
        expect(() => new Function(`return (${COLLECT_FORM_FIELDS_SCRIPT});`)).not.toThrow();
        expect(COLLECT_FORM_FIELDS_SCRIPT).toContain('location.href');
    });

    it('回填脚本可解析，且值中的引号/换行不会破坏脚本', () => {
        const script = buildApplyFormFieldsScript([
            { key: 'memo', name: 'memo', type: 'textarea', value: '第一行\n第二行 "quoted" \'single\'' },
        ]);
        expect(() => new Function(`return (${script});`)).not.toThrow();

        const match = script.match(/const payload = (\[[\s\S]*?\]);/);
        expect(match).not.toBeNull();
        const payload = JSON.parse(match![1]);
        expect(payload[0].value).toBe('第一行\n第二行 "quoted" \'single\'');
    });
});

describe('writeFileAtomic 临时文件清理', () => {
    let dir = '';
    beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'playwright-atomic-')); });
    afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

    it('正常写入后不残留 .tmp', async () => {
        const target = path.join(dir, 'state.json');
        await writeFileAtomic(target, '{"ok":true}');
        const entries = await readdir(dir);
        expect(entries).toContain('state.json');
        expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false);
    });

    it('rename 两次都失败时抛出且清理临时文件', async () => {
        const target = path.join(dir, 'state.json');
        // 目标位置被同名目录占用：两级 rename 均失败
        await mkdir(target, { recursive: true });
        await expect(writeFileAtomic(target, '{"bad":true}')).rejects.toThrow();
        const entries = await readdir(dir);
        expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false);
    });
});