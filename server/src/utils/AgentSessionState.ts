import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const AGENT_SESSION_STATE_DIRS = ['todo', 'memory', 'evaluation', 'journal', 'responses', 'command'] as const;

export function getAgentSessionStateDir(kind: typeof AGENT_SESSION_STATE_DIRS[number]): string | null {
    const sessionDir = process.env.AGENT_SESSION_DIR;
    return sessionDir ? path.join(sessionDir, kind) : null;
}

export function resolveAgentStateRoot(workspaceRoot: string, kind: typeof AGENT_SESSION_STATE_DIRS[number]): string {
    return getAgentSessionStateDir(kind) || workspaceRoot;
}

/** Missing state is empty; malformed JSON and permission/I/O failures remain explicit. */
export async function readJsonState(filePath: string): Promise<unknown> {
    let contents: string;
    try {
        contents = await fs.readFile(filePath, 'utf8');
    } catch (error: any) {
        if (error?.code === 'ENOENT') return undefined;
        throw error;
    }
    try {
        return JSON.parse(contents);
    } catch (error) {
        throw new Error(`Invalid JSON state file ${filePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
}

const RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120];

export async function writeJsonStateAtomic(filePath: string, value: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(temporary, JSON.stringify(value, null, 2), 'utf8');
        for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
            try {
                await fs.rename(temporary, filePath);
                break;
            } catch (error: any) {
                if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === RENAME_RETRY_DELAYS_MS.length) {
                    throw error;
                }
                await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
            }
        }
    } finally {
        await fs.unlink(temporary).catch(() => undefined);
    }
}
