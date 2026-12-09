import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const fixtureDir = fileURLToPath(new URL('./legacy-ui-fixtures', import.meta.url));

const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
};

describe.sequential('Legacy JSP/DWR UI fixture', () => {
    let server: Server;
    let browser: Browser;
    let baseUrl: string;

    beforeAll(async () => {
        server = createServer(async (request, response) => {
            const url = new URL(request.url || '/', 'http://127.0.0.1');
            if (url.pathname === '/dwr/jsonrpc') {
                setTimeout(() => {
                    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
                    response.end(JSON.stringify({ value: 42 }));
                }, 650);
                return;
            }

            const relative = url.pathname === '/' ? 'frameset.html' : url.pathname.replace(/^\/+/, '');
            const file = path.resolve(fixtureDir, relative);
            if (!file.startsWith(path.resolve(fixtureDir) + path.sep)) {
                response.writeHead(403);
                response.end('forbidden');
                return;
            }
            try {
                const body = await readFile(file);
                response.writeHead(200, {
                    'content-type': mime[path.extname(file)] || 'application/octet-stream',
                });
                response.end(body);
            } catch {
                response.writeHead(404);
                response.end('not found');
            }
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        browser = await chromium.launch({ headless: true });
    });

    afterAll(async () => {
        await browser?.close();
        await new Promise<void>((resolve, reject) => {
            server?.close((error) => error ? reject(error) : resolve());
        });
    });

    it('handles frameset + nested iframe + slow DWR + popup + confirm', async () => {
        const page = await browser.newPage();
        const dialogs: string[] = [];
        page.on('dialog', async (dialog) => {
            dialogs.push(dialog.message());
            await dialog.accept();
        });

        await page.goto(`${baseUrl}/frameset.html`, { waitUntil: 'load' });
        const main = page.frame({ name: 'main' });
        expect(main).not.toBeNull();

        await main!.locator('#dwr-submit').click();
        await main!.waitForFunction(
            () => document.querySelector('#result')?.textContent === 'DWR:42',
            null,
            { timeout: 5000 },
        );

        const detail = main!.childFrames()[0];
        expect(detail).toBeTruthy();
        await detail.locator('#nested-action').click();
        await detail.waitForFunction(
            () => document.querySelector('#nested-result')?.textContent === 'approved',
            null,
            { timeout: 3000 },
        );

        const popupPromise = page.waitForEvent('popup');
        await main!.locator('#open-popup').click();
        const popup = await popupPromise;
        await popup.waitForLoadState('load');
        expect(await popup.locator('#popup-message').textContent()).toBe('popup-ready');

        await main!.locator('#confirm').click();
        await main!.waitForFunction(
            () => document.querySelector('#result')?.textContent === 'confirmed',
            null,
            { timeout: 3000 },
        );
        expect(dialogs).toContain('确认提交?');
        await page.close();
    });
});
