/**
 * ESB TCP 工具层：把 `esb_tcp_*` 工具参数翻译成 Worker 请求，并把结果压缩成
 * 适合模型上下文的文本（超限时落盘到 `.esb-tcp/exports/`）。
 *
 * 设计原则：
 * - 模型只接触「目标 id / 会话名」，host/port 与协议参数由配置文档统一管理；
 * - 所有网络收发都在 Worker 进程里完成，本层只做参数校验、断言、历史与格式化；
 * - 时间一律北京时间，摘要一律脱敏。
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
    ESB_TCP_ERROR_CODES,
    EsbTcpError,
    type EsbTcpAgentSessionScope,
    type EsbTcpSessionConfig,
} from './esbTcpProtocol.js';
import {
    ESB_TCP_DEFAULT_PROTOCOL,
    ESB_TCP_LIMITS,
    describeProtocol,
    normalizeMode,
    normalizeProtocol,
} from './esbTcpCodec.js';
import {
    ESB_TCP_EXPORT_DIR,
    describeTarget,
    findEsbTcpTarget,
    loadEsbTcpConfig,
    type EsbTcpConfigDocument,
    type EsbTcpLimitsConfig,
    type EsbTcpTargetConfig,
} from './esbTcpConfig.js';
import { EsbTcpProcessClient } from './EsbTcpProcessClient.js';
import type { EsbTcpSendResult, EsbTcpSessionInfo } from './EsbTcpWorkerCore.js';
import {
    appendHistory,
    buildHistoryRecord,
    readHistory,
    type EsbTcpHistoryRecord,
} from './esbTcpHistory.js';
import {
    ESB_TCP_TIMEZONE,
    clampInt,
    formatBeijingTime,
    formatBytes,
    summarize,
} from './esbTcpUtil.js';
import { PathUtils } from '@/utils/PathUtils.js';

export interface EsbTcpToolContext extends Partial<EsbTcpAgentSessionScope> {
    abortSignal?: AbortSignal;
    userId?: string;
    traceId?: string;
}

interface BatchCaseInput {
    caseId?: string;
    caseName?: string;
    enabled?: boolean;
    /** 跳过原因（enabled=false 时可自定义） */
    skipReason?: string;
    request?: string;
    requestHex?: string;
    protocol?: unknown;
    mode?: unknown;
    target?: string;
    host?: string;
    port?: number;
    connectTimeoutMs?: number;
    readTimeoutMs?: number;
    assertContains?: string[];
    assertNotContains?: string[];
    assertions?: { contains?: string[]; notContains?: string[] };
    /** tcp-client 用例文件里的字段名 */
    requestText?: string;
    connection?: { host?: string; port?: number; connectTimeoutMs?: number; readTimeoutMs?: number; mode?: unknown };
}

interface BatchCaseResult {
    caseId: string;
    caseName?: string;
    status: 'SUCCESS' | 'FAIL' | 'SKIPPED';
    traceId?: string;
    costMs: number;
    errorCode?: string;
    errorMessage?: string;
    responseBytes?: number;
}

const SUPPORTED_ENCODINGS_HINT = 'UTF-8 / GBK / GB18030 / ISO-8859-1';
const MAX_BATCH_CASES = 200;

/** 配置按 mtime 热加载（跨工具调用共享，避免每次都读盘）。 */
let configCache: { path: string; mtimeMs: number; doc: EsbTcpConfigDocument } | undefined;

async function mtimeOf(filePath: string | undefined): Promise<number> {
    if (!filePath) return 0;
    try {
        return (await fs.stat(filePath)).mtimeMs;
    } catch {
        return 0;
    }
}

function requireAgentScope(context?: EsbTcpToolContext): EsbTcpAgentSessionScope {
    const sessionId = context?.sessionId?.trim() ?? '';
    const sessionDir = context?.sessionDir?.trim() ?? '';
    if (!sessionId || !sessionDir) {
        throw new EsbTcpError(
            ESB_TCP_ERROR_CODES.agentSessionRequired,
            'esb_tcp_* 需要 ToolExecutionContext.sessionId/sessionDir；params.session 是业务 TCP 会话，不能替代 Agent session。',
        );
    }
    return { sessionId, sessionDir: path.resolve(sessionDir) };
}

export class EsbTcpService {
    constructor(private readonly workspaceRoot: string, private readonly defaultAgentScope?: EsbTcpAgentSessionScope) {}

    private agentScope(context?: EsbTcpToolContext): EsbTcpAgentSessionScope {
        return requireAgentScope({
            ...context,
            sessionId: context?.sessionId ?? this.defaultAgentScope?.sessionId,
            sessionDir: context?.sessionDir ?? this.defaultAgentScope?.sessionDir,
        });
    }

    private get client(): EsbTcpProcessClient {
        return EsbTcpProcessClient.getInstance();
    }

    private get root(): string {
        return path.resolve(this.workspaceRoot);
    }

    // ─── 工具入口 ──────────────────────────────────────────

    public async listTargets(context?: EsbTcpToolContext): Promise<string> {
        const doc = await this.currentConfig();
        const sessions = await this.safeListSessions(context);
        const byTarget = new Map<string, EsbTcpSessionInfo>();
        for (const session of sessions) {
            if (session.targetId) byTarget.set(session.targetId, session);
        }

        const lines = [
            `[esb_tcp_list_targets] ${doc.targets.length} 个目标`
            + ` · 配置：${doc.path ? this.toWorkspaceRelative(doc.path) : '(未找到 tcp-targets.json)'}`,
        ];
        for (const target of doc.targets) {
            const session = byTarget.get(target.id);
            const state = session
                ? `会话 ${session.sessionId} ${session.state}（请求 ${session.sentCount} · 失败 ${session.errorCount} · 空闲 ${session.idleSeconds}s）`
                : '未建立会话';
            lines.push(
                `- ${target.id}${target.name && target.name !== target.id ? ` · ${target.name}` : ''}`
                + `  ${describeTarget(target)}`
                + ` · ${describeProtocol(target.protocol)}`
                + ` · ${state}`,
            );
            if (target.description) lines.push(`  ${target.description}`);
        }
        if (!doc.targets.length) {
            lines.push('提示：配置里没有目标，可直接用 esb_tcp_send { host, port, request } 做临时探测。');
        }
        for (const warning of doc.warnings) {
            lines.push(`提示：${warning}`);
        }
        lines.push(
            '',
            `限制：maxSessions=${doc.limits.maxSessions} · 历史 ${doc.limits.history.enabled ? `开启（保留 ${doc.limits.history.maxRecords} 条）` : '关闭'}`,
            '说明：短连接（SHORT）每次请求新建连接，是企业内部默认用法；需要复用连接时把 mode 设为 LONG。',
        );
        return lines.join('\n');
    }

    public async openSession(params: Record<string, unknown>, context?: EsbTcpToolContext): Promise<string> {
        const { config, limits } = await this.resolveSession(params);
        const status = await this.client.run(
            this.agentScope(context),
            this.root,
            'session.open',
            { config, force: params.force === true, maxSessions: limits.maxSessions },
            { ...this.runOptions(config), signal: context?.abortSignal },
        ) as EsbTcpSessionInfo;

        return [
            `[esb_tcp_open_session] ${status.sessionId} · ${status.mode} · ${status.host}:${status.port} · 就绪`,
            `protocol: ${describeProtocol(status.protocol)}`,
            status.mode === 'SHORT'
                ? '短连接：连通性已探测；每次 esb_tcp_send 都会新建连接并在收包后关闭。'
                : '长连接：socket 已建立并复用，连接级失败会自动重连并重试一次。',
            '下一步：esb_tcp_send 发请求；esb_tcp_list_sessions 看状态；esb_tcp_close_session 关闭。',
        ].join('\n');
    }

    public async listSessions(context?: EsbTcpToolContext): Promise<string> {
        const sessions = await this.safeListSessions(context);
        if (!sessions.length) {
            return [
                '[esb_tcp_list_sessions] 当前没有存活的 TCP 会话。',
                '提示：esb_tcp_send 会自动建会话；也可先 esb_tcp_open_session 显式打开。',
            ].join('\n');
        }
        const idle = this.client.describeIdlePolicy(this.agentScope(context), this.root);
        const rows = sessions.map((session) => [
            session.sessionId,
            session.mode,
            `${session.host}:${session.port}`,
            session.state,
            session.sentCount,
            session.errorCount,
            `${session.idleSeconds}s`,
            session.lastTraceId ?? '-',
        ]);
        return [
            `[esb_tcp_list_sessions] ${sessions.length} 个会话 · Worker 空闲回收 ${Math.round(idle.idleTimeoutMs / 1000)}s`,
            this.formatTable(['session', 'mode', 'target', 'state', 'requests', 'errors', 'idle', 'lastTrace'], rows),
            ...sessions
                .filter((session) => session.lastError)
                .map((session) => `注意：${session.sessionId} 最近一次失败 ${session.lastError}`),
        ].join('\n');
    }

    public async closeSession(params: Record<string, unknown>, context?: EsbTcpToolContext): Promise<string> {
        if (params.all === true) {
            if (!this.client.hasWorker(this.agentScope(context), this.root)) {
                return '[esb_tcp_close_session] 当前没有存活的会话。';
            }
            const result = await this.client.run(this.agentScope(context), this.root, 'session.close', {}, { timeoutMs: 15_000 }) as { closed: string[] };
            return result.closed.length
                ? `[esb_tcp_close_session] 已关闭全部会话：${result.closed.join(', ')}`
                : '[esb_tcp_close_session] 当前没有会话。';
        }
        if (!this.client.hasWorker(this.agentScope(context), this.root)) {
            return '[esb_tcp_close_session] 当前没有存活的会话。';
        }
        const sessionId = this.resolveSessionId(params);
        const result = await this.client.run(
            this.agentScope(context),
            this.root,
            'session.close',
            { sessionId },
            { timeoutMs: 15_000 },
        ) as { closed: string[] };
        return result.closed.length
            ? `[esb_tcp_close_session] 已关闭会话 ${sessionId}。`
            : `[esb_tcp_close_session] 会话 ${sessionId} 原本未打开。`;
    }

    public async send(params: Record<string, unknown>, context?: EsbTcpToolContext): Promise<string | Record<string, unknown>> {
        const { config, limits } = await this.resolveSession(params);
        const outcome = await this.executeSend(config, limits, params, context);
        if (params.outputFormat === 'json') {
            return buildSendJson(outcome);
        }
        return await this.finalize(outcome.text, outcome.payload, context);
    }

