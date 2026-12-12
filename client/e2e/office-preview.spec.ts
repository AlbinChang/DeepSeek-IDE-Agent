import { expect, test } from '@playwright/test';

/**
 * Office 只读预览 E2E：渲染真实文档（e2e-fixtures 下由 officecli 生成），
 * 验证版面渲染结果与「只读」边界，而不是只断言组件挂载。
 */

test('docx 预览渲染正文、表格与只读标识', async ({ page }) => {
    await page.goto('/?scenario=office-docx');

    await expect(page.getByText('只读预览')).toBeVisible();
    await expect(page.getByText('季度经营报告')).toBeVisible();
    await expect(page.getByText('本季度收入 1280 万元，同比增长 18%，毛利率 42%。')).toBeVisible();
    await expect(page.getByText('供应链成本仍高于目标 3 个百分点')).toBeVisible();

    // 渲染器自身输出：分页 section + 表格
    await expect(page.locator('.docx-preview-wrapper table')).toHaveCount(1);
    await expect(page.locator('.docx-preview-wrapper article').first()).toBeVisible();
    // 只读边界：没有任何可编辑容器
    await expect(page.locator('[contenteditable="true"]')).toHaveCount(0);
});

test('xlsx 预览渲染表头与数据行，并支持工作表切换', async ({ page }) => {
    await page.goto('/?scenario=office-xlsx');

    await expect(page.getByText('只读预览')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '月份' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '收入' })).toBeVisible();
    await expect(page.getByRole('cell', { name: '10月' })).toBeVisible();
    await expect(page.getByRole('cell', { name: '420' })).toBeVisible();
    await expect(page.getByRole('button', { name: '汇总' })).toBeVisible();

    await page.getByRole('button', { name: '汇总' }).click();
    await expect(page.getByRole('cell', { name: '华东' })).toBeVisible();

    const rows = page.locator('tbody tr');
    expect(await rows.count()).toBeGreaterThan(0);
    expect(await rows.count()).toBeLessThan(100);
});

test('pptx 预览渲染每页标题文本', async ({ page }) => {
    await page.goto('/?scenario=office-pptx');

    await expect(page.getByText('只读预览')).toBeVisible();
    // UMD 资源（约 1.76MB）在 dev 环境首次按需加载，给渲染留足超时。
    const slideTimeout = { timeout: 20_000 };
    // 样本第一页同时有标题占位与形状文本，可能出现同名节点，取首个即可。
    await expect(page.getByText('Q4 经营报告').first()).toBeVisible(slideTimeout);
    await expect(page.getByText('收入结构：企业客户占 62%').first()).toBeVisible(slideTimeout);
    await expect(page.getByText('下一步：供应链降本 3pct').first()).toBeVisible(slideTimeout);
});

test('文件读取失败时给出可读错误而不是空白页', async ({ page }) => {
    await page.goto('/?scenario=office-error');

    await expect(page.getByText('文件读取失败')).toBeVisible();
    await expect(page.getByText('文件不存在（E2E 模拟）')).toBeVisible();
    await expect(page.locator('.docx-preview-wrapper')).toHaveCount(0);
});