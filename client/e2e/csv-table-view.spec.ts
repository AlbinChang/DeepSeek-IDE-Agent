import { expect, test } from '@playwright/test';
const longSuffix = 'END-OF-LONG-CELL-0123456789-abcdefghijklmnopqrstuvwxyz';
const longValue = ['第一行：长单元格内容开始',
    `第二行：${'segment-'.repeat(60)}${longSuffix}`,
    '第三行：最后一行仍然完整',].join('\n');
test('长多行单元格可查看、完整复制，Escape 关闭并恢复焦点', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/?scenario=small');
    const cell = page.getByRole('button', { name: '查看第 1 行第 2 列的完整值' });
    await cell.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('pre')).toHaveText(longValue);
    await expect(dialog.locator('pre')).toContainText(longSuffix);
    await expect(dialog.locator('pre')).toContainText('第三行：最后一行仍然完整');
    await page.getByRole('button', { name: '复制完整值' }).click();
    await expect(page.getByRole('status')).toHaveText('已复制');
    const copiedValue = await page.evaluate(() => navigator.clipboard.readText());
    // Windows 系统剪贴板会将 LF 规范化为 CRLF；比较完整内容时统一换行符。
    expect(copiedValue.replace(/\r\n/g, '\n')).toBe(longValue);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(cell).toBeFocused();
});
test('50,000 行表格按行页加载，页内虚拟滚动且 DOM 行数有界', async ({ page }) => { await page.goto('/?scenario=large');
    const bodyRows = page.locator('[data-testid="csv-virtualized-table"] tbody tr');
    await expect(page.getByRole('button', { name: '查看第 1 行第 1 列的完整值' })).toBeVisible();
    expect(await bodyRows.count()).toBeGreaterThan(0);
    expect(await bodyRows.count()).toBeLessThan(100);
    const scroller = page.locator('[data-testid="csv-virtualized-table"] [data-testid="virtuoso-scroller"]');
    await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight;
    });
    const pageLastCell = page.getByRole('button', { name: '查看第 500 行第 1 列的完整值' });
    await expect(pageLastCell).toBeVisible();
    await expect(pageLastCell).toHaveText('500');
    expect(await bodyRows.count()).toBeLessThan(100);
    await page.getByRole('button', { name: '下一页行' }).click();
    const nextPageCell = page.getByRole('button', { name: '查看第 501 行第 1 列的完整值' });
    await expect(nextPageCell).toBeVisible();
    await expect(nextPageCell).toHaveText('501');
    await expect(page.getByText(/50000 行 × 2 列/)).toBeVisible();
    expect(await bodyRows.count()).toBeLessThan(100);
});
