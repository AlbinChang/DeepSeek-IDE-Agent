import type { LikeC4Snapshot } from '@/likec4/LikeC4Assets.js';
export const LIKEC4_WORKER_PROTOCOL_VERSION = 1;
export type MainToLikeC4WorkerMessage = {
    type: 'likec4.watch';
    root: string;
    sessionId?: string;
} | { type: 'likec4.refresh';
    requestId: string;
} | { type: 'likec4.shutdown';
};
export type LikeC4WorkerToMainMessage = {
    type: 'worker.ready';
    protocolVersion: number;
    pid: number;
} | { type: 'likec4.snapshot';
    snapshot: LikeC4Snapshot;
    requestId?: string;
} | { type: 'worker.error';
    requestId?: string;
    message: string;
};
export function isLikeC4WorkerToMainMessage(value: unknown): value is LikeC4WorkerToMainMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as LikeC4WorkerToMainMessage;
    if (message.type === 'worker.ready') {
        return message.protocolVersion === LIKEC4_WORKER_PROTOCOL_VERSION && Number.isInteger(message.pid);
    }
    if (message.type === 'worker.error')
        return typeof message.message === 'string';
    if (message.type === 'likec4.snapshot') { const snapshot = message.snapshot;
        return Boolean(snapshot && typeof snapshot.root === 'string'
            && Array.isArray(snapshot.views) && Array.isArray(snapshot.errors)
            && (snapshot.views.length === 0 || (snapshot.modelData && typeof snapshot.modelData === 'object')));
    }
    return false;
}
