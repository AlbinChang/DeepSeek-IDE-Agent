import { expect, test } from '@playwright/test';
test('AI 代码检视到人工确认提交形成完整闭环', async ({ page }) => { const zeroSizedWarnings: string[] = [];
    page.on('pageerror', error => console.error('[E2E pageerror]', error.stack || error.message));
    page.on('console', (message) => { if (message.type() === 'error' || message.type() === 'warning')
            console.error('[E2E console]', message.text());
        if (message.text().includes('react-virtuoso') && message.text().includes('Zero-sized element')) {
            zeroSizedWarnings.push(message.text());
        }
    });
    await page.addInitScript(() => { const events: Array<{ type: string;
            detail: unknown;
        }> = [];
        (window as any).__sourceControlEvents = events;
        for (const type of ['ui:file:select', 'ui:git:commit-review']) {
            window.addEventListener(type, event => events.push({ type, detail: (event as CustomEvent).detail }));
        }
    });
    await page.setViewportSize({ width: 240, height: 800 });
    await page.goto('/?scenario=git&root=/repo');
    await expect(page.getByRole('region', { name: '工作区修改，1 个文件' })).toBeVisible();
    await expect(page.getByRole('region', { name: '未跟踪，1 个文件' })).toBeVisible();
    await expect(page.getByRole('region', { name: '已暂存，0 个文件' })).toHaveCount(0);
    await expect(page.locator('.sc-merge-details')).not.toHaveAttribute('open', '');
    await expect(page.locator('.sc-view-tabs svg, .sc-merge-details svg')).toHaveCount(0);
    await page.getByRole('button', { name: '查看 new.ts 的未跟踪差异' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__sourceControlEvents.length)).toBe(1);
    const fileEvent = await page.evaluate(() => (window as any).__sourceControlEvents[0]);
    expect(fileEvent).toEqual({ type: 'ui:file:select',
        detail: { path: 'new.ts', mode: 'diff', diffScope: 'untracked' }, });
    await expect(page.locator('.git-diff-viewer, .git-monaco-diff')).toHaveCount(0);
    const worktree = page.locator('.sc-file-item[data-group="unstaged"][data-path="agent.ts"]');
    await worktree.getByRole('button', { name: '查看 agent.ts 的工作区修改差异' }).hover();
    await worktree.getByRole('button', { name: '暂存' }).click();
    await expect(page.getByRole('region', { name: '已暂存，1 个文件' })).toBeVisible();
    await expect(page.getByRole('region', { name: '工作区修改，0 个文件' })).toHaveCount(0);
    await page.getByRole('button', { name: 'AI 生成' }).click();
    const message = page.getByRole('textbox', { name: '提交信息' });
    await expect(message).toHaveValue('feat: review agent generated changes');
    await expect(message).toHaveClass(/has-content/);
    await message.fill('fix: reviewed agent changes');
    await page.getByRole('button', { name: /提交已暂存更改/ }).click();
    await expect(page.getByRole('region', { name: '已暂存，0 个文件' })).toHaveCount(0);
    await expect(message).toHaveValue('');
    const overflow = await page.evaluate(() => { const sourceControl = document.querySelector('.source-control')!;
        return document.documentElement.scrollWidth > window.innerWidth
            || sourceControl.scrollWidth > sourceControl.clientWidth;
    });
    expect(overflow).toBe(false);
    const calls = await page.evaluate(() => (window as any).__gitCalls);
    expect(calls.find((call: any) => call.method === 'generate').params.expectedRevision).toBe('rev-2');
    expect(calls.find((call: any) => call.method === 'commit').params).toMatchObject({
        message: 'fix: reviewed agent changes', expectedRevision: 'rev-2', });
    expect(calls.filter((call: any) => call.method === 'stage')).toHaveLength(1);
    expect(calls.filter((call: any) => call.method === 'diff')).toHaveLength(0);
    expect(zeroSizedWarnings).toEqual([]);
});
test('分页加载更多保留强 revision 并用于后续写操作', async ({ page }) => { await page.setViewportSize({ width: 320, height: 800 });
    await page.goto('/?scenario=git-paged&root=/repo');
    await expect(page.getByText('已加载 2 / 3')).toBeVisible();
    await expect(page.getByRole('button', { name: '查看 third.ts 的工作区修改差异' })).toHaveCount(0);
    await page.getByRole('button', { name: '加载更多' }).click();
    await expect(page.getByText('已加载 3 / 3')).toBeVisible();
    const third = page.locator('.sc-file-item[data-group="unstaged"][data-path="third.ts"]');
    await third.getByRole('button', { name: '查看 third.ts 的工作区修改差异' }).hover();
    await third.getByRole('button', { name: '暂存' }).click();
    await expect(page.getByRole('region', { name: '已暂存，1 个文件' })).toBeVisible();
    const calls = await page.evaluate(() => (window as any).__gitCalls);
    expect(calls.find((call: any) => call.method === 'statusPage' && call.params.offset === 2)?.params).toEqual({
        root: '/repo', offset: 2, limit: 200, summaryOnly: true, });
    expect(calls.find((call: any) => call.method === 'stage')?.params).toMatchObject({
        paths: ['third.ts'], expectedRevision: 'rev-1', });
    const pageResponse = calls.find((call: any) => call.method === 'statusPage' && call.params.offset === 2);
    expect(pageResponse.params.summaryOnly).toBe(true);
});
