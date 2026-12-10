import { app } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AgentSessionManager } from '@/session/AgentSessionManager.js';
import { SessionStore } from '@/session/SessionStore.js';
import { CONFIG_ROOT, PROJECT_ROOT, SERVER_SRC } from '../index.js';
import { UtilityProcessAgentSpawner } from './utility-process-agent-spawner.js';

let manager: AgentSessionManager | undefined;

export function resolveAgentWorkerEntry(): string | null {
    const candidates = app.isPackaged
        ? [
            path.join(process.resourcesPath, 'workers', 'agentWorker.cjs'),
            path.join(process.resourcesPath, 'workers', 'agentWorker.js'),
            path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'workers', 'agentWorker.cjs'),
            path.join(app.getAppPath(), 'dist', 'workers', 'agentWorker.cjs'),
        ]
        : [path.join(app.getAppPath(), 'dist', 'workers', 'agentWorker.cjs')];
    return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

export function peekAgentSessionManager(): AgentSessionManager | undefined {
    // 工作区切换门禁不得为了“检查任务”而创建新的 Agent runtime/worker。
    return manager;
}

export function getAgentSessionManager(): AgentSessionManager {
    if (manager) return manager;
    const entry = resolveAgentWorkerEntry();
    if (!entry) throw new Error('agentWorker.cjs not found; run pnpm run build:agent-worker');
    manager = new AgentSessionManager({
        store: new SessionStore({ rootDir: path.join(app.getPath('userData'), 'agent-sessions') }),
        spawner: new UtilityProcessAgentSpawner({ entry, env: process.env }),
        paths: { serverRoot: SERVER_SRC, projectRoot: PROJECT_ROOT, configRoot: CONFIG_ROOT },
        onEvent: undefined,
    });
    return manager;
}

export function configureAgentSessionRuntime(onEvent: ConstructorParameters<typeof AgentSessionManager>[0]['onEvent']): AgentSessionManager {
    if (manager) {
        manager.setOnEvent(onEvent);
        return manager;
    }
    const entry = resolveAgentWorkerEntry();
    if (!entry) throw new Error('agentWorker.cjs not found; run pnpm run build:agent-worker');
    manager = new AgentSessionManager({
        store: new SessionStore({ rootDir: path.join(app.getPath('userData'), 'agent-sessions') }),
        spawner: new UtilityProcessAgentSpawner({ entry, env: process.env }),
        paths: { serverRoot: SERVER_SRC, projectRoot: PROJECT_ROOT, configRoot: CONFIG_ROOT },
        onEvent,
    });
    return manager;
}

export async function shutdownAgentSessionRuntime(): Promise<void> {
    await manager?.shutdown();
    manager = undefined;
}
