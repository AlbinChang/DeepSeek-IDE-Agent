import * as path from 'node:path';
import { listArgAliases, normalizeArgAliases } from './toolArgAliases.js';
import { ToolLogger } from '@/utils/ToolLogger.js';
import { AgentService } from "@/services/AgentService.js";
import { DuckDbProcessClient } from '@/duckdb/DuckDbProcessClient.js';
import { PgProcessClient } from '@/pg/PgProcessClient.js';
import { EsbTcpProcessClient } from '@/esbtcp/EsbTcpProcessClient.js';
import { resolveToolName } from '@/tools/toolNames.js';

function resolveAgentSessionScope(context?: ToolExecutionContext): { sessionId: string; sessionDir: string } {
    const sessionId = String(context?.sessionId || process.env.AGENT_SESSION_ID || '').trim();
    const sessionDir = String(context?.sessionDir || process.env.AGENT_SESSION_DIR || '').trim();
    if (!sessionId || !sessionDir) {
        throw new Error('工具 worker 需要非空 sessionId/sessionDir，拒绝退化为跨会话共享池');
    }
    return { sessionId, sessionDir: path.resolve(sessionDir) };
}

function normalizeRuntimeSessionValue(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

/**
 * 工具运行时上下文兜底。
 *
 * Agent/workflow worker 的 `AGENT_SESSION_ID` / `AGENT_SESSION_DIR` 是运行时身份，不是模型参数。
 * 调用链路（主 Agent、评估 Agent、workflow step）漏传字段时，这里用当前 worker 绑定的身份补齐；
 * 两者都缺失时仍保持失败，绝不退化为共享池。显式 context 始终优先。
 */
function buildRuntimeToolContext(
    userId: string,
    traceId: string,
    executionContext: ToolExecutionContext,
    workspaceRoot?: string,
): ToolExecutionContext {
    const sessionId = normalizeRuntimeSessionValue(executionContext.sessionId)
        || normalizeRuntimeSessionValue(process.env.AGENT_SESSION_ID);
    const sessionDirRaw = normalizeRuntimeSessionValue(executionContext.sessionDir)
        || normalizeRuntimeSessionValue(process.env.AGENT_SESSION_DIR);
    return {
        ...executionContext,
        userId: executionContext.userId || userId,
        traceId: executionContext.traceId || traceId,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionDirRaw ? { sessionDir: path.resolve(sessionDirRaw) } : {}),
    };
}

export interface ToolExecutionContext {
    userId?: string;
    traceId?: string;
    workspaceRoot?: string;
    /** Agent 会话身份；长驻工具 worker 必须以此隔离，不得只按 user+workspace 共享。 */
    sessionId?: string;
    /** 会话专属数据目录；工具输出、profile 等优先落在该目录下。 */
    sessionDir?: string;
    /** 调用方取消信号；长耗时工具应主动检查并尽快退出 */
    abortSignal?: AbortSignal;
    /** 工具进度/事件回传（workflow/worker 场景由调度器注入） */
    emit?: (event: any) => void;
    /** workflow 运行标识 */
    runId?: string;
    /** workflow 步骤路径，如 "steps[2].doImplement" */
    stepPath?: string;
    /** 执行该工具的 worker 标识 */
    workerId?: string;
    /** 仅允许执行的工具白名单；未列出时抛错 */
    allowedToolNames?: ReadonlySet<string>;
    /** 兼容现有工具自定义的上下文字段 */
    [key: string]: any;
}

export interface ToolMetadata {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: any;
        strict?: boolean;
    };
}

export interface ToolDefinition {
    name: string;
    description: string;
    parameters: any;
    /**
     * 校验前的语义归一（可选）：把模型惯用的同义词映射成 schema 规范值
     * （如 TODO 的 `pending` → `not-started`）。在 coerceParams 之后、validateParams 之前执行。
     */
    normalizeArgs?: (args: any) => any;
    execute: (params: any, context?: ToolExecutionContext) => Promise<any>;
}