    public async batch(params: Record<string, unknown>, context?: EsbTcpToolContext): Promise<string | Record<string, unknown>> {
        const { config: baseConfig, limits } = await this.resolveSession(params);
        const cases = await this.loadCases(params);
        const stopOnFailure = params.stopOnFailure === true;
        const results: BatchCaseResult[] = [];
        const historyRecords: EsbTcpHistoryRecord[] = [];
        let stopped = false;

        const recordSkipped = (item: BatchCaseInput, reason: string, index: number) => {
            const caseId = item.caseId ?? `case-${index + 1}`;
            results.push({
                caseId,
                caseName: item.caseName,
                status: 'SKIPPED',
                costMs: 0,
                errorCode: 'SKIPPED',
                errorMessage: reason,
            });
            historyRecords.push(buildHistoryRecord({
                status: 'SKIPPED',
                kind: 'batch',
                caseId,
                caseName: item.caseName,
                sessionId: baseConfig.sessionId,
                targetId: baseConfig.targetId,
                target: `${baseConfig.host}:${baseConfig.port}`,
                mode: baseConfig.mode,
                protocol: baseConfig.protocol,
                requestText: item.requestHex ? `hex:${item.requestHex}` : (item.request ?? ''),
                errorCode: 'SKIPPED',
                errorMessage: reason,
                costMs: 0,
            }, limits.history.maxRequestChars));
        };

        for (let index = 0; index < cases.length; index++) {
            const item = cases[index];
            if (item.enabled === false) {
                recordSkipped(item, item.skipReason ?? '用例已禁用', index);
                continue;
            }
            if (stopped) {
                recordSkipped(item, '前序用例失败，已按 stopOnFailure 跳过', index);
                continue;
            }

            const caseConfig = this.applyCaseOverrides(baseConfig, item, await this.currentConfig());
            const startedAt = Date.now();
            const caseId = item.caseId ?? `case-${index + 1}`;
            try {
                const outcome = await this.executeSend(caseConfig, limits, {
                    request: item.request,
                    requestHex: item.requestHex,
                    assertContains: item.assertContains,
                    assertNotContains: item.assertNotContains,
                    includeHex: params.includeHex,
                }, context, { collectHistory: false, caseId, caseName: item.caseName });
                const failed = outcome.status === 'FAIL';
                results.push({
                    caseId: item.caseId ?? `case-${index + 1}`,
                    caseName: item.caseName,
                    status: outcome.status,
                    traceId: outcome.result.traceId,
                    costMs: outcome.result.costMs,
                    errorCode: outcome.errorCode,
                    errorMessage: outcome.errorMessage,
                    responseBytes: outcome.result.responseBytes ?? undefined,
                });
                historyRecords.push(outcome.history);
                if (failed && stopOnFailure) stopped = true;
            } catch (error) {
                const normalized = this.toToolError(error);
                results.push({
                    caseId: item.caseId ?? `case-${index + 1}`,
                    caseName: item.caseName,
                    status: 'FAIL',
                    costMs: Date.now() - startedAt,
                    errorCode: normalized.code,
                    errorMessage: normalized.message,
                });
                historyRecords.push(this.buildFailureHistory(
                    caseConfig,
                    limits,
                    'batch',
                    normalized,
                    Date.now() - startedAt,
                    item,
                ));
                if (stopOnFailure) stopped = true;
            }
        }

        await this.persistHistory(limits, historyRecords, context);

        const success = results.filter((item) => item.status === 'SUCCESS').length;
        const failed = results.filter((item) => item.status === 'FAIL').length;
        const skipped = results.filter((item) => item.status === 'SKIPPED').length;
        const totalCost = results.reduce((sum, item) => sum + item.costMs, 0);
        const lines = [
            `[esb_tcp_batch] ${baseConfig.sessionId} · ${results.length} 例`
            + ` · 成功 ${success} · 失败 ${failed} · 跳过 ${skipped}`
            + ` · 累计 ${totalCost}ms · timezone=${ESB_TCP_TIMEZONE}`,
            this.formatTable(
                ['#', 'case', 'status', 'costMs', 'traceId', 'responseBytes', 'error'],
                results.map((item, index) => [
                    index + 1,
                    item.caseName ? `${item.caseId}/${item.caseName}` : item.caseId,
                    item.status,
                    item.costMs,
                    item.traceId ?? '-',
                    item.responseBytes ?? '-',
                    item.errorCode ? `${item.errorCode} ${item.errorMessage ?? ''}`.trim() : '-',
                ]),
            ),
        ];
        if (failed) {
            lines.push(
                '',
                '提示：失败用例先用 esb_tcp_send 单发复现（可加 dryRun 核对组包参数），'
                + '再用 esb_tcp_list_history { traceId } 查看完整记录。',
            );
        }

        const summary = {
            ok: failed === 0,
            status: failed === 0 ? 'SUCCESS' as const : 'FAIL' as const,
            sessionId: baseConfig.sessionId,
            target: `${baseConfig.host}:${baseConfig.port}`,
            mode: baseConfig.mode,
            protocol: baseConfig.protocol,
            total: results.length,
            success,
            failed,
            skipped,
            costMs: totalCost,
            timezone: ESB_TCP_TIMEZONE,
            cases: results,
        };

        // 有失败默认抛错：workflow 的 tool 步骤据此判失败；allowFailure:true 只回报统计。
        if (failed > 0 && params.allowFailure !== true) {
            const failing = results.filter((item) => item.status === 'FAIL');
            const detailLines = failing.map((item) => (
                `- ${item.caseId}${item.caseName ? `/${item.caseName}` : ''}:`
                + ` ${item.errorCode ?? 'FAIL'} ${item.errorMessage ?? ''}`.trimEnd()
            ));
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.testFailed,
                `批量用例未通过（${ESB_TCP_ERROR_CODES.testFailed}）：${results.length} 例中 `
                + `${success} 成功 / ${failed} 失败 / ${skipped} 跳过。\n${detailLines.join('\n')}`,
                {
                    detail: JSON.stringify(summary),
                    hint: '这是测试结论而非工具故障；需要继续后续步骤时给该步骤加 continueOnError，'
                        + '或用 allowFailure:true 只取统计。',
                },
            );
        }
        if (params.outputFormat === 'json') return summary;
        return await this.finalize(lines.join('\n'), summary, context);
    }

    public async listHistory(params: Record<string, unknown>, context?: EsbTcpToolContext): Promise<string> {
        const doc = await this.currentConfig();
        const query = {
            limit: clampInt(params.limit, 1, 50, 10),
            traceId: typeof params.traceId === 'string' && params.traceId.trim() ? params.traceId.trim() : undefined,
            includeRequest: params.includeRequest === true,
        };
        const result = await readHistory(this.agentScope(context).sessionDir, query);
        if (!result.records.length) {
            if (query.traceId) {
                return `[esb_tcp_list_history] 没有 traceId=${query.traceId} 的执行记录；`
                    + '去掉 traceId 或加大 limit 再看最近记录。';
            }
            return [
                `[esb_tcp_list_history] 暂无历史记录（${this.toWorkspaceRelative(result.path)}）。`,
                '提示：每次 esb_tcp_send / esb_tcp_batch 完成后会自动写入。',
            ].join('\n');
        }

        const lines = [
            `[esb_tcp_list_history] 最近 ${result.records.length}/${result.total} 条`
            + ` · ${this.toWorkspaceRelative(result.path)} · timezone=${ESB_TCP_TIMEZONE}`,
        ];
        for (const record of result.records) {
            lines.push(
                `- ${record.savedAt} · ${record.status} · ${record.kind} · ${record.target}`
                + ` · mode=${record.mode} · ${record.costMs}ms`
                + `${record.caseId ? ` · case=${record.caseId}` : ''}`
                + `${record.traceId ? ` · traceId=${record.traceId}` : ''}`
                + `${record.errorCode ? ` · ${record.errorCode} ${record.errorMessage ?? ''}`.trimEnd() : ''}`,
            );
            lines.push(
                `  protocol: ${describeProtocol(record.protocol)}`
                + ` · 请求 ${record.requestChars} 字符${record.requestTruncated ? '（已截断）' : ''}`
                + ` · 响应 ${record.responseBytes ?? '-'} 字节`,
            );
            if (query.includeRequest && record.requestText) {
                lines.push(`  请求全文：${record.requestText}`);
            } else if (record.requestText) {
                lines.push(`  请求摘要：${summarize(record.requestText, 160)}`);
            }
            if (record.responseText) {
                lines.push(`  响应摘要：${summarize(record.responseText, 160)}`);
            }
        }
        if (!doc.limits.history.enabled) {
            lines.push('提示：limits.history.enabled=false，新执行不会再写入历史。');
        }
        lines.push(
            '',
            '提示：用 includeRequest:true 取回完整请求文本，可直接复制到 esb_tcp_send 复现。',
        );
        return lines.join('\n');
    }

    // ─── 执行 ──────────────────────────────────────────────

    private async executeSend(
        config: EsbTcpSessionConfig,
        limits: EsbTcpLimitsConfig,
        params: Record<string, unknown>,
        context?: EsbTcpToolContext,
        options: { collectHistory?: boolean; caseId?: string; caseName?: string } = {},
    ): Promise<EsbTcpSendOutcome> {
        const hasRequest = typeof params.request === 'string';
        const hasRequestHex = typeof params.requestHex === 'string';
        const requestText = hasRequest ? params.request as string : '';
        const requestHex = hasRequestHex ? params.requestHex as string : '';
        if (!hasRequest && !hasRequestHex) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.invalidRequest,
                'esb_tcp_send 需要 request（报文字符串）或 requestHex（报文体十六进制）。',
            );
        }
        if (hasRequest && hasRequestHex) {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'request 与 requestHex 只能二选一。');
        }

        const includeHex = params.includeHex === true;
        const dryRun = params.dryRun === true;
        const softAssert = params.softAssert === true;
        const startedAt = Date.now();
        const timeoutMs = clampInt(
            params.timeoutMs,
            100,
            ESB_TCP_LIMITS.readTimeoutMaxMs,
            config.readTimeoutMs,
        );

        let result: EsbTcpSendResult;
        try {
            result = await this.client.run(
                this.agentScope(context),
                this.root,
                'session.send',
                {
                    sessionId: config.sessionId,
                    config,
                    maxSessions: limits.maxSessions,
                    request: {
                        ...(requestHex ? { hex: requestHex } : { text: requestText }),
                        dryRun,
                        includeHex,
                        timeoutMs: timeoutMs + config.connectTimeoutMs,
                    },
                },
                { ...this.runOptions(config, timeoutMs), signal: context?.abortSignal },
            ) as EsbTcpSendResult;
        } catch (error) {
            const normalized = this.enrichError(this.toToolError(error), config);
            if (options.collectHistory !== false) {
                await this.persistHistory(limits, [
                    this.buildFailureHistory(config, limits, 'single', normalized, Date.now() - startedAt),
                ], context);
            }
            throw normalized;
        }

        const assertFailures = collectAssertionFailures(result.responseText ?? '', params);
        const status = assertFailures.length ? 'FAIL' : 'SUCCESS';
        const errorCode = assertFailures.length ? ESB_TCP_ERROR_CODES.assertFailed : undefined;
        const errorMessage = assertFailures.length ? assertFailures.join('；') : undefined;

        const text = this.formatSendResult(result, {
            assertFailures,
            includeHex,
            dryRun,
            limits,
        });
        const history = buildHistoryRecord({
            status,
            kind: options.collectHistory === false ? 'batch' : 'single',
            traceId: result.traceId,
            caseId: options.caseId,
            caseName: options.caseName,
            sessionId: result.sessionId,
            targetId: result.targetId,
            target: `${result.host}:${result.port}`,
            mode: result.mode,
            protocol: result.protocol,
            requestText: requestHex ? `hex:${requestHex}` : requestText,
            requestBytes: result.requestBytes,
            responseBytes: result.responseBytes ?? undefined,
            responseText: result.responseText === null ? undefined : result.responseText.slice(0, 2_048),
            errorCode,
            errorMessage,
            costMs: result.costMs,
            assertFailed: assertFailures.length > 0,
        }, limits.history.maxRequestChars);

        // dryRun 只是一次组包预检，不算真实执行，不写历史
        if (!dryRun && options.collectHistory !== false) {
            await this.persistHistory(limits, [history], context);
        }

        // 断言失败默认抛错：workflow 的 tool 步骤要靠它判定用例未通过（continueOnError 可容忍）。
        // 探索式调试用 softAssert:true 保留完整报文。
        if (status === 'FAIL' && !softAssert) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.assertFailed,
                `断言失败（${ESB_TCP_ERROR_CODES.assertFailed}）：${errorMessage}。`
                + `traceId=${result.traceId} · 响应 ${result.responseBytes ?? 0} 字节 · `
                + `响应正文：${summarize(result.responseText ?? '', 800)}`,
                {
                    detail: text,
                    traceId: result.traceId,
                    hint: '断言失败是测试结论而非工具故障：确认业务返回后调整断言；'
                        + '需要完整报文且不中断时加 softAssert:true。',
                },
            );
        }
        return { status, text, payload: result, result, history, errorCode, errorMessage };
    }

    private buildFailureHistory(
        config: EsbTcpSessionConfig,
        limits: EsbTcpLimitsConfig,
        kind: 'single' | 'batch',
        error: EsbTcpError,
        costMs: number,
        item?: BatchCaseInput,
    ): EsbTcpHistoryRecord {
        return buildHistoryRecord({
            status: 'FAIL',
            kind,
            traceId: error.traceId,
            caseId: item?.caseId,
            caseName: item?.caseName,
            sessionId: config.sessionId,
            targetId: config.targetId,
            target: `${config.host}:${config.port}`,
            mode: config.mode,
            protocol: config.protocol,
            requestText: item?.requestHex ? `hex:${item.requestHex}` : (item?.request ?? ''),
            errorCode: error.code,
            errorMessage: error.message,
            costMs,
        }, limits.history.maxRequestChars);
    }

    private formatSendResult(
        result: EsbTcpSendResult,
        options: { assertFailures: string[]; includeHex: boolean; dryRun: boolean; limits: EsbTcpLimitsConfig },
    ): string {
        const headline = result.dryRun
            ? `[esb_tcp_send] ${result.sessionId} · DRY-RUN（未发送） · ${result.mode} · ${result.host}:${result.port}`
            : `[esb_tcp_send] ${result.sessionId} · ${result.mode} · ${result.host}:${result.port}`
                + ` · ${options.assertFailures.length ? 'ASSERT_FAIL' : 'SUCCESS'}`
                + ` · ${result.costMs}ms · traceId=${result.traceId}`;

        const lines = [
            headline,
            `protocol: ${describeProtocol(result.protocol)}`,
            `request: ${result.requestBytes} 字节（声明长度 ${result.requestDeclaredLength}） · head="${result.requestHead}"`
            + ` · requestAt=${result.requestAt} · timezone=${ESB_TCP_TIMEZONE}`,
        ];
        if (result.dryRun) {
            lines.push('组包成功：参数可用于真实发送（去掉 dryRun 即可）。');
            if (result.requestHex) {
                lines.push('', '--- frame hex ---', result.requestHex
                    + (result.requestHexTruncated ? '（已截断）' : ''));
            }
            return lines.join('\n');
        }

        lines.push(
            `response: 总长 ${result.responseDeclaredLength ?? '-'} · body ${result.responseBytes ?? 0} 字节`
            + ` · head="${result.responseHeadRaw ?? ''}"（hex ${result.responseHeadHex ?? '-'}）`
            + ` · responseAt=${result.responseAt} · ${result.costMs}ms`,
        );
        if (result.extraBufferedBytes > 0) {
            lines.push(
                `注意：收包后仍有 ${result.extraBufferedBytes} 字节滞留，可能存在粘包或 msglength/ishead 与服务端不一致。`,
            );
        }
        if (options.assertFailures.length) {
            lines.push(`断言失败（${ESB_TCP_ERROR_CODES.assertFailed}）：${options.assertFailures.join('；')}`);
        }
        lines.push('', '--- response text ---', result.responseText ?? '');
        if (options.includeHex && result.responseHex) {
            lines.push('', '--- response hex ---', result.responseHex + (result.responseHexTruncated ? '（已截断）' : ''));
        }
        if (result.responseText !== null && result.responseText.includes('\uFFFD')) {
            lines.push(
                '',
                '注意：响应文本含替换字符（�），通常是编码不匹配；确认 protocol.encoding 与服务端一致，'
                + '或加 includeHex:true 查看原始字节。',
            );
        }
        if (result.responseBytes === 0) {
            lines.push('提示：服务端返回空报文体（bodyLen=0）。');
        }
        return lines.join('\n');
    }

    /** 超限结果落盘，返回预览 + 文件指针，保证不撑爆模型上下文。 */
    private async finalize(text: string, payload: unknown, context?: EsbTcpToolContext): Promise<string> {
        if (Buffer.byteLength(text, 'utf8') <= ESB_TCP_LIMITS.resultBytesDefault) return text;
        const dir = path.join(this.agentScope(context).sessionDir, ESB_TCP_EXPORT_DIR);
        const stamp = formatBeijingTime().replace(/[:.]/g, '-').replace(' ', 'T');
        const filePath = path.join(dir, `esb-tcp-${stamp}.json`);
        try {
            await fs.mkdir(dir, { recursive: true });
            await fs.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
        } catch (error) {
            console.warn(`[EsbTcp] 结果落盘失败：${(error as Error).message}`);
            return `${text.slice(0, ESB_TCP_LIMITS.resultBytesDefault)}\n…（结果过大且落盘失败，已截断）`;
        }
        return [
            text.slice(0, 6_000),
            '',
            `…（完整结果共 ${formatBytes(Buffer.byteLength(text, 'utf8'))}，超出上下文预算）`,
            `已写入：${this.toWorkspaceRelative(filePath)}`,
            '提示：用 read_file 分段查看，或缩小请求/响应范围后重试。',
        ].join('\n');
    }

    // ─── 会话与配置 ────────────────────────────────────────

    private async resolveSession(params: Record<string, unknown>): Promise<{
        config: EsbTcpSessionConfig;
        limits: EsbTcpLimitsConfig;
    }> {
        const doc = await this.currentConfig();
        const target = this.resolveTarget(doc, params);
        const protocol = normalizeProtocol(params.protocol, target.protocol);
        const mode = normalizeMode(params.mode, target.mode);
        const connectTimeoutMs = clampInt(
            params.connectTimeoutMs,
            100,
            ESB_TCP_LIMITS.connectTimeoutMaxMs,
            target.connectTimeoutMs,
        );
        const readTimeoutMs = clampInt(
            params.readTimeoutMs,
            100,
            ESB_TCP_LIMITS.readTimeoutMaxMs,
            target.readTimeoutMs,
        );
        const sessionId = this.resolveSessionId(params, target);

        return {
            config: {
                sessionId,
                targetId: target.id,
                label: target.name,
                host: target.host,
                port: target.port,
                mode,
                connectTimeoutMs,
                readTimeoutMs,
                protocol,
            },
            limits: doc.limits,
        };
    }

    /** target 优先；没有配置时允许 host/port 临时探测。 */
    private resolveTarget(doc: EsbTcpConfigDocument, params: Record<string, unknown>): EsbTcpTargetConfig {
        const host = typeof params.host === 'string' ? params.host.trim() : '';
        const port = Number(params.port);
        if (host) {
            if (!Number.isInteger(port) || port < 1 || port > 65_535) {
                throw new EsbTcpError(
                    ESB_TCP_ERROR_CODES.invalidRequest,
                    '传 host 时必须同时传合法的 port（1~65535）。',
                );
            }
            const adHocId = `${host}-${port}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
            return {
                id: typeof params.session === 'string' && params.session.trim()
                    ? params.session.trim()
                    : adHocId,
                host,
                port,
                mode: normalizeMode(params.mode, 'SHORT'),
                connectTimeoutMs: clampInt(
                    params.connectTimeoutMs,
                    100,
                    ESB_TCP_LIMITS.connectTimeoutMaxMs,
                    ESB_TCP_LIMITS.connectTimeoutDefaultMs,
                ),
                readTimeoutMs: clampInt(
                    params.readTimeoutMs,
                    100,
                    ESB_TCP_LIMITS.readTimeoutMaxMs,
                    ESB_TCP_LIMITS.readTimeoutDefaultMs,
                ),
                protocol: normalizeProtocol(params.protocol, ESB_TCP_DEFAULT_PROTOCOL),
            };
        }
        return findEsbTcpTarget(doc.targets, params.target);
    }

    private resolveSessionId(params: Record<string, unknown>, target?: EsbTcpTargetConfig): string {
        const explicit = typeof params.session === 'string' ? params.session.trim() : '';
        const sessionId = explicit || target?.id || '';
        if (!sessionId) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.invalidRequest,
                '需要 session（会话名）或 target（目标 id）来定位会话。',
            );
        }
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(sessionId)) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.invalidRequest,
                `session ${JSON.stringify(sessionId)} 非法：只允许字母/数字/./_/-，长度 ≤64。`,
            );
        }
        return sessionId;
    }

    private async currentConfig(): Promise<EsbTcpConfigDocument> {
        const doc = await loadEsbTcpConfig(this.root);
        const mtimeMs = await mtimeOf(doc.path);
        if (configCache && configCache.path === (doc.path ?? '') && configCache.mtimeMs === mtimeMs) {
            return configCache.doc;
        }
        configCache = { path: doc.path ?? '', mtimeMs, doc };
        return doc;
    }

    private runOptions(config: EsbTcpSessionConfig, readTimeoutMs?: number): { timeoutMs: number } {
        const read = readTimeoutMs ?? config.readTimeoutMs;
        return { timeoutMs: config.connectTimeoutMs + read + 5_000 };
    }

    // ─── 批量用例 ──────────────────────────────────────────

    private async loadCases(params: Record<string, unknown>): Promise<BatchCaseInput[]> {
        const inline = Array.isArray(params.cases) ? params.cases as BatchCaseInput[] : undefined;
        const caseFile = typeof params.caseFile === 'string' && params.caseFile.trim()
            ? params.caseFile.trim()
            : undefined;
        if (inline && caseFile) {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'cases 与 caseFile 只能二选一。');
        }
        if (!inline && !caseFile) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.invalidRequest,
                'esb_tcp_batch 需要 cases 数组，或 caseFile 指向工作区内的用例 JSON/目录。',
            );
        }

        const cases = inline ?? await this.readCaseFile(caseFile as string);
        if (!cases.length) {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, '没有可执行的用例。');
        }
        if (cases.length > MAX_BATCH_CASES) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.invalidRequest,
                `一次最多 ${MAX_BATCH_CASES} 条用例，当前 ${cases.length}；请拆批执行。`,
            );
        }
        return cases.map((item) => this.normalizeCase(item));
    }

    private async readCaseFile(reference: string): Promise<BatchCaseInput[]> {
        const absolute = PathUtils.resolveReadPath(reference, this.root);
        let stat;
        try {
            stat = await fs.stat(absolute);
        } catch (error) {
            throw new EsbTcpError(
                ESB_TCP_ERROR_CODES.invalidRequest,
                `用例文件不存在：${reference}`,
                { detail: (error as Error).message },
            );
        }

        const files = stat.isDirectory()
            ? (await fs.readdir(absolute))
                .filter((name) => name.toLowerCase().endsWith('.json'))
                .sort((left, right) => left.localeCompare(right))
                .map((name) => path.join(absolute, name))
            : [absolute];

        const cases: BatchCaseInput[] = [];
        for (const file of files) {
            let text: string;
            try {
                text = await fs.readFile(file, 'utf8');
            } catch (error) {
                throw new EsbTcpError(
                    ESB_TCP_ERROR_CODES.invalidRequest,
                    `读取用例文件失败：${file}`,
                    { detail: (error as Error).message },
                );
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
            } catch (error) {
                throw new EsbTcpError(
                    ESB_TCP_ERROR_CODES.invalidRequest,
                    `用例文件不是合法 JSON：${file}`,
                    { detail: (error as Error).message },
                );
            }
            if (Array.isArray(parsed)) {
                cases.push(...parsed as BatchCaseInput[]);
            } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { cases?: unknown }).cases)) {
                cases.push(...(parsed as { cases: BatchCaseInput[] }).cases);
            } else if (parsed && typeof parsed === 'object') {
                const item = parsed as BatchCaseInput;
                cases.push({
                    ...item,
                    caseId: item.caseId ?? path.basename(file, path.extname(file)),
                });
            } else {
                throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, `用例文件内容既不是对象也不是数组：${file}`);
            }
        }
        return cases;
    }

    /** 兼容 tcp-client 的用例格式（requestText / connection / assertions）。 */
    private normalizeCase(item: BatchCaseInput): BatchCaseInput {
        if (!item || typeof item !== 'object') {
            throw new EsbTcpError(ESB_TCP_ERROR_CODES.invalidRequest, 'cases 里的每一项都必须是对象。');
        }
        const request = item.request ?? item.requestText;
        const assertions = item.assertions;
        return {
            ...item,
            request: typeof request === 'string' ? request : undefined,
            host: item.host ?? item.connection?.host,
            port: item.port ?? item.connection?.port,
            mode: item.mode ?? item.connection?.mode,
            connectTimeoutMs: item.connectTimeoutMs ?? item.connection?.connectTimeoutMs,
            readTimeoutMs: item.readTimeoutMs ?? item.connection?.readTimeoutMs,
            assertContains: item.assertContains ?? assertions?.contains,
            assertNotContains: item.assertNotContains ?? assertions?.notContains,
        };
    }

    private applyCaseOverrides(
        base: EsbTcpSessionConfig,
        item: BatchCaseInput,
        doc: EsbTcpConfigDocument,
    ): EsbTcpSessionConfig {
        let config: EsbTcpSessionConfig = base;
        if (item.target) {
            const target = findEsbTcpTarget(doc.targets, item.target);
            config = {
                ...base,
                sessionId: target.id,
                targetId: target.id,
                label: target.name,
                host: target.host,
                port: target.port,
                mode: target.mode,
                connectTimeoutMs: target.connectTimeoutMs,
                readTimeoutMs: target.readTimeoutMs,
                protocol: target.protocol,
            };
        }

        const host = item.host?.trim() || config.host;
        const port = Number.isInteger(item.port) ? Number(item.port) : config.port;
        const adHocId = `${host}-${port}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
        return {
            ...config,
            sessionId: host !== config.host || port !== config.port ? adHocId : config.sessionId,
            host,
            port,
            mode: normalizeMode(item.mode, config.mode),
            connectTimeoutMs: clampInt(
                item.connectTimeoutMs,
                100,
                ESB_TCP_LIMITS.connectTimeoutMaxMs,
                config.connectTimeoutMs,
            ),
            readTimeoutMs: clampInt(
                item.readTimeoutMs,
                100,
                ESB_TCP_LIMITS.readTimeoutMaxMs,
                config.readTimeoutMs,
            ),
            protocol: normalizeProtocol(item.protocol, config.protocol),
        };
    }

    // ─── 内部 ──────────────────────────────────────────────

    private async safeListSessions(context?: EsbTcpToolContext): Promise<EsbTcpSessionInfo[]> {
        const scope = this.agentScope(context);
        if (!this.client.hasWorker(scope, this.root)) return [];
        try {
            return await this.client.run(scope, this.root, 'session.list', {}, { timeoutMs: 10_000 }) as EsbTcpSessionInfo[];
        } catch {
            return [];
        }
    }

    private async persistHistory(
        limits: EsbTcpLimitsConfig,
        records: readonly EsbTcpHistoryRecord[],
        context?: EsbTcpToolContext,
    ): Promise<void> {
        if (!limits.history.enabled || !records.length) return;
        try {
            await appendHistory(this.agentScope(context).sessionDir, limits.history, records);
        } catch (error) {
            console.warn(`[EsbTcp] 历史写入失败（不影响本次结果）：${(error as Error).message}`);
        }
    }

    private toToolError(error: unknown): EsbTcpError {
        if (error instanceof EsbTcpError) return error;
        return new EsbTcpError(
            ESB_TCP_ERROR_CODES.readTimeout,
            error instanceof Error ? error.message : String(error),
            { detail: error instanceof Error ? error.stack : undefined },
        );
    }

    private enrichError(error: EsbTcpError, config: EsbTcpSessionConfig): EsbTcpError {
        const context = `target=${config.host}:${config.port} · session=${config.sessionId} · mode=${config.mode}`
            + ` · ${describeProtocol(config.protocol)}`;
        return new EsbTcpError(
            error.code,
            `${error.message}（${context}）`,
            { detail: error.detail, hint: error.hint ?? this.hintFor(error), traceId: error.traceId },
        );
    }

    private hintFor(error: EsbTcpError): string | undefined {
        switch (error.code) {
            case ESB_TCP_ERROR_CODES.headParseFailed:
                return `确认服务端头部是否为十进制长度串（strhead）或大端整数（strhead=false），且 msglength 与服务端一致；`
                    + `可用 esb_tcp_send { dryRun: true } 对照组包结果。编码推荐 ${SUPPORTED_ENCODINGS_HINT}。`;
            case ESB_TCP_ERROR_CODES.lengthInvalid:
                return '先核对 ishead（头部是否计入总长）与 msglength；必要时把 maxBodyBytes 调大。';
            case ESB_TCP_ERROR_CODES.incompletePacket:
                return '服务端可能未回包就断开，或长度字段与服务端不一致；可改用 LONG 模式复测，或加 includeHex 查看原始字节。';
            case ESB_TCP_ERROR_CODES.readTimeout:
                return '确认服务端确实会回包；长连接模式下若目标已断开，工具会自动重连重试一次。';
            case ESB_TCP_ERROR_CODES.connectFailed:
            case ESB_TCP_ERROR_CODES.connectTimeout:
                return '确认目标地址/端口可达、服务已启动；临时探测可用 host/port 参数。';
            case ESB_TCP_ERROR_CODES.encodingFailed:
                return `确认 protocol.encoding 受支持（${SUPPORTED_ENCODINGS_HINT}）。`;
            default:
                return undefined;
        }
    }

    private formatTable(columns: string[], rows: (string | number | null)[][]): string {
        if (!columns.length) return '(无列)';
        if (!rows.length) return '(0 行)';
        return [
            columns.join(' | '),
            ...rows.map((row) => columns
                .map((_column, index) => formatCell(row?.[index]))
                .join(' | ')),
        ].join('\n');
    }

    private toWorkspaceRelative(filePath: string): string {
        const relative = PathUtils.getRelativePath(filePath, this.root);
        return relative.startsWith('..') ? filePath : relative;
    }
}

