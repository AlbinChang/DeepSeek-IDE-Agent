import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    COLLECT_FORM_FIELDS_SCRIPT,
    FORM_MEMORY_HEADER_BYTES,
    MAX_FORM_FIELDS,
    MAX_FORM_MEMORY_BYTES,
    MAX_FORM_MEMORY_FILES,
    PLAYWRIGHT_STATE_DIR,
    buildApplyFormFieldsScript,
    cookieKey,
    formMemoryFile,
    formatFormMemorySummary,
    formatStorageStateSummary,
    hostOfUrl,
    listFormMemories,
    normalizeStorageState,
    playwrightStateRoot,
    pruneFormMemories,
    readFormMemory,
    readStorageStateFile,
    removeStorageStateFile,
    resolvePlaywrightPersistMode,
    safeSegment,
    sanitizeFormFields,
    selectFormMemory,
    evaluateStorageStateFreshness,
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

describe('登录态可用性判定（第 60 轮 R60-2）', () => {
    it('空快照与全过期 cookie 判为不可用', () => {
        expect(evaluateStorageStateFreshness(null).usable).toBe(false);
        const expired = normalizeStorageState({
            cookies: [cookie('sid', 'a.com', { expires: Math.floor(Date.now() / 1000) - 3600 })],
        });
        // 读档已丢掉过期项 → 只剩空壳，但文件存在（旧实现据此照样注入）
        expect(expired.cookies).toHaveLength(0);
        expect(evaluateStorageStateFreshness(expired)).toEqual({
            usable: false, nearExpiry: false, expiresInMs: null,
        });
    });

    it('值被置空同样不可用（服务端用它实现登出）', () => {
        const blanked = normalizeStorageState({ cookies: [cookie('sid', 'a.com', { value: '   ' })] });
        expect(blanked.cookies).toHaveLength(1);
        expect(evaluateStorageStateFreshness(blanked).usable).toBe(false);
    });

    it('纯 localStorage 登录态算可用且无过期时间', () => {
        const spa = normalizeStorageState({
            cookies: [],
            origins: [{ origin: 'https://a.com', localStorage: [{ name: 'token', value: 'tk' }] }],
        });
        const verdict = evaluateStorageStateFreshness(spa);
        expect(verdict.usable).toBe(true);
        expect(verdict.expiresInMs).toBeNull();
        expect(verdict.nearExpiry).toBe(false);
    });

    it('24 小时内到期标 nearExpiry，超出窗口不算临期（反向锁）', () => {
        const now = Date.now();
        const base = Math.floor(now / 1000);
        const soon = normalizeStorageState({
            cookies: [
                cookie('a', 'a.com', { expires: base + 2 * 3600 }),
                cookie('b', 'a.com', { expires: base + 72 * 3600 }),
            ],
        });
        const verdict = evaluateStorageStateFreshness(soon, { now });
        expect(verdict.usable).toBe(true);
        expect(verdict.nearExpiry).toBe(true);
        expect(verdict.expiresInMs).toBeGreaterThan(7_100_000);
        expect(verdict.expiresInMs).toBeLessThan(7_300_000);

        const far = normalizeStorageState({ cookies: [cookie('a', 'a.com', { expires: base + 30 * 86400 })] });
        expect(evaluateStorageStateFreshness(far, { now }).nearExpiry).toBe(false);
        // 会话型 cookie（expires=-1）永不到期 → 不报临期，避免误判
        expect(evaluateStorageStateFreshness(normalizeStorageState({ cookies: [cookie('a')] }), { now }).expiresInMs)
            .toBeNull();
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

    /**
     * 第 59 轮 R59-1（真实浏览器实测）：企业系统 JSESSIONID/令牌**每次登录换新值**而
     * domain|path|name 不变。旧实现只比 key 集合 → 判 `unchanged` 拒绝保存，磁盘上永远
     * 留着第一个已失效的 token，下次启动注入陈旧登录态（表现为「明明登录过却每次重登」）。
     */
    it('同 key 换新值（token 轮换）必须保存为 refreshed（反向锁：旧口径判 unchanged）', () => {
        const previous = normalizeStorageState({ cookies: [cookie('JSESSIONID', 'oa.bank.com', { value: 'tok-OLD' })] });
        const rotated = normalizeStorageState({ cookies: [cookie('JSESSIONID', 'oa.bank.com', { value: 'tok-NEW' })] });
        // key 完全相同 —— 旧实现正是靠这一点判成 unchanged
        expect(rotated.cookies.map(cookieKey)).toEqual(previous.cookies.map(cookieKey));
        expect(shouldAdoptStorageState(rotated, previous)).toEqual({ adopt: true, reason: 'refreshed' });
    });

    it('纯 localStorage SPA 的 token 变化同样判 refreshed', () => {
        const snap = (token: string) => normalizeStorageState({
            cookies: [],
            origins: [{ origin: 'https://spa.bank.com', localStorage: [{ name: 'access_token', value: token }] }],
        });
        expect(shouldAdoptStorageState(snap('new'), snap('old'))).toEqual({ adopt: true, reason: 'refreshed' });
        expect(shouldAdoptStorageState(snap('old'), snap('old'))).toEqual({ adopt: false, reason: 'unchanged' });
    });

    it('服务端置空 cookie 值实现的登出，不覆盖已保存登录态', () => {
        const loggedIn = normalizeStorageState({ cookies: [cookie('JSESSIONID', 'a.com', { value: 'tok-live' })] });
        const cleared = normalizeStorageState({ cookies: [cookie('JSESSIONID', 'a.com', { value: '' })] });
        expect(shouldAdoptStorageState(cleared, loggedIn)).toEqual({ adopt: false, reason: 'empty' });
        // 白名单：值全空的 cookie 集合首次保存也不该建立登录态基线
        expect(shouldAdoptStorageState(cleared, null).adopt).toBe(false);
    });

    it('登出保护不被值比较削弱：cookie 变少仍拒绝', () => {
        const previous = normalizeStorageState({
            cookies: [cookie('JSESSIONID', 'a.com', { value: 'v1' }), cookie('uid', 'a.com', { value: '7' })],
        });
        const subsetRotated = normalizeStorageState({ cookies: [cookie('JSESSIONID', 'a.com', { value: 'v2' })] });
        const decision = shouldAdoptStorageState(subsetRotated, previous);
        expect(decision.adopt).toBe(false);
        expect(decision.reason).toBe('subset');
        expect(decision.missingKeys).toEqual([cookieKey(previous.cookies[1])]);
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

/** 第 52 轮：listing 改为只读文件头 + 总量上限 + 不可用可辨识（性能与可诊断性） */
describe('表单记忆头部读取与淘汰（第 52 轮）', () => {
    let workDir = '';
    const mkFields = (n: number) => Array.from({ length: n }, (_, i) => ({
        key: `f${i}`, name: `f${i}`, type: 'text' as const, value: `v${i}`,
    }));

    beforeEach(async () => {
        workDir = await mkdtemp(path.join(tmpdir(), 'pw-form52-'));
    });

    afterEach(async () => {
        if (workDir) await rm(workDir, { recursive: true, force: true });
    });

    it('写出的 savedAt/fieldCount 一定落在头部窗口内（长 URL 也如此）', async () => {
        const file = formMemoryFile(workDir, 'u1', 'jsp.example.com', 'query');
        await writeFormMemory(file, {
            host: 'jsp.example.com',
            // JSP 老系统的查询页常把整段条件拼进 query，长度不可控
            url: 'https://jsp.example.com/list?' + 'cond=1&'.repeat(900),
            savedAt: 1_700_000_000_000,
            fields: mkFields(5),
        });
        const head = (await readFile(file)).subarray(0, FORM_MEMORY_HEADER_BYTES).toString('utf8');
        expect(head).toContain('"savedAt"');
        expect(head).toContain('"fieldCount"');
        expect(head.length).toBeLessThanOrEqual(FORM_MEMORY_HEADER_BYTES);
    });

    /**
     * 第 58 轮 R58-3（真实链路实测）：目录名经 safeSegment 把 `:` 换成 `_`，而 listing 旧实现
     * 直接拿目录名当 host，导致带端口地址（内网 8080/9090 极常见）与 currentHost 恒不相等 ——
     * 第 44 轮的跨站保护在这些页面永远判成「非本站记忆」，把别站条件当本站数据回填。
     */
    it('listing 的 host 用文件头原始值（带端口地址不再被目录名改写）', async () => {
        const host = '127.0.0.1:8080';
        const file = formMemoryFile(workDir, 'u1', host, 'query');
        // 目录名确实被消毒成 127.0.0.1_8080（路径本身不变，避免影响存量文件定位）
        expect(path.dirname(file).endsWith('127.0.0.1_8080')).toBe(true);
        await writeFormMemory(file, {
            host, url: `http://${host}/apply`, savedAt: 1_700_000_333_000, fields: mkFields(2),
        });

        const list = await listFormMemories(workDir, 'u1');
        expect(list[0].host).toBe(host);
        // 修复前这里是 false：item.host=`127.0.0.1_8080` ≠ currentHost
        const picked = selectFormMemory(list, { label: 'query', currentHost: host });
        expect(picked.hostMatched).toBe(true);
    });

    it('旧格式（头部无 host）整读兜底后仍回原始 host，不退化成目录名', async () => {
        const file = formMemoryFile(workDir, 'u1', 'legacy.example.com:9090', 'form');
        await mkdir(path.dirname(file), { recursive: true });
        // 无 fieldCount → 触发整读兜底分支；host 从正文取
        await writeFile(file, JSON.stringify({
            host: 'legacy.example.com:9090',
            url: 'https://legacy.example.com:9090/list?' + 'q'.repeat(1500),
            savedAt: 1_700_000_444_000,
            fields: mkFields(2),
        }, null, 2), 'utf-8');

        const list = await listFormMemories(workDir, 'u1');
        expect(list[0].host).toBe('legacy.example.com:9090');
        expect(list[0].fieldCount).toBe(2);
    });

    it('listing 只读头部，不解析正文（反向锁：头部与正文故意不一致）', async () => {
        const file = formMemoryFile(workDir, 'u1', 'a.com', 'form');
        await mkdir(path.dirname(file), { recursive: true });
        // 头部声称 7 个字段、正文实际 0 个：若 listing 仍整读正文就会得到 0，
        // 因此报 7 即证明它没有解析 fields
        await writeFile(file, JSON.stringify({
            savedAt: 1_700_000_111_000, fieldCount: 7, host: 'a.com', url: 'https://a.com/x', fields: [],
        }, null, 2), 'utf-8');

        const list = await listFormMemories(workDir, 'u1');
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ fieldCount: 7, savedAt: 1_700_000_111_000, readable: true });
        expect((await readFormMemory(file))?.fields).toHaveLength(0);
    });

    it('旧格式（无 fieldCount、长 URL 挤掉 savedAt）整读兜底并自愈', async () => {
        const file = formMemoryFile(workDir, 'u1', 'legacy.com', 'form');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            host: 'legacy.com',
            url: 'https://legacy.com/list?' + 'q'.repeat(1500),
            savedAt: 1_700_000_222_000,
            fields: mkFields(3),
        }, null, 2), 'utf-8');

        const list = await listFormMemories(workDir, 'u1');
        expect(list[0]).toMatchObject({ fieldCount: 3, savedAt: 1_700_000_222_000, readable: true });

        // 重写后回到纯头部路径
        await writeFormMemory(file, (await readFormMemory(file))!);
        const again = await listFormMemories(workDir, 'u1');
        expect(again[0]).toMatchObject({ fieldCount: 3, savedAt: 1_700_000_222_000, readable: true });
    });

    it('超限文件不再被当成「没有记忆」，而是标为不可用', async () => {
        const file = formMemoryFile(workDir, 'u1', 'big.com', 'form');
        await mkdir(path.dirname(file), { recursive: true });
        // 合法 JSON、头部字段齐全，但整文件超过 512KiB 整读上限
        await writeFile(file, JSON.stringify({
            savedAt: 1_700_000_333_000, fieldCount: 2, host: 'big.com', url: 'https://big.com/x',
            fields: [{ key: 'a', name: 'a', type: 'text', value: 'x'.repeat(MAX_FORM_MEMORY_BYTES) }],
        }), 'utf-8');

        expect(await readFormMemory(file)).toBeNull();
        const list = await listFormMemories(workDir, 'u1');
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ readable: false });
        expect(list[0]!.bytes).toBeGreaterThan(MAX_FORM_MEMORY_BYTES);
    });

    it('损坏文件标为不可用且字段数未知，不与「0 字段」混淆', async () => {
        const file = formMemoryFile(workDir, 'u1', 'broken.com', 'form');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, '{oops not json', 'utf-8');

        const list = await listFormMemories(workDir, 'u1');
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ readable: false, fieldCount: null, savedAt: 0 });
    });

    it('pruneFormMemories 按 mtime 保留最新并清掉空 host 目录', async () => {
        const base = Date.UTC(2026, 11, 1);
        for (let i = 0; i < 6; i++) {
            const host = `h${i}.com`;
            const file = formMemoryFile(workDir, 'u1', host, 'form');
            await writeFormMemory(file, {
                host, url: `https://${host}/`, savedAt: base + i * 1000, fields: mkFields(1),
            });
            // 越新的 i mtime 越大
            const stamp = new Date(base + i * 1000);
            await utimes(file, stamp, stamp);
        }

        const pruned = await pruneFormMemories(workDir, 'u1', 3);
        expect(pruned).toBe(3);
        const list = await listFormMemories(workDir, 'u1');
        expect(list.map((item) => item.host).sort()).toEqual(['h3.com', 'h4.com', 'h5.com']);

        // 被淘汰的 host 目录不该留下空壳
        const formsRoot = path.join(workDir, PLAYWRIGHT_STATE_DIR, 'forms', safeSegment('u1'));
        const hosts = (await readdir(formsRoot, { withFileTypes: true }))
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
        expect(hosts.sort()).toEqual(['h3.com', 'h4.com', 'h5.com']);
    });

    it('未超上限时 prune 不删任何东西', async () => {
        for (let i = 0; i < 4; i++) {
            const host = `keep${i}.com`;
            await writeFormMemory(formMemoryFile(workDir, 'u1', host, 'form'), {
                host, url: `https://${host}/`, savedAt: Date.now(), fields: mkFields(1),
            });
        }
        expect(await pruneFormMemories(workDir, 'u1', 10)).toBe(0);
        expect(await listFormMemories(workDir, 'u1')).toHaveLength(4);
    });

    it('目录不存在时 prune 与 listing 都安全退化', async () => {
        expect(await pruneFormMemories(workDir, 'ghost-user')).toBe(0);
        expect(await listFormMemories(workDir, 'ghost-user')).toEqual([]);
    });

    it('上限常量保持 200 份（放宽需同步改基准与文档）', () => {
        expect(MAX_FORM_MEMORY_FILES).toBe(200);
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