/**
 * 第 62 轮探针（不入库）：真实宿主链路复验「宿主对象结果体积硬顶」+ 第 60 轮遗留取证。
 * 运行：cd server && npx vitest run src/services/__pw62probe.test.ts
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserMcpAdapter } from './BrowserMcpAdapter.js';
import { ChildProcessPlaywrightSpawner } from './childProcessPlaywrightSpawner.js';

const ENTRY = path.resolve(process.cwd(), '..', 'electron', 'dist', 'workers', 'playwrightMcpWorker.cjs');
const SITE = 'C:/Users/zhang/AppData/Local/Temp/pw62-site';
const RUN = 'C:/Users/zhang/AppData/Local/Temp/pw62-run';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const USER = 'pw62';
const J = (v: unknown) => JSON.stringify(v);

function write(name: string, html: string): string {
    if (!existsSync(SITE)) mkdirSync(SITE, { recursive: true });
    const file = path.join(SITE, name);
    writeFileSync(file, html, 'utf-8');
    return file;
}
const url = (name: string) => 'file:///' + path.join(SITE, name).replace(/\\/g, '/');

/**
 * 宽表 + 超长单元格（贴现利率矩阵/贸易单据表的常见形态）：
 * 120 列 × 每格 300 字备注，3 页分页（下一页切换 tbody）。
 */
function wideTablePage(): string {
    const cols = 120;
    const long = 'BEIZHU'.repeat(50); // 300 字
    const head = Array.from({ length: cols }, (_, i) => `列名-${i}-${long.slice(0, 40)}`).join('</th><th>');
    const row = (r: number) => '<tr>' + Array.from({ length: cols }, (_, c) => `<td>R${r}C${c}-${long}</td>`).join('') + '</tr>';
    const mk = (n: number, off: number) => Array.from({ length: n }, (_, i) => row(i + off)).join('\n');
    return `<!doctype html><html><head><meta charset="utf-8"><title>wide</title></head><body>
<table id="matrix"><thead><tr><th>${head}</th></tr></thead>
<tbody id="body">${mk(4, 0)}</tbody></table>
<button class="next" onclick="document.getElementById('body').innerHTML=window.__p2">NEXT</button>
<script>window.__p2 = ${JSON.stringify(mk(4, 4))};</script></body></html>`;
}

/** 时间区间：原生 date 起止 + ElementUI 日历面板（点格子才落值） */
function dateRangePage(): string {
    return `<!doctype html><html><head><meta charset="utf-8"><title>date</title></head><body>
<input type="date" id="d1"><input type="date" id="d2">
<div id="out">-</div>
<div id="panel">
  <div class="cell" data-d="2026-05-05">05</div>
  <div class="cell" data-d="2026-05-07">07</div>
</div>
<input type="text" id="ranged" readonly placeholder="pick">
<script>
document.getElementById('d1').addEventListener('change', function(){ document.getElementById('out').textContent = this.value + '~' + document.getElementById('d2').value; });
document.getElementById('d2').addEventListener('change', function(){ document.getElementById('out').textContent = document.getElementById('d1').value + '~' + this.value; });
var pick = [];
document.querySelectorAll('.cell').forEach(function (c) {
  c.addEventListener('click', function () {
    pick.push(c.getAttribute('data-d'));
    if (pick.length === 2) { document.getElementById('ranged').value = pick[0] + ' ~ ' + pick[1]; }
  });
});
</script></body></html>`;
}

/** 主文档 + 同源子帧，子帧内放一个读 cookie 的容器（第 60 轮遗留：注入登录态后子帧可见性） */
function frameCookiePage(): string {
    return `<!doctype html><html><head><meta charset="utf-8"><title>frame-cookie</title></head><body>
<div id="hostCookie">-</div>
<iframe id="grid-frame" src="child.html"></iframe></body></html>`;
}
function childCookiePage(): string {
    return `<!doctype html><html><head><meta charset="utf-8"><title>child</title></head><body>
<div id="childCookie">-</div>
<script>document.getElementById('childCookie').textContent = document.cookie || 'EMPTY';</script></body></html>`;
}

let adapter: BrowserMcpAdapter;

async function call(tool: string, params: Record<string, unknown> = {}, ms = 200_000): Promise<any> {
    return await Promise.race([
        adapter.executeTool(`playwright__${tool}`, params, USER, RUN, { sessionId: 'pw62' }),
        new Promise((res) => setTimeout(() => res({ __probe: 'host-timeout' }), ms)),
    ]);
}

describe.skipIf(!existsSync(ENTRY) || (!existsSync(CHROME) && !existsSync(EDGE)))('R62 宿主回灌体积与遗留项', () => {
    beforeAll(async () => {
        if (!existsSync(RUN)) mkdirSync(RUN, { recursive: true });
        write('wide.html', wideTablePage());
        write('date.html', dateRangePage());
        write('host.html', frameCookiePage());
        write('child.html', childCookiePage());
        adapter = BrowserMcpAdapter.getInstance();
        BrowserMcpAdapter.configureWorkerRuntime({ spawner: new ChildProcessPlaywrightSpawner({ entry: ENTRY, env: process.env }) });
        await adapter.connect(USER, RUN, { sessionId: 'pw62' });
    }, 200_000);

    afterAll(async () => {
        try { await adapter.disconnect(USER, RUN, { sessionId: 'pw62' }); } catch { /* ignore */ }
    });

    it('V1 collect_table 宽表+长单元格的回灌体积（修复前预估数十万字符）', async () => {
        await call('browser_navigate', { url: url('wide.html') });
        const r = await call('browser_collect_table', {
            tableSelector: '#matrix', maxPages: 2, maxRows: 50, pageWaitMs: 2000, deadlineMs: 60_000,
        });
        const objChars = JSON.stringify(r).length;
        const textChars = String(r?.text || '').length;
        const headersChars = JSON.stringify(r?.headers || []).length;
        console.log('V1 ' + J({
            status: r?.status, pages: r?.pages, rows: r?.rows, headerCount: r?.headerCount,
            headersReturned: Array.isArray(r?.headers) ? r.headers.length : null,
            longestHeader: (r?.headers || []).reduce((m: number, h: string) => Math.max(m, h.length), 0),
            textChars, headersChars, objChars,
            hasEllipsis: String(r?.text || '').includes('(+'),
            fileExists: !!r?.file && existsSync(r.file),
            fileBytes: r?.file && existsSync(r.file) ? (await import('node:fs')).statSync(r.file).size : 0,
        }));
        // 原值必须仍在 CSV 里（只压回灌形态，不改数据）
        if (r?.file && existsSync(r.file)) {
            const raw = (await import('node:fs')).readFileSync(r.file, 'utf-8');
            console.log('V1-CSV ' + J({ csvChars: raw.length, keepsFullCell: raw.includes('BEIZHU'.repeat(50)) }));
        }
    }, 300_000);

    it('V2 cookie_status 多域名场景的 domains 硬顶与 domainCount 真值', async () => {
        // 注入 60 个子域 cookie（模拟 SSO 多子域）
        const inject = await call('browser_evaluate', {
            function: `async () => { for (let i = 0; i < 60; i += 1) { document.cookie = 'c' + i + '=v' + i + '; path=/'; } return document.cookie.split(';').length; }`,
        });
        const saved = await call('browser_cookie_save', { label: 'default' });
        const st = await call('browser_cookie_status', { label: 'default' });
        console.log('V2 ' + J({
            inject, saveStatus: saved?.status, status: st?.status, saved: st?.saved,
            domainsReturned: Array.isArray(st?.summary?.domains) ? st.summary.domains.length : null,
            domainCount: st?.summary?.domainCount,
            objChars: JSON.stringify(st).length,
            textHasEllipsis: String(st?.text || '').includes('…'),
        }));
    }, 240_000);

    it('V3 form_recall missingFrame 截断与计数（长 key 表单）', async () => {
        await call('browser_navigate', { url: url('date.html') });
        const rem = await call('browser_form_remember', { label: 'v3' });
        console.log('V3-remember ' + J({ status: rem?.status, fieldCount: rem?.fieldCount, chars: JSON.stringify(rem).length }));
        const rec = await call('browser_form_recall', { label: 'v3' });
        console.log('V3-recall ' + J({
            status: rec?.status, applied: rec?.applied, hostMatched: rec?.hostMatched,
            missing: Array.isArray(rec?.missing) ? rec.missing.length : null,
            missingFrame: Array.isArray(rec?.missingFrame) ? rec.missingFrame.length : null,
            missingFrameCount: rec?.missingFrameCount, chars: JSON.stringify(rec).length,
        }));
    }, 200_000);

    it('E1 时间区间：原生 date 与自研面板（现状复验，决定是否需编排）', async () => {
        await call('browser_navigate', { url: url('date.html') });
        const native = await call('browser_evaluate', {
            function: "() => { const set = (id, v) => { const el = document.getElementById(id); el.value = v; const w = el.ownerDocument.defaultView; el.dispatchEvent(new w.Event('change', { bubbles: true })); }; set('d1', '2026-05-01'); set('d2', '2026-05-09'); return document.getElementById('out').textContent; }",
        });
        const panel = await call('browser_evaluate', {
            function: "() => { document.querySelectorAll('.cell').forEach(c => c.click()); return document.getElementById('ranged').value; }",
        });
        console.log('E1 ' + J({ native, panel }));
    }, 200_000);

    it('E2 --storage-state 注入后同源 iframe 能否读到 cookie（第 60 轮遗留）', async () => {
        const st = await call('browser_cookie_status', { label: 'default' });
        console.log('E2-pre ' + J({ saved: st?.saved, cookieCount: st?.summary?.cookieCount }));
        await call('browser_navigate', { url: url('host.html') });
        const both = await call('browser_evaluate', {
            function: "() => { const host = document.cookie || 'EMPTY'; let child = 'N/A'; try { const d = document.querySelector('#grid-frame').contentDocument; child = d && d.getElementById('childCookie') ? d.getElementById('childCookie').textContent : 'NO-EL'; } catch (e) { child = 'THREW:' + e.name; } return { host, child, hostLen: host.length }; }",
        });
        console.log('E2 ' + J({ both: both?.result ?? both, text: String(both?.text || both?.message || '').slice(0, 300) }));
    }, 200_000);
});
