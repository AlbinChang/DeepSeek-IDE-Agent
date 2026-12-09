import * as path from 'node:path';
import { app, ipcMain } from 'electron';

import { CLIENT_DIST, ELECTRON_ROOT, PRELOAD_PATH } from '../index.js';
import { LikeC4Runtime } from './LikeC4Runtime.js';

let runtime: LikeC4Runtime | undefined;

function workerEntry(): string {
    return app.isPackaged
        ? path.join(process.resourcesPath, 'workers', 'likec4Worker.cjs')
        : path.join(ELECTRON_ROOT, 'dist', 'workers', 'likec4Worker.cjs');
}

export function configureLikeC4Runtime(): LikeC4Runtime {
    if (runtime) return runtime;
    const e2eUrl = app.isPackaged ? undefined : process.env.ELECTRON_E2E_URL;
    const isDev = !app.isPackaged && (process.argv.includes('--dev') || process.env.NODE_ENV === 'development');
    const devUrl = e2eUrl || (isDev ? `http://localhost:${process.env.VITE_DEV_PORT || '5174'}` : undefined);
    runtime = new LikeC4Runtime({
        workerEntry: workerEntry(),
        preloadPath: PRELOAD_PATH,
        rendererIndex: path.join(CLIENT_DIST, 'index.html'),
        devUrl,
    });
    return runtime;
}

export function registerLikeC4Ipc(): void {
    const current = configureLikeC4Runtime();
    ipcMain.handle('likec4:getSnapshot', (_event, root: string) => current.getSnapshot(root) || null);
    ipcMain.handle('likec4:refresh', (_event, root: string) => {
        current.refresh(root);
        return { success: true };
    });
}

export function getLikeC4Runtime(): LikeC4Runtime | undefined {
    return runtime;
}

export async function shutdownLikeC4Runtime(): Promise<void> {
    await runtime?.shutdown();
    runtime = undefined;
}
