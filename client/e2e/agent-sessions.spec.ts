import { expect, test } from '@playwright/test';
async function emit(page: import('@playwright/test').Page, sessionId: string, event: any) {
    await page.evaluate(({ sessionId, event }) => (window as any).__agentSessionTest.emit(sessionId, event), { sessionId, event });
}
test('真实 App 新建/切换会话，两会话后台并行且消息 TODO 草稿不串', async ({ page }) => {
    page.on('pageerror', error => console.error('[agent-session-e2e]', error));
    page.on('console', message => { if (message.type() === 'error')
            console.error('[agent-session-console]', message.text());
    });
    await page.goto('/?scenario=agent-sessions');
    const select = page.getByTestId('session-select');
    await expect(select).toHaveValue('session-1');
    const input = page.getByTestId('agent-chat-input');
    await input.fill('未发送的会话一草稿');
    await page.getByTestId('new-session-button').click();
    await expect(select).not.toHaveValue('session-1');
    const secondSession = await select.inputValue();
    await input.fill('第二个后台任务');
    await page.getByTitle('发送消息').click();
    await emit(page, secondSession, { type: 'annotation', method: 'todo/update', params: { todos: [{ id: 'todo-two', title: '第二会话 TODO', status: 'in-progress' }] } });
    await emit(page, secondSession, { type: 'text', content: '第二会话回复' });
    await expect(page.getByText('第二会话回复', { exact: true })).toBeVisible();
    await expect(page.getByText('第二会话 TODO', { exact: true })).toBeVisible();
    await select.selectOption('session-0');
    await expect(input).toHaveValue('');
    await input.fill('第一个后台任务');
    await page.getByTitle('发送消息').click();
    await emit(page, 'session-0', { type: 'text', content: '第一会话开始' });
    await expect(page.getByText('第一会话开始', { exact: true })).toBeVisible();
    // 两个 stream 均未 done；切走只改变视图，后台继续接收。
    await select.selectOption(secondSession);
    await expect(page.getByText('第二会话回复', { exact: true })).toBeVisible();
    await emit(page, 'session-0', { type: 'text', content: '，后台继续完成' });
    await expect(page.getByText('第一会话开始，后台继续完成', { exact: true })).toHaveCount(0);
    await expect(page.getByText('第二会话 TODO', { exact: true })).toBeVisible();
    await select.selectOption('session-0');
    await expect(page.getByText('第一会话开始，后台继续完成', { exact: true })).toBeVisible();
    await expect(page.getByText('第二会话 TODO', { exact: true })).toHaveCount(0);
    await select.selectOption('session-1');
    await expect(input).toHaveValue('未发送的会话一草稿');
});
test('真实 App 第 101 个会话按 createdAt 淘汰最旧项并保持 100 上限', async ({ page }) => {
    await page.goto('/?scenario=agent-sessions&count=100');
    const select = page.getByTestId('session-select');
    await expect(select.locator('option')).toHaveCount(100);
    await page.getByTestId('new-session-button').click();
    await expect(select.locator('option')).toHaveCount(100);
    await expect(select.locator('option[value="session-0"]')).toHaveCount(0);
    await expect(select.locator('option[value="session-1"]')).toHaveCount(1);
});
