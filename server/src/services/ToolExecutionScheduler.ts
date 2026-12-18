import * as path from 'node:path';
import { resolveToolName } from '@/tools/toolNames.js';
/**
 * 工具并行控制参数约定：
 * - 模型在单个 tool call 的参数中传 `parallel: true` 表示它认为该调用可以与同轮其它
 *   标记 parallel:true 的调用并发；不传或 false 一律走串行语义。
 * - 该参数只用于调度决策，进入 ToolManager 校验/工具执行前会被剥离，工具实现无感。
 */
export const TOOL_PARALLEL_PARAMETER = 'parallel';
export const TOOL_PARALLEL_DESCRIPTION = '可选：与其它独立调用并行；默认 false（串行）。';
const TOOL_MAX_PARALLEL_DEFAULT = 4;
const TOOL_MAX_PARALLEL_HARD_LIMIT = 16;
/** 有共享会话/顺序语义、无论模型如何标记都必须串行（作为并行批次屏障）的工具。 */
const ALWAYS_SERIAL_TOOLS = new Set([
    'activate_tool_group',
    'view_image',
    'run_powershell_command',
    'run_cmd_command',
    'run_workflow',
    'resume_workflow',
    'cancel_workflow',
    'manage_todo',
    'list_todos',
    'append_todo',
    'update_todo',
    'delete_todo',
]);
/** 读写同一路径的本地文件工具：用路径级独占锁避免同文件读写/写写竞态。 */
const FILE_PATH_TOOLS = new Set([
    'read_file',
    'read_file_by_byte',
    'write_file',
    'replace_in_file',
    'insert_in_file',
    'replace_all_in_file',
    'delete_path',
]);
const SCENE3D_TOOL_PATTERN = /^(?:create_3d_|render_3d_|inspect_3d_|check_3d_|list_3d_|register_3d_)/;
const BLENDER_TOOLS = new Set(['get_blender_info', 'run_blender_python', 'import_blender_asset', 'render_blender_scene',
    'render_blender_animation', 'export_blender_glb']);
const WORKFLOW_TOOLS = new Set(['list_workflows', 'get_workflow', 'validate_workflow', 'get_workflow_run', 'list_workflow_runs']);
const decoratedSchemaCache = new WeakMap<object, any>();
export interface ExtractedToolParallelFlag {
    args: any;
    parallel: boolean;
    hasParallel: boolean;
}
/**
 * 读取并剥离工具调用参数中的 `parallel` 控制位。
 * 保持默认 false；同时宽容 LLM 把布尔值写成字符串 "true"/"false"。
 */
export function extractToolParallelFlag(args: any): ExtractedToolParallelFlag { if (!args || typeof args !== 'object' || Array.isArray(args)
        || !Object.prototype.hasOwnProperty.call(args, TOOL_PARALLEL_PARAMETER)) {
        return { args, parallel: false, hasParallel: false };
    }
    const raw = args[TOOL_PARALLEL_PARAMETER];
    const { [TOOL_PARALLEL_PARAMETER]: _omit, ...rest } = args;
    const parallel = raw === true
        || (typeof raw === 'string' && raw.trim().toLowerCase() === 'true');
    return { args: rest, parallel, hasParallel: true };
}
export function stripToolParallelFlag(args: any): any { return extractToolParallelFlag(args).args;
}
/**
 * 给对外暴露的工具 JSON Schema 注入可选 `parallel` 布尔参数。
 * 复用同一个 decorated schema 对象，保持工具定义与提示词前缀缓存稳定。
 */