function formatCell(value: unknown): string {
    if (value === null || value === undefined) return '-';
    const text = String(value).replace(/\r?\n/g, '⏎');
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** 单次执行的完整结果（内部结构；outputFormat=json 时对外暴露其中可编排字段）。 */
export interface EsbTcpSendOutcome {
    status: 'SUCCESS' | 'FAIL';
    text: string;
    payload: unknown;
    result: EsbTcpSendResult;
    history: EsbTcpHistoryRecord;
    errorCode?: string;
    errorMessage?: string;
}

/**
 * 结构化输出：workflow 的 tool 步骤会把对象放进 `steps.<name>.output`，
 * 可直接用 `${ .steps.probe.output.responseText }` 等表达式参与 when/set 判断。
 */
function buildSendJson(outcome: EsbTcpSendOutcome): Record<string, unknown> {
    const { result } = outcome;
    const limit = ESB_TCP_LIMITS.resultBytesDefault;
    const fullText = result.responseText ?? '';
    const truncated = fullText.length > limit;
    return {
        ok: outcome.status === 'SUCCESS',
        status: outcome.status,
        dryRun: result.dryRun,
        sessionId: result.sessionId,
        targetId: result.targetId ?? null,
        label: result.label ?? null,
        target: `${result.host}:${result.port}`,
        mode: result.mode,
        protocol: result.protocol,
        traceId: result.traceId,
        requestAt: result.requestAt,
        responseAt: result.responseAt,
        costMs: result.costMs,
        timezone: result.timezone,
        requestBytes: result.requestBytes,
        requestDeclaredLength: result.requestDeclaredLength,
        requestHead: result.requestHead,
        requestHex: result.requestHex,
        responseHead: result.responseHeadRaw,
        responseHeadHex: result.responseHeadHex,
        responseDeclaredLength: result.responseDeclaredLength,
        responseBytes: result.responseBytes,
        responseText: truncated ? fullText.slice(0, limit) : fullText,
        responseTextTruncated: truncated,
        responseHex: result.responseHex,
        errorCode: outcome.errorCode ?? null,
        errorMessage: outcome.errorMessage ?? null,
        assertFailures: outcome.errorCode === ESB_TCP_ERROR_CODES.assertFailed && outcome.errorMessage
            ? outcome.errorMessage.split('；')
            : [],
    };
}

/** 断言：包含/不包含；返回可读的失败清单。 */export function collectAssertionFailures(responseText: string, params: Record<string, unknown>): string[] {
    const contains = toStringList(params.assertContains);
    const notContains = toStringList(params.assertNotContains);
    const failures: string[] = [];
    for (const expected of contains) {
        if (!responseText.includes(expected)) {
            failures.push(`响应未包含期望内容: ${JSON.stringify(expected)}`);
        }
    }
    for (const forbidden of notContains) {
        if (responseText.includes(forbidden)) {
            failures.push(`响应包含禁止内容: ${JSON.stringify(forbidden)}`);
        }
    }
    return failures;
}

function toStringList(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value
            .map((item) => (typeof item === 'string' ? item : ''))
            .filter((item) => item.length > 0);
    }
    if (typeof value === 'string' && value.trim()) return [value];
    return [];
}