function normalizeEnumKey(value: string): string {
    return value.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/**
 * 枚举值归一（校验前）：大小写/空格/下划线差异匹配到 enum 中的规范值
 * （`Not Started` → `not-started`）。语义同义词由各工具的 `normalizeArgs` 负责，
 * 避免在 schema 里塞非标准关键字（`strict:true` 下有兼容风险）。
 */
function canonicalizeEnumValue(value: string, propSchema: any): string {
    const options: unknown[] = Array.isArray(propSchema.enum) ? propSchema.enum : [];
    if (options.includes(value)) return value;

    const key = normalizeEnumKey(value);
    const direct = options.find((option) => typeof option === 'string' && normalizeEnumKey(option) === key);
    return typeof direct === 'string' ? direct : value;
}

export class ToolManager {
    private tools: Map<string, ToolDefinition> = new Map();

    /**
     * 注册工具 (支持覆盖检查)
     */
    registerTool(tool: ToolDefinition) {
        if (this.tools.has(tool.name)) {
            console.warn(`[ToolManager] Overwriting existing tool: ${tool.name}`);
        }
        this.tools.set(tool.name, tool);
    }

    /**
     * 反注册工具：动态注册的 MCP 工具在服务器被移除/改名后必须真正下线，
     * 否则失效 schema 仍会发给模型，调用必然失败并进入重试循环。
     */
    unregisterTool(name: string): boolean {
        return this.tools.delete(name);
    }

    getTool(name: string): ToolDefinition | undefined {
        return this.tools.get(resolveToolName(name));
    }

    getAllTools(): ToolDefinition[] {
        return Array.from(this.tools.values());
    }

    /**
     * 集中式参数类型矫正 (LLM Defense Layer)
     * 大模型生成 tool_call arguments 时经常出现类型偏差：
     *   - 数字带双引号: "30000" → 30000
     *   - 布尔值带双引号: "true" → true
     *   - 数组写成单对象: {...} → [{...}]
     *   - 对象/数组被序列化为字符串: '{"k":"v"}' → {k:"v"}, '[1,2]' → [1,2]
     * 根据工具的 JSON Schema 自动矫正，所有工具自动受益。
     */
    private coerceParams(args: any, schema: any): any {
        if (!schema || !schema.properties) return args;

        // 顶层防御：整个 args 被 LLM 二次 JSON.stringify 为字符串
        if (typeof args === 'string') {
            try {
                const parsed = JSON.parse(args);
                if (typeof parsed === 'object' && parsed !== null) {
                    args = parsed;
                }
            } catch { return args; }
        }

        if (typeof args !== 'object' || args === null) return args;

        const coerced = Array.isArray(args) ? [...args] : { ...args };

        for (const [key, propSchema] of Object.entries<any>(schema.properties)) {
            if (!(key in coerced) || coerced[key] === undefined || coerced[key] === null) continue;

            const val = coerced[key];
            const expectedType = propSchema.type;

            if (expectedType === 'number' || expectedType === 'integer') {
                // "30000" → 30000, "3.14" → 3.14
                if (typeof val === 'string') {
                    const num = Number(val);
                    if (!isNaN(num)) coerced[key] = num;
                }
            } else if (expectedType === 'boolean') {
                // "true"/"false" → true/false
                if (typeof val === 'string') {
                    if (val.toLowerCase() === 'true') coerced[key] = true;
                    else if (val.toLowerCase() === 'false') coerced[key] = false;
                }
            } else if (expectedType === 'array') {
                if (typeof val === 'string') {
                    // 字符串化的数组/对象: '[{"id":1}]' → [{id:1}], '{"id":1}' → [{id:1}]
                    try {
                        const parsed = JSON.parse(val);
                        coerced[key] = Array.isArray(parsed) ? parsed : [parsed];
                    } catch { /* 保持原值 */ }
                } else if (!Array.isArray(val) && typeof val === 'object') {
                    // 单对象 → [obj]（大模型常见错误）
                    coerced[key] = [val];
                }
                // 递归矫正数组内的对象元素
                if (Array.isArray(coerced[key]) && propSchema.items?.properties) {
                    coerced[key] = coerced[key].map((item: any) => {
                        // 数组元素也可能是字符串化的对象
                        if (typeof item === 'string') {
                            try { item = JSON.parse(item); } catch {}
                        }
                        return typeof item === 'object' && item !== null
                            ? this.coerceParams(item, propSchema.items)
                            : item;
                    });
                }
            } else if (expectedType === 'object') {
                if (typeof val === 'string') {
                    // 字符串化的对象: '{"status":"completed"}' → {status:"completed"}
                    try {
                        const parsed = JSON.parse(val);
                        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                            coerced[key] = parsed;
                        }
                    } catch { /* 保持原值 */ }
                }
                // 递归矫正嵌套对象（仅当 Schema 有 properties 定义时）
                if (typeof coerced[key] === 'object' && coerced[key] !== null && propSchema.properties) {
                    coerced[key] = this.coerceParams(coerced[key], propSchema);
                }
            }

            // 枚举归一：大小写/下划线/空格差异与 x-alias 同义词，避免「写错一个词整批失败」
            if (typeof coerced[key] === 'string' && Array.isArray(propSchema.enum)) {
                coerced[key] = canonicalizeEnumValue(coerced[key], propSchema);
            }
        }

        return coerced;
    }

    private validateParams(args: any, schema: any, toolName: string): void {
        const issues = this.collectSchemaIssues(args, schema, '');
        if (issues.length === 0) return;

        // 批量工具（如 append_todo 一次 6 条）会把同一类错误重复 N 次；
        // 全量回灌既占上下文又容易让模型惊慌重试，这里截断并给出剩余数量。
        const MAX_REPORTED_ISSUES = 5;
        const shown = issues.slice(0, MAX_REPORTED_ISSUES);
        const overflow = issues.length - shown.length;
        const issueText = overflow > 0
            ? `${shown.join('；')}；…另有 ${overflow} 处同类问题（共 ${issues.length} 处），只需修正上述字段`
            : shown.join('；');

        const aliasHints = (Array.isArray(schema?.required) ? schema.required : [])
            .map((field: string) => {
                const aliases = listArgAliases(field).slice(0, 3);
                return aliases.length > 0 ? `${field}（也可写 ${aliases.join('/')}）` : null;
            })
            .filter(Boolean);
        const schemaHint = schema?.required?.length
            ? `\n工具 ${toolName} 的 JSON Schema：required 字段 = [${schema.required.join(', ')}]，详见工具定义的 parameters。`
                + (aliasHints.length > 0 ? `\n必填字段的同义写法：${aliasHints.join('；')}。` : '')
            : '';
        throw new Error(
            `INVALID_TOOL_ARGS: ${toolName} 参数校验失败 —— ${issueText}。` +
            `请严格按工具 schema 修正参数后重新调用。` +
            `自查清单：所有 required 字段是否已显式传入？类型是否精确匹配（number 不加引号、boolean 用 true/false 不加引号、array 用 [...] 不用 {...}）？是否误传了 schema 未声明的字段？` +
            schemaHint
        );
    }

    private collectSchemaIssues(value: any, schema: any, path: string): string[] {
        if (!schema) return [];

        const issues: string[] = [];
        const schemaType = Array.isArray(schema.type) ? schema.type[0] : schema.type;
        const label = path || '参数';

        if (Array.isArray(schema.enum) && schema.enum.length > 0 && !schema.enum.includes(value)) {
            issues.push(`${label} 的值 ${JSON.stringify(value)} 必须是以下枚举值之一: ${schema.enum.join(', ')}`);
        }

        if (schemaType === 'object') {
            if (typeof value !== 'object' || value === null || Array.isArray(value)) {
                issues.push(`${label} 应为 object`);
                return issues;
            }

            const required = Array.isArray(schema.required) ? schema.required : [];
            for (const key of required) {
                if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined || value[key] === null) {
                    issues.push(`${this.joinSchemaPath(path, key)} 缺少必填字段`);
                }
            }

            if (schema.properties) {
                for (const [key, propSchema] of Object.entries<any>(schema.properties)) {
                    if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined || value[key] === null) {
                        continue;
                    }
                    issues.push(...this.collectSchemaIssues(value[key], propSchema, this.joinSchemaPath(path, key)));
                }
            }

            return issues;
        }

        if (schemaType === 'array') {
            if (!Array.isArray(value)) {
                issues.push(`${label} 应为 array`);
                return issues;
            }

            if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
                issues.push(`${label} 至少需要 ${schema.minItems} 项`);
            }

            if (schema.items) {
                value.forEach((item: any, index: number) => {
                    issues.push(...this.collectSchemaIssues(item, schema.items, `${label}[${index}]`));
                });
            }

            return issues;
        }

        if (schemaType === 'string' && typeof value !== 'string') {
            issues.push(`${label} 应为 string`);
        } else if (schemaType === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
            issues.push(`${label} 应为 number`);
        } else if (schemaType === 'integer' && !Number.isInteger(value)) {
            issues.push(`${label} 应为 integer`);
        } else if (schemaType === 'boolean' && typeof value !== 'boolean') {
            issues.push(`${label} 应为 boolean`);
        }

        if ((schemaType === 'number' || schemaType === 'integer') && typeof value === 'number' && Number.isFinite(value)) {
            if (typeof schema.minimum === 'number' && value < schema.minimum) {
                issues.push(`${label} 必须 >= ${schema.minimum}`);
            }
            if (typeof schema.maximum === 'number' && value > schema.maximum) {
                issues.push(`${label} 必须 <= ${schema.maximum}`);
            }
        }

        return issues;
    }

    private joinSchemaPath(base: string, key: string): string {
        return base ? `${base}.${key}` : key;
    }

    async executeTool(
        userId: string,
        toolName: string,
        args: any,
        traceId: string,
        executionContext: ToolExecutionContext = {},
    ): Promise<any> {
        let resolvedToolName = resolveToolName(toolName);
        let resolvedArgs = args;
        let tool = this.tools.get(resolvedToolName);

        // LLM 容错：若把原生 Playwright MCP 工具名（browser_*）当作顶层工具调用，
        // 自动改写为桥接名 playwright__browser_*。
        if (!tool) {
            const rewritten = this.rewriteMissingBrowserToolCall(resolvedToolName, resolvedArgs);
            if (rewritten) {
                resolvedToolName = rewritten.toolName;
                resolvedArgs = rewritten.args;
                tool = this.getTool(resolvedToolName);
            }
        }

        if (!tool) {
            throw new Error(`Tool not found: ${toolName}`);
        }

        // 白名单必须在执行前校验：仅过滤 toolsMetadata 无法阻止模型自行输出未列出的工具名。
        // 白名单里可能写着历史（宾+动）名字，比较前统一归一化到规范名。
        const allowed = executionContext.allowedToolNames;
        if (allowed && !allowed.has(resolvedToolName)
            && !Array.from(allowed, (name) => resolveToolName(name)).includes(resolvedToolName)) {
            throw new Error(`Tool "${resolvedToolName}" is not allowed in this run`);
        }

        // 参数别名归一：模型常把 query 写成 pattern / q / keyword（见 toolArgAliases.ts）。
        // 只补必填字段，且不覆盖已有值、不抢该工具已声明的同名字段。
        const aliasResult = normalizeArgAliases(resolvedArgs, tool.parameters);
        if (aliasResult.notes.length > 0) {
            console.log(`[ToolManager] arg alias normalized for ${resolvedToolName}: ${aliasResult.notes.join(', ')}`);
        }

        // 集中式类型矫正 + 工具级语义归一：根据工具 Schema 自动修正 LLM 的类型偏差
        const coercedArgs = this.coerceParams(aliasResult.args, tool.parameters);
        const safeArgs = tool.normalizeArgs ? tool.normalizeArgs(coercedArgs) : coercedArgs;
        this.validateParams(safeArgs, tool.parameters, resolvedToolName);

        const workspaceRoot = executionContext?.workspaceRoot || AgentService.getInstance().getWorkspaceRoot(userId);
        const runtimeContext = buildRuntimeToolContext(userId, traceId, executionContext, workspaceRoot);
        // 长任务期间给 DuckDB / PostgreSQL / ESB Worker 保活。保活必须绑定会话 scope，
        // 不能用 workspaceRoot 代替，否则同工作区的两个会话会互相续命。
        const needsAgentWorker = resolvedToolName === 'run_workflow'
            || resolvedToolName.startsWith('kg_')
            || resolvedToolName.startsWith('pg_')
            || resolvedToolName.startsWith('esb_tcp_');
        const agentScope = needsAgentWorker ? resolveAgentSessionScope(runtimeContext) : undefined;
        const releaseDuckDbKeepAlive = workspaceRoot && agentScope
            ? DuckDbProcessClient.getInstance().acquireKeepAlive(agentScope, workspaceRoot)
            : () => undefined;
        const releasePgKeepAlive = workspaceRoot && agentScope
            ? PgProcessClient.getInstance().acquireKeepAlive(agentScope, workspaceRoot)
            : () => undefined;
        const releaseEsbTcpKeepAlive = workspaceRoot && agentScope
            ? EsbTcpProcessClient.getInstance().acquireKeepAlive(agentScope, workspaceRoot)
            : () => undefined;

        const startedAt = Date.now();
        try {
            const result = await tool.execute(safeArgs, runtimeContext);
            const durationMs = Date.now() - startedAt;
            
            if (workspaceRoot) {
                ToolLogger.log(workspaceRoot, {
                    userId,
                    toolName: resolvedToolName,
                    args: safeArgs,
                    result,
                    traceId,
                    durationMs,
                });
            }
            
            return result;
        } catch (error: any) {
            if (workspaceRoot) {
                ToolLogger.log(workspaceRoot, {
                    userId,
                    toolName: resolvedToolName,
                    args: safeArgs,
                    error: error.message,
                    traceId,
                    durationMs: Date.now() - startedAt,
                });
            }
            throw error;
        } finally {
            releaseDuckDbKeepAlive();
            releasePgKeepAlive();
            releaseEsbTcpKeepAlive();
        }
    }

    private rewriteMissingBrowserToolCall(toolName: string, args: any): { toolName: string; args: any } | null {
        const name = String(toolName || '').trim();
        if (!name) return null;
        // 匹配 browser_ 前缀的工具调用（LLM 可能误用旧版命名）
        if (!/^browser_[a-z0-9_]+$/i.test(name)) return null;

        // 尝试改写为 playwright__ 前缀的桥接工具
        const rewrittenName = name.replace(/^browser_/, 'playwright__browser_');
        if (!this.tools.has(rewrittenName)) return null;

        const source = (args && typeof args === 'object' && !Array.isArray(args))
            ? ({ ...(args as Record<string, unknown>) })
            : {};

        return {
            toolName: rewrittenName,
            args: source,
        };
    }

    /**
     * 导出符合 OpenAI SDK 格式的工具集 (兼容 DeepSeek API)
     */
    getAITools(contextGetter: () => any) {
        const aiTools: any = {};
        this.tools.forEach((tool, name) => {
            aiTools[name] = {
                description: tool.description,
                parameters: tool.parameters,
                execute: async (params: any, { toolCallId }: any) => {
                    const ctx = contextGetter();
                    const aliasResult = normalizeArgAliases(params, tool.parameters);
                    const coercedArgs = this.coerceParams(aliasResult.args, tool.parameters);
                    const safeArgs = tool.normalizeArgs ? tool.normalizeArgs(coercedArgs) : coercedArgs;
                    this.validateParams(safeArgs, tool.parameters, name);
                    return await tool.execute(safeArgs, { ...ctx, toolCallId });
                }
            };
        });
        return aiTools;
    }
}