export function withToolParallelParameter(parameters: any): any { if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters))
        return parameters;
    const cached = decoratedSchemaCache.get(parameters);
    if (cached)
        return cached;
    const properties = parameters.properties && typeof parameters.properties === 'object'
        ? parameters.properties
        : {};
    if (Object.prototype.hasOwnProperty.call(properties, TOOL_PARALLEL_PARAMETER)) { decoratedSchemaCache.set(parameters, parameters);
        return parameters;
    }
    const decorated = { ...parameters, properties: { ...properties,
            [TOOL_PARALLEL_PARAMETER]: { type: 'boolean', default: false, description: TOOL_PARALLEL_DESCRIPTION, }, }, };
    decoratedSchemaCache.set(parameters, decorated);
    return decorated;
}
export function isToolParallelEligible(toolName: string): boolean { const canonical = resolveToolName(toolName);
    return Boolean(canonical) && !ALWAYS_SERIAL_TOOLS.has(canonical);
}
function normalizeResourcePath(rawPath: unknown, workspaceRoot?: string): string | null { if (typeof rawPath !== 'string' || !rawPath.trim())
        return null;
    const resolved = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(workspaceRoot || process.cwd(), rawPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
function getFirstPathArg(args: any): unknown { if (!args || typeof args !== 'object')
        return undefined;
    for (const key of ['path', 'filePath', 'targetPath', 'file']) { if (typeof args[key] === 'string' && args[key].trim())
            return args[key];
    }
    return undefined;
}
/**
 * 解析工具调用共享的独占资源锁。
 * 同一资源的调用在调度器内串行；不同资源可并发。外部专用 worker（office/kg/pg/esb/
 * document/blender/scene3d/likec4/browser/desktop/MCP）自身按会话/进程串行，这里用组锁
 * 避免多个并行调用占满调度槽位却只是在 worker 队列里排队。
 */
export function resolveToolResourceKeys(toolName: string, args: any, workspaceRoot?: string): string[] { const canonical = resolveToolName(toolName);
    if (!canonical)
        return [];
    const keys = new Set<string>();
    if (FILE_PATH_TOOLS.has(canonical)) { const normalized = normalizeResourcePath(getFirstPathArg(args), workspaceRoot);
        if (normalized)
            keys.add(`fs:${normalized}`);
        return [...keys];
    }
    if (SCENE3D_TOOL_PATTERN.test(canonical)) { keys.add('scene3d');
    } else if (BLENDER_TOOLS.has(canonical)) { keys.add('blender');
    } else if (canonical.startsWith('kg_')) { keys.add('kg');
    } else if (canonical.startsWith('pg_')) { keys.add('pg');
    } else if (canonical.startsWith('esb_tcp_')) { keys.add('esb_tcp');
    } else if (canonical.startsWith('office_')) { keys.add('office');
    } else if (canonical === 'document_to_markdown') { keys.add('document');
    } else if (canonical.startsWith('likec4_') || canonical.startsWith('create_likec4_') || canonical.startsWith('update_likec4_')
        || canonical.startsWith('validate_likec4_') || canonical.startsWith('check_likec4_') || canonical.startsWith('list_likec4_')
        || canonical.startsWith('export_likec4_') || canonical === 'open_likec4_preview') { keys.add('likec4');
    } else if (canonical === 'browser_mcp_call' || /^browser_[a-z0-9_]+$/i.test(canonical)) { keys.add('browser');
    } else if (canonical.includes('__')) { const prefix = canonical.split('__')[0];
        if (prefix === 'playwright')
            keys.add('browser:playwright');
        else if (prefix === 'desktop')
            keys.add('desktop');
        else
            keys.add(`mcp:${prefix}`);
    } else if (WORKFLOW_TOOLS.has(canonical)) { keys.add('workflow');
    }
    return [...keys];
}
export interface ToolSchedulerTask<T = unknown> {
    id?: string;
    /** 同一 key 的任务互斥执行；空数组表示无共享资源。 */
    resourceKeys?: readonly string[];
    run: () => Promise<T>;
}
export type ToolSchedulerOutcome<T = unknown> = { status: 'fulfilled';
    value: T;
} | { status: 'rejected';
    reason: unknown;
};
export interface ToolExecutionSchedulerOptions {
    maxConcurrency?: number;
}
function resolveDefaultConcurrency(): number { const parsed = Number(process.env.AGENT_TOOL_MAX_PARALLEL); if (!Number.isFinite(parsed))
        return TOOL_MAX_PARALLEL_DEFAULT;
    return Math.min(TOOL_MAX_PARALLEL_HARD_LIMIT, Math.max(1, Math.trunc(parsed)));
}
function createAbortError(): Error { const error = new Error('Tool execution aborted');
    error.name = 'AbortError';
    return error;
}
/**
 * 工具调用调度器（异步工具 worker 槽位池）。
 *
 * Agent worker 进程内已有完整会话工具运行时，且重工具都已下沉到各自专用工作进程；
 * 再包一层 OS worker 进程/线程只会复制状态并形成套娃。这里用固定并发槽位 + 资源锁
 * 在现有 agentWorker 内调度，外层工具专用 worker 并发执行，等价于异步任务线程池。
 *
 * 特性：
 * - 固定最大并发数（AGENT_TOOL_MAX_PARALLEL，默认 4，上限 16）；
 * - 资源锁互斥：冲突任务等待，不阻塞队列后面其它无冲突任务（非队头阻塞）；
 * - 取消：AbortSignal 触发后队列中的未开始任务立即以 AbortError 收敛；
 * - 结果按输入顺序返回，即使任务完成顺序不同。
 */
export class ToolExecutionScheduler {
    private readonly maxConcurrency: number;
    constructor(options: ToolExecutionSchedulerOptions = {}) { const requested = options.maxConcurrency;
        this.maxConcurrency = typeof requested === 'number' && Number.isFinite(requested)
            ? Math.min(TOOL_MAX_PARALLEL_HARD_LIMIT, Math.max(1, Math.trunc(requested)))
            : resolveDefaultConcurrency();
    }
    public get concurrency(): number { return this.maxConcurrency;
    }
    public async runAll<T>(tasks: readonly ToolSchedulerTask<T>[], signal?: AbortSignal): Promise<Array<ToolSchedulerOutcome<T>>> { if (tasks.length === 0)
            return [];
        const outcomes: Array<ToolSchedulerOutcome<T> | undefined> = new Array(tasks.length);
        if (signal?.aborted) { return tasks.map(() => ({ status: 'rejected' as const, reason: createAbortError() }));
        }
        const queued = tasks.map((_, index) => index);
        const lockedKeys = new Set<string>();
        let active = 0;
        let settled = false;
        let resolveBatch!: () => void;
        const batchDone = new Promise<void>((resolve) => { resolveBatch = resolve;
        });
        const finishIfDone = () => { if (!settled && queued.length === 0 && active === 0) { settled = true;
                resolveBatch();
            }
        };
        const rejectQueued = () => { while (queued.length > 0) { const index = queued.shift()!;
                outcomes[index] = { status: 'rejected', reason: createAbortError() };
            }
        };
        const onAbort = () => { rejectQueued();
            finishIfDone();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const pump = () => { if (signal?.aborted) { rejectQueued();
                finishIfDone();
                return;
            }
            while (active < this.maxConcurrency && queued.length > 0) {
                let picked = -1;
                for (let cursor = 0; cursor < queued.length; cursor++) { const index = queued[cursor];
                    const keys = tasks[index].resourceKeys;
                    if (keys && keys.length > 0 && keys.some((key) => lockedKeys.has(key)))
                        continue;
                    picked = cursor;
                    break;
                }
                if (picked < 0)
                    break;
                const index = queued.splice(picked, 1)[0];
                const task = tasks[index];
                const keys = [...new Set(task.resourceKeys || [])];
                active++;
                for (const key of keys)
                    lockedKeys.add(key);
                Promise.resolve().then(() => task.run()).then(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                (value) => { outcomes[index] = { status: 'fulfilled', value: value as any };
                }, (reason) => { outcomes[index] = { status: 'rejected', reason };
                }).finally(() => { active--;
                    for (const key of keys)
                        lockedKeys.delete(key);
                    pump();
                    finishIfDone();
                });
            }
            finishIfDone();
        };
        pump();
        await batchDone;
        signal?.removeEventListener('abort', onAbort);
        return outcomes.map((outcome, index) => outcome ?? {
            status: 'rejected' as const, reason: new Error(`Tool scheduler task ${index} did not settle`), });
    }
}
