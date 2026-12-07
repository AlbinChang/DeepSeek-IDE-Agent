/**
 * agent-desktop MCP Worker 运行时装配。
 *
 * 把 DesktopMcpAdapter 的 Worker 启动器替换成 Electron utilityProcess 版本：
 * MCP Client 与它拉起的 agent-desktop CLI 全部跑在独立进程里，卡死时连进程树
 * 一起杀掉重建，主进程只负责监督。
 */

import { app } from 'electron';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { DesktopMcpAdapter } from '@/services/DesktopMcpAdapter.js';
import { UtilityProcessDesktopSpawner } from './utility-process-desktop-spawner.js';

/** 定位 agentDesktopMcpWorker.cjs（开发与打包两种布局） */
export function resolveDesktopWorkerEntry(): string | null {
    const candidates = app.isPackaged
        ? [
            path.join(process.resourcesPath, 'workers', 'agentDesktopMcpWorker.cjs'),
            path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
            path.join(app.getAppPath(), 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
        ]
        : [
            path.join(app.getAppPath(), 'dist', 'workers', 'agentDesktopMcpWorker.cjs'),
        ];
    return candidates.find((candidate) => existsSync(candidate)) || null;
}

let configured = false;

/** 注入 utilityProcess 版 Worker 启动器；找不到 bundle 时回退到 adapter 内置的 child_process 版本 */
export function configureDesktopWorkerRuntime(): void {
    if (configured) return;
    configured = true;

    const entry = resolveDesktopWorkerEntry();
    if (!entry) {
        console.warn(
            '[DesktopRuntime] agentDesktopMcpWorker.cjs not found; '
            + 'falling back to child_process worker (run `pnpm run build:desktop-worker`).',
        );
        return;
    }

    DesktopMcpAdapter.configureWorkerRuntime({
        entry,
        spawner: new UtilityProcessDesktopSpawner({ entry, env: process.env }),
    });
    console.log('[DesktopRuntime] Using utilityProcess agent-desktop worker:', entry);
}

/** 退出前释放所有 agent-desktop worker */
export async function shutdownDesktopWorkers(): Promise<void> {
    try {
        await DesktopMcpAdapter.getInstance().shutdown();
    } catch (error) {
        console.warn('[DesktopRuntime] Shutdown failed:', error);
    }
}
