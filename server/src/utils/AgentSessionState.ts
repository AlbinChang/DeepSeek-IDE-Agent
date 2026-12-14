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

/**
 * 把不可用的状态文件移到一边（`*.corrupt-<ts>`），让调用方按“无状态”继续。
 *
 * 用于会话历史这类“坏文件会永久阻断主流程”的场景：每轮对话都会读取该文件，
 * 一次损坏（旧版本格式、手工编辑、异常中断）不应让对话再也起不来。
 */
export async function quarantineStateFile(filePath: string, reason: unknown): Promise<void> {
    const backup = `${filePath}.corrupt-${Date.now()}`;
    try {
        await fs.rename(filePath, backup);
    } catch {
        // 备份失败（文件已被删/无权限）不阻断，调用方仍按空状态继续。
    }
    console.warn(
        `[AgentSessionState] 状态文件不可用，已隔离为 ${backup}：`,
        reason instanceof Error ? reason.message : String(reason),
    );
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

/**
 * 同一状态文件的「读 → 改 → 写」串行化队列。
 *
 * 背景（第 75/76 轮）：状态文件都是 getX() → 修改 → writeJsonStateAtomic() 三段式，
 * 原子写只保证单次写不出半个文件，不保证两次「读-改-写」不互相覆盖。并发来源真实存在：
 * Agent 并行工具调用（todo）、并发对话/双会话同工作区（记忆文件）。
 *
 * 约定：队列按文件绝对路径分桶；前一个任务失败不阻断后续（链上先吞异常）；
 * 跑完即删键，不按会话无限增长。任务内部若还要写“另一个”文件，可以嵌套调用，
 * 但**同一个文件**内不得再次调用本函数（会自等待死锁），此时应使用裸写。
 */
const stateMutationQueues = new Map<string, Promise<unknown>>();

export async function serializeStateMutation<T>(filePath: string, task: () => Promise<T>): Promise<T> {
    const previous = stateMutationQueues.get(filePath) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.catch(() => undefined);
    stateMutationQueues.set(filePath, tail);
    try {
        return await run;
    } finally {
        if (stateMutationQueues.get(filePath) === tail) stateMutationQueues.delete(filePath);
    }
}
