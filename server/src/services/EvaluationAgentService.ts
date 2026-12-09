import { randomUUID } from "node:crypto";
import { AgentService } from "@/services/AgentService.js";
import { AgentTurnEngine, type AgentTurnEngineResult, type PrepareMessagesOptions } from "@/services/AgentTurnEngine.js";
import { AIProviderFactory } from "@/services/AIProviderFactory.js";
import { HistoryOptimizerService } from "@/services/HistoryOptimizerService.js";
import { MessagePreparationService } from "@/services/MessagePreparationService.js";
import { accumulateTokenUsage, type TokenUsage } from "@/utils/TokenUsage.js";
import type { ModelProviderConfig } from "@/services/SettingsService.js";
import { FileIO } from "@/utils/FileIO.js";
import { getBeijingLogTimePrefix } from "@/utils/TimeUtils.js";
import { resolveAgentStateRoot } from "@/utils/AgentSessionState.js";
import type { LLMRequestRecord } from "@/services/LLMRequestJournal.js";
import { selectVisionToolsMetadata, type VisionTurnState } from "@/services/AgentVisionService.js";

/** 最近一次评估报告落盘路径（工作区相对路径，系统内部上下文补充文件） */
const EVALUATION_REPORT_RELATIVE_PATH = ".evaluate/evl_result.md";

/** 评估报告不完整时，最多自动续写几次（避免无限循环） */
const MAX_REPORT_CONTINUATIONS = 2;

const getTS = () => getBeijingLogTimePrefix();

/**
 * 构建落盘用的评估报告文档。
 *
 * @returns 报告正文为空时返回 null —— 调用方应保留上一次有效报告，绝不用占位内容覆盖
 */
export function buildEvaluationReportDocument(finalReply: string, complete: boolean = true): string | null {
    const content = String(finalReply || "").trim();
    if (!content) return null;
    return [
        `<!-- 最近一次评估Agent评估报告 · 生成时间 ${getTS()} · 系统内部上下文补充文件 -->`,
        `<!-- 报告状态：${complete ? "完整" : "不完整/评估失败"} -->`,
        `<!-- 该文件仅保留最近一次评估结果，只有用户显式「清空历史会话」时才会被清除；Agent 工具禁止改写或删除。 -->`,
        "",
        content,
        "",
    ].join("\n");
}

export type EvaluationDecision =
    | "continue_main_agent"
    | "goal_achieved"
    | "goal_unachievable"
    | "need_user_input"
    /** 评估Agent未能产出完整报告（输出被截断/异常），不得据此驱动主Agent修复循环 */
    | "evaluation_failed";

/** 评估报告完整性检查结果 */
interface ReportIntegrity {
    complete: boolean;
    hasHeading: boolean;
    hasIssueCount: boolean;
    hasP0P1Count: boolean;
    hasDecision: boolean;
    hasRepairList: boolean;
    requiresRepairList: boolean;
    length: number;
}

interface ResolvedReport {
    report: string;
    source: string;
    integrity: ReportIntegrity;
}

export interface EvaluationAgentInput {
    agentService: AgentService;
    root: string;
    userId: string;
    traceId: string;
    /** 对话级缓存 key（后端生成），同一对话内复用系统提示词缓存 */
    requestId?: string;
    locale?: string;
    abortSignal?: AbortSignal;
    emit: (chunk: any) => void;
    providerConfig: ModelProviderConfig;
    modelId: string;
    thinkingOptions: any;
    userInstruction: string;
    mainAgentFinalReply: string;
    resumeRequest?: LLMRequestRecord;
    /**
     * 主 Agent 本轮已开启视觉理解时传入同一份 VisionTurnState。
     * 评估 Agent 不得重新创建状态，否则图片去重会失效，也不得依赖全局开关。
     */
    visionState?: VisionTurnState;
    /**
     * 是否把评估报告落盘到 `.evaluate/evl_result.md`（默认 true）。
     * Workflow evaluator 应传 false，避免覆盖主 Agent 的评估报告。
     */
    persistReport?: boolean;
    /** 限制评估 Agent 可用的工具（默认不限制，保持现有行为） */
    allowedToolNames?: ReadonlySet<string>;
    /** 跳过 LLM 请求日志（workflow 步骤不参与 chat 崩溃恢复） */
    skipJournal?: boolean;
    /** 跳过 Telemetry 写盘（Worker/批量评估场景由调用方统一记录） */
    skipTelemetry?: boolean;
    /** 最大轮次上限（默认不限制；workflow 步骤建议传入） */
    maxTurns?: number;
    /** 可选模型请求门控，失败时向调用方传播。 */
    beforeApiRequest?: () => Promise<void>;
    afterApiRequest?: (usage: TokenUsage | null) => void;
    telemetrySink?: (usage: TokenUsage, modelId: string) => void;
}

export interface EvaluationAgentOutput {
    decision: EvaluationDecision;
    finalReply: string;
    reportContent: string;
    usage: TokenUsage | null;
}

/**
 * 评估Agent：
 * - 使用独立 evaluator-agent.json 系统提示词
 * - 仅注入「用户指令 + 主Agent最终回复」作为任务上下文
 * - 复用主Agent同款工具链，支持评估任务 TODO 化与工作区核验
 * - 评估结果通过内存传递；最近一次评估报告落盘 .evaluate/evl_result.md，
 *   供多轮对话中主Agent在上下文缺少评估报告时按需检索补充（一般情况下无需读取）
 */
export class EvaluationAgentService {
    private static instance: EvaluationAgentService;

    public static getInstance(): EvaluationAgentService {
        if (!this.instance) {
            this.instance = new EvaluationAgentService();
        }
        return this.instance;
    }

    public async runEvaluation(input: EvaluationAgentInput): Promise<EvaluationAgentOutput> {
        const {
            agentService,
            root,
            userId,
            traceId,
            requestId,
            locale,
            abortSignal,
            emit,
            providerConfig,
            modelId,
            thinkingOptions,
            userInstruction,
            mainAgentFinalReply,
            resumeRequest,
            visionState,
            persistReport,
            allowedToolNames,
            skipJournal,
            skipTelemetry,
            maxTurns,
            beforeApiRequest,
            afterApiRequest,
            telemetrySink,
        } = input;

        // workflow evaluator 等调用方可能不传 requestId；兜底生成本次评估的
        // 提示词缓存 key，避免每轮工具调用后重复扫描工作区/技能/规则。
        const effectiveRequestId = requestId || randomUUID();

        const evaluationTask = [
            "你现在是评估专家Agent，请执行完整评估闭环。",
            "",
            "【用户原始指令】",
            userInstruction || "(空)",
            "",
            "【主Agent最新最终回复】",
            mainAgentFinalReply || "(空)",
            "",
            "【你的评估任务】",
            "0. 严禁直接相信主Agent最终回复，必须逐项独立核查；未核查项明确标注为未验证。",
            "1. 先解析最终回复中的「文件变更清单」确定核验范围：",
            "   - 有清单：优先核验这些工作区相对路径及直接依赖证据；创建/修改类查存在性与内容一致性，删除类查确已不存在或有删除证据。",
            "   - 声明「没有创建、修改、删除任何文件」且用户不要求落盘：不要以文件系统扫描为主路径，主要核验回复本身的事实、逻辑、完整性与风险说明。",
            "   - 用户要求文件产出但主Agent声明无变更，或清单缺失/含糊：判为问题，要求主Agent补充或修正。",
            "2. 结合工作区真实产出核验（可调工具，必要时规划并执行 TODO）",
            "   - 你与主Agent共享同一套工具（含 playwright__browser_* 与 read_skill）。",
            "   - 临时产物必须统一在 `.temp/` 下；落在别处且用户未要求该位置即判为问题并给出迁移建议。",
            "3. 输出结构化报告：目标、文件变更清单解析、证据、差距、风险、后续动作",
            "   - 必须输出完整 Markdown 报告正文，不得只给简短结论；结果通过内存传给主Agent，需完整可追溯。",
            "   - 结论为继续迭代时，后续动作必须指向原文件原路径局部修复（路径、位置或可定位区域、最小修复动作、复查方式），并输出「可直接修复清单」（每项含 P0/P1/P2/P3 等级、文件路径、页码/行号/区域、问题描述、修复动作、复查方式）。",
            "   - 已能定位问题并给出修复动作（如 P1 已给出目标文件与建议）时必须要求主Agent直接修复，不得要求用户确认。",
            "   - 仅确需外部素材、账号授权、用户主观取舍，或无法定位目标文件/修复动作时，才可选「需要用户进一步操作或提供信息」。",
            "   - 禁止建议新建 V2/V3/新版/修正版/最终版等平行文件绕开问题；除非用户明确要求多版本，必须收敛到原交付文件。",
            "4. 最后一节给出「最终判定」，只能是四类之一：已经达成目标 / 需要主Agent继续迭代 / 条件不满足、目标无法达成 / 需要用户进一步操作或提供信息",
            "5. 结尾先输出固定字段「问题个数：N」与「P0+P1问题个数：M」（M 为 P0+P1 总数，0≤M≤N）。无法确认时保守输出 问题个数：1、P0+P1问题个数：1 并说明原因；两个数值必须是单一确定值，禁止区间、中文数字、约数或省略。",
            "6. 结尾给出单行「执行结论：<四类之一>」。",
            "7. 禁止声称已写入/保存文件：报告通过系统消息直接传给主Agent，无需落盘。",
            "8. 数值核验：涉及金额、比例、统计、单位、日期等数值时，必须用 `calculate` 或脚本独立复算，核对主Agent给出的数值与算式；无算式、口径不明或与复算结果不一致即判为问题。"
        ].join("\n");

        const finalLocale = locale || "zh-CN";
        const pinnedUserMessage = resumeRequest?.metadata.recoveryContext?.pinnedUserMessage || evaluationTask;
        const prepareMessages = async (msgs: any[], options?: PrepareMessagesOptions) => {
            const systemPrompt = await agentService.buildSystemPrompt(
                userId,
                finalLocale,
                "evaluator-agent.json",
                root,
                effectiveRequestId,
                userInstruction,
                { visionEnabled: visionState !== undefined },
            );
            return MessagePreparationService.buildMessages({
                systemPrompt,
                pinnedUserMessage,
                pinnedUserPrefix: "",
                incomingMessages: msgs,
                provider: providerConfig,
                ...(options?.forceCompact ? { forceCompact: true } : {}),
            });
        };

        // 与主Agent一致：先走一遍历史压缩入口（评估Agent默认初始为空历史，后续可平滑扩展）
        const historyToOptimize: any[] = [];
        const optimizedMessages = resumeRequest
            ? historyToOptimize
            : (await HistoryOptimizerService.getInstance().optimizeHistory(historyToOptimize, userId, root)).messages;

        const activeHistory = resumeRequest
            ? resumeRequest.payload.messages
            : await prepareMessages(optimizedMessages);
        const toolsMetadata = selectVisionToolsMetadata(
            agentService.getSharedToolsMetadata(allowedToolNames),
            visionState !== undefined,
        );

        const client = AIProviderFactory.getClient(providerConfig);

        let turnResultUsage: TokenUsage | null = null;
        let finalReply = "";
        let decision: EvaluationDecision = "continue_main_agent";
        let issueCount = 1;
        let p0p1IssueCount = 1;
        let finalReportComplete = true;

        let requestGateFailed = false;

        const executeTurns = async (
            history: any[],
            forceFinalAnswer: boolean,
            isFirstAttempt: boolean,
        ): Promise<AgentTurnEngineResult> => {
            const result = await AgentTurnEngine.runTurns({
                client,
                finalModelId: modelId,
                activeHistory: history,
                toolsMetadata,
                thinkingOptions,
                agentService,
                root,
                userId,
                currentTraceId: traceId,
                optimizedMessages,
                lastUserMsgRecord: { role: "user", content: evaluationTask },
                prepareMessages,
                abortSignal,
                emit,
                startTimeStamp: Date.now(),
                totalSteps: 0,
                /** 评估Agent对话旅程独立存放，不污染主Agent持久化历史 */
                skipPersist: true,
                /**
                 * 评估报告由本服务落盘（`.evaluate/` 对 Agent 工具写保护），
                 * 评估 Agent 无法也无需用工具证明「报告已写入」，因此关闭完成声明凭证校验。
                 */
                disableClaimGuard: true,
                provider: providerConfig,
                agentStage: "评估Agent",
                allowedToolNames,
                visionState,
                skipJournal,
                skipTelemetry,
                maxTurns,
                forceFinalAnswer,
                beforeApiRequest: beforeApiRequest && (async () => {
                    try {
                        await beforeApiRequest();
                    } catch (error) {
                        requestGateFailed = true;
                        throw error;
                    }
                }),
                afterApiRequest: afterApiRequest && ((usage) => {
                    try {
                        afterApiRequest(usage);
                    } catch (error) {
                        requestGateFailed = true;
                        throw error;
                    }
                }),
                telemetrySink,
                recoveryContext: {
                    userInstruction,
                    pinnedUserMessage,
                    mainAgentFinalReply,
                },
                // 只有第一次请求需要重放崩溃前的原始 payload；续写必须使用新构造的历史。
                resumeRequest: isFirstAttempt ? resumeRequest : undefined,
            });
            turnResultUsage = accumulateTokenUsage(turnResultUsage, result.usage);
            return result;
        };

        try {
            let turnResult = await executeTurns(activeHistory, false, true);
            let resolved = this.resolveReport(turnResult);

            // 评估报告必须是完整正文；只拿到标题/开头时不能直接交给主Agent，
            // 否则主Agent会按一个不存在的「可直接修复清单」反复扫描工作区。
            // 即使字段齐全，只要 finish_reason=length 也强制续写一次，避免尾部清单被截断。
            let continuationRounds = 0;
            let shouldContinue = !resolved.integrity.complete
                || (turnResult.finishReason === "length" && continuationRounds === 0);
            while (shouldContinue
                && continuationRounds < MAX_REPORT_CONTINUATIONS
                && !abortSignal?.aborted) {
                const partial = resolved.report;
                const missing = this.describeMissingReportParts(resolved.integrity);
                console.warn(
                    `${getTS()} [EvaluationAgent] 评估报告不完整（缺少：${missing}；`
                    + `finishReason=${turnResult.finishReason ?? "unknown"}；长度=${partial.length}），`
                    + `正在自动续写（第 ${continuationRounds + 1}/${MAX_REPORT_CONTINUATIONS} 次）...`,
                );
                emit({
                    type: "stage",
                    content: `评估报告不完整（缺少：${missing}），正在自动续写完整报告...`,
                });

                const continuationHistory = this.buildContinuationHistory(
                    turnResult,
                    partial,
                    this.buildContinuationDirective(resolved.integrity, turnResult.finishReason),
                    providerConfig,
                );
                const nextResult = await executeTurns(continuationHistory, true, false);
                const nextResolved = this.resolveReport(nextResult);

                if (nextResolved.integrity.complete) {
                    resolved = nextResolved;
                    turnResult = nextResult;
                    break;
                }

                // 强制续写时模型可能只回一句“报告已完整输出”。原报告已完整时保留原报告，
                // 不要把确认语拼进正文。
                if (resolved.integrity.complete
                    && nextResolved.report.length < 120
                    && !/(?:问题个数|执行结论|可直接修复清单)/.test(nextResolved.report)) {
                    turnResult = nextResult;
                    break;
                }

                if (nextResolved.report) {
                    const combined = this.combineReportSegments(partial, nextResolved.report);
                    resolved = {
                        report: combined,
                        source: "continuation",
                        integrity: this.inspectReport(combined),
                    };
                }
                turnResult = nextResult;
                continuationRounds++;
                shouldContinue = !resolved.integrity.complete
                    && continuationRounds < MAX_REPORT_CONTINUATIONS
                    && !abortSignal?.aborted;
            }

            if (abortSignal?.aborted) {
                const abortError = new Error("评估Agent请求已取消");
                abortError.name = "AbortError";
                throw abortError;
            }

            finalReply = resolved.report.trim();
            finalReportComplete = resolved.integrity.complete;

            if (finalReportComplete) {
                decision = this.parseDecision(finalReply);
                issueCount = this.parseIssueCount(finalReply);
                p0p1IssueCount = this.parseP0P1IssueCount(finalReply, issueCount);

                // 质量门禁：仅 P0+P1 级别问题阻塞交付，P2/P3 不阻塞。
                // 评估失败是终局信号，不能被 P0/P1 计数改写成“继续迭代”。
                if (decision !== "evaluation_failed" && p0p1IssueCount > 0) {
                    decision = "continue_main_agent";
                }
            } else {
                decision = "evaluation_failed";
                issueCount = 1;
                p0p1IssueCount = 1;
                finalReply = this.buildIncompleteReport(resolved, turnResult);
                console.error(
                    `${getTS()} [EvaluationAgent] 评估报告仍不完整，已终止修复循环：`
                    + `missing=${this.describeMissingReportParts(resolved.integrity)}，`
                    + `finishReason=${turnResult.finishReason ?? "unknown"}，`
                    + `length=${resolved.report.length}，user=${userId}`,
                );
            }
        } catch (err: any) {
            if (requestGateFailed || err?.name === "AbortError" || abortSignal?.aborted) throw err;
            const errMsg = String(err?.message || err || "未知异常").trim();
            // 评估异常不能伪装成“需要主Agent继续迭代”：否则主Agent会把异常文本
            // 当成修复清单，反复扫描工作区却找不到可执行项。
            decision = "evaluation_failed";
            issueCount = 1;
            p0p1IssueCount = 1;
            finalReportComplete = false;
            finalReply = [
                "## 评估执行异常",
                "",
                `评估Agent在运行过程中出现异常：${errMsg}`,
                "",
                "系统已停止本轮修复循环；请重试评估，不要依据本报告臆造「可直接修复清单」。",
                "",
                "问题个数：1",
                "P0+P1问题个数：1",
                "执行结论：评估失败",
            ].join("\n");
            console.error(`${getTS()} [EvaluationAgent] runTurns failed for user: ${userId}`, err);
        }

        const reportContent = finalReply;

        // 【持久化】最近一次评估报告落盘到工作区 .evaluate/evl_result.md（覆盖式）。
        // 供多轮对话中主Agent在上下文缺少评估报告时按需检索补充；一般情况下无需读取。
        // 失败不应影响评估主流程，这里仅告警。
        if (persistReport !== false) {
            try {
                await this.saveEvaluationReport(root, finalReply, finalReportComplete);
            } catch (persistErr) {
                console.warn(
                    `${getTS()} [EvaluationAgent] Failed to persist evaluation report to ${EVALUATION_REPORT_RELATIVE_PATH}:`,
                    persistErr
                );
            }
        }

        console.log(`${getTS()} [EvaluationAgent] Evaluation finished for user: ${userId}, decision: ${decision}, issueCount: ${issueCount}, p0p1IssueCount: ${p0p1IssueCount}`);

        // 本次评估自行生成的缓存 key：评估结束后清理，避免 workflow/内部调用长期占用
        // 全局提示词缓存（chat 路径由 AgentChatComponent 统一清理）。
        if (!requestId) {
            try {
                agentService.clearSystemPromptCache(effectiveRequestId);
            } catch (cacheErr) {
                console.warn(`${getTS()} [EvaluationAgent] Failed to clear system prompt cache:`, cacheErr);
            }
        }

        return {
            decision,
            finalReply,
            reportContent,
            usage: turnResultUsage,
        };
    }

    /**
     * 检查评估报告是否满足交付契约：
     * - 固定标题「# 评估Agent的评估报告」
     * - 「问题个数：N」
     * - 「执行结论：...」
     * - 结论为需要继续迭代时，必须包含「可直接修复清单」
     *
     * 只有完整报告才允许进入主Agent修复循环；仅拿到标题/开头时视为评估失败。
     */
    private inspectReport(report: string): ReportIntegrity {
        const text = String(report || "").trim();
        // 字段检测使用去掉 markdown 修饰后的文本：模型输出的字段常带加粗
        // （如「**问题个数：13**」），直接对原文做 ^ 锚定匹配会把完整报告误判为缺失字段，
        // 进而触发无意义的续写并在续写预算耗尽后错误终止修复循环。
        const detectionText = text
            .split(/\r?\n/)
            .map((line) => this.normalizeDecisionLine(line))
            .join("\n");

        const hasHeading = /(?:^|\n)\s*#{1,6}\s*评估Agent的评估报告/.test(text);
        const hasIssueCount = /(?:^|\n)\s*(?:问题个数|问题数量|问题数)\s*[：:]\s*\d+/.test(detectionText);
        const hasP0P1Count = /(?:^|\n)\s*(?:P0\+P1问题个数|P0P1问题个数|P0\+P1问题数|P0P1问题数)\s*[：:]\s*\d+/.test(detectionText);
        const hasDecision = /(?:^|\n)\s*执行结论\s*[：:]/.test(detectionText);
        const hasRepairList = /(?:可直接修复清单|修复清单)/.test(detectionText);

        const decisionLine = detectionText
            .split(/\r?\n/)
            .find((line) => /^执行结论\s*[：:]/.test(line));
        const requiresRepairList = (!!decisionLine
            && decisionLine.replace(/\s+/g, "").includes("需要主Agent继续迭代"))
            // 兼容“执行结论：”与结论文字之间被换行/空格拆开的情况
            || /执行结论\s*[：:][\s\S]{0,40}需要主Agent继续迭代/.test(detectionText);

        const complete = text.length >= 40
            && hasHeading
            && hasIssueCount
            && hasDecision
            && (!requiresRepairList || hasRepairList);

        return {
            complete,
            hasHeading,
            hasIssueCount,
            hasP0P1Count,
            hasDecision,
            hasRepairList,
            requiresRepairList,
            length: text.length,
        };
    }

    /**
     * 从「最终答复 / 推理内容 / 历史 assistant 消息」中挑选最完整的评估报告。
     * 某些模型会把完整报告写进 reasoning_content，或把报告写在带工具调用的
     * 中间轮次里，而最终 content 只剩一行开头；此时必须回退到更完整的候选。
     */
    private resolveReport(result: AgentTurnEngineResult): ResolvedReport {
        const finalContent = String(result.finalAssistantContent || "").trim();
        const finalIntegrity = this.inspectReport(finalContent);
        if (finalIntegrity.complete) {
            return { report: finalContent, source: "final", integrity: finalIntegrity };
        }

        const candidates: Array<{ source: string; text: string }> = [];
        const reasoning = String(result.finalAssistantReasoning || "").trim();
        if (reasoning) candidates.push({ source: "reasoning", text: reasoning });

        (result.activeHistory || []).forEach((message: any, index: number) => {
            if (message?.role !== "assistant" || typeof message.content !== "string") return;
            const text = message.content.trim();
            if (text) candidates.push({ source: `history#${index}`, text });
        });

        const completeCandidates = candidates
            .map((candidate) => ({ ...candidate, integrity: this.inspectReport(candidate.text) }))
            .filter((candidate) => candidate.integrity.complete)
            .sort((left, right) => right.text.length - left.text.length);

        if (completeCandidates.length > 0) {
            const best = completeCandidates[0];
            console.warn(
                `${getTS()} [EvaluationAgent] 最终答复不完整（长度=${finalContent.length}），`
                + `改用 ${best.source} 中的完整报告（长度=${best.text.length}）`,
            );
            return { report: best.text, source: best.source, integrity: best.integrity };
        }

        // 没有完整候选：优先保留最终答复，避免把更长的中间草稿误当成结论。
        const fallback = finalContent
            ? { source: "final", text: finalContent }
            : (candidates.sort((left, right) => right.text.length - left.text.length)[0]
                ?? { source: "none", text: "" });

        return {
            report: fallback.text,
            source: fallback.source,
            integrity: this.inspectReport(fallback.text),
        };
    }

    private describeMissingReportParts(integrity: ReportIntegrity): string {
        const missing: string[] = [];
        if (!integrity.hasHeading) missing.push("标题「# 评估Agent的评估报告」");
        if (!integrity.hasIssueCount) missing.push("「问题个数：N」");
        if (!integrity.hasDecision) missing.push("「执行结论：...」");
        if (integrity.requiresRepairList && !integrity.hasRepairList) missing.push("「可直接修复清单」");
        return missing.length > 0 ? missing.join("、") : "完整报告正文";
    }

    private buildContinuationDirective(integrity: ReportIntegrity, finishReason: string | null): string {
        const missing = this.describeMissingReportParts(integrity);
        return [
            "【评估报告续写】",
            "你上一次的最终答复不是完整的评估报告：可能被输出长度上限截断，或只输出了开头。",
            `缺失内容：${missing}。`,
            finishReason === "length" ? "上次请求的 finish_reason=length，确认输出已被截断。" : "",
            "请立即输出完整评估报告正文：",
            "- 必须以「# 评估Agent的评估报告」开头；",
            "- 必须包含「问题个数：N」「P0+P1问题个数：M」「执行结论：<四类之一>」；",
            "- 若结论为「需要主Agent继续迭代」，必须包含「可直接修复清单」，逐项给出 P0-P3、文件路径、位置、问题描述、最小修复动作和复查方式；",
            "- 不要调用任何工具；不要只输出标题或摘要；如果无法从中断处续写，请重新输出完整报告。",
        ].filter(Boolean).join("\n");
    }

    private buildContinuationHistory(
        result: AgentTurnEngineResult,
        partial: string,
        directive: string,
        provider: Partial<ModelProviderConfig>,
    ): any[] {
        const reasoning = typeof result.finalAssistantReasoning === "string"
            && result.finalAssistantReasoning.trim()
            ? result.finalAssistantReasoning
            : "continue";
        // 续写请求同样携带 tools：DeepSeek thinking mode 要求请求体里「每一条」assistant
        // 消息都带非空 reasoning_content，缺字段或空串都可能被拒（真实日志 request-583 → response-584）。
        // 历史中若有 assistant 缺该字段或该字段为空（例如崩溃恢复取回的旧 payload），
        // 统一回填 "continue"，而不是省略字段或写入空串。
        const history = (result.activeHistory || []).map((message: any) => {
            if (message?.role !== "assistant") return message;
            if (typeof message.reasoning_content === "string" && message.reasoning_content.trim()) return message;
            return { ...message, reasoning_content: "continue" };
        });
        const partialText = String(partial || "").trim();
        const last = history[history.length - 1];
        const alreadyPresent = last?.role === "assistant"
            && typeof last.content === "string"
            && last.content.trim() === partialText;

        if (partialText && !alreadyPresent) {
            // 始终显式写入非空 reasoning_content（空推理写 "continue"），绝不省略该字段。
            history.push({ role: "assistant", content: partialText, reasoning_content: reasoning });
        }

        history.push(AIProviderFactory.buildMidConversationDirective(provider, directive));
        return history;
    }

    /** 合并两次续写片段；模型重新从头输出时取更完整的一份，避免重复拼接。 */
    private combineReportSegments(partial: string, continuation: string): string {
        const left = String(partial || "").trim();
        const right = String(continuation || "").trim();
        if (!left) return right;
        if (!right) return left;

        if (/(?:^|\n)\s*#{1,3}\s*评估Agent的评估报告/.test(right)) {
            return right.length >= left.length ? right : left;
        }
        if (left.endsWith(right)) return left;

        const maxOverlap = Math.min(200, left.length, right.length);
        for (let length = maxOverlap; length > 0; length--) {
            if (left.slice(-length) === right.slice(0, length)) {
                return left + right.slice(length);
            }
        }
        return `${left}${left.endsWith("\n") ? "" : "\n"}${right}`;
    }

    private buildIncompleteReport(resolved: ResolvedReport, result: AgentTurnEngineResult): string {
        const missing = this.describeMissingReportParts(resolved.integrity);
        const received = resolved.report.trim();
        const lines = [
            "## 评估执行异常",
            "",
            "评估Agent未能生成完整评估报告，系统已停止本轮修复循环，避免主Agent依据不完整报告臆造问题清单。",
            "",
            `- 报告完整性：不完整（缺少：${missing}）`,
            `- 已接收内容长度：${received.length} 字符`,
            `- finish_reason：${result.finishReason ?? "unknown"}`,
        ];
        if (received) {
            lines.push("", "### 已接收到的报告片段", "", received);
        }
        lines.push(
            "",
            "问题个数：1",
            "P0+P1问题个数：1",
            "执行结论：评估失败",
        );
        return lines.join("\n");
    }

    /**
     * 将最近一次评估报告写入工作区 `.evaluate/evl_result.md`（覆盖式）。
     * - 系统内部上下文补充文件：多轮对话中主Agent若发现上下文中缺少评估报告，
     *   可通过 read_file 读取本文件补充信息；一般情况下无需读取。
     * - 原样保留报告正文（含一级标题「# 评估Agent的评估报告」），仅在文件头追加
     *   HTML 注释形式的元信息，不影响 Markdown 渲染与标题识别。
     * - 写入失败由调用方 try/catch 兜底，不影响评估主流程。
     */
    private async saveEvaluationReport(
        root: string,
        finalReply: string,
        complete: boolean = true,
    ): Promise<void> {
        const document = buildEvaluationReportDocument(finalReply, complete);
        if (document === null) {
            // 空报告绝不覆盖：保留上一次有效评估结果，避免「最后一轮评估结果被清空」
            console.warn(
                `${getTS()} [EvaluationAgent] Empty evaluation report; keeping the previous `
                + `${EVALUATION_REPORT_RELATIVE_PATH} untouched.`,
            );
            return;
        }
        await FileIO.writeFile(EVALUATION_REPORT_RELATIVE_PATH, resolveAgentStateRoot(root, 'evaluation'), document);
    }

    private normalizeDecisionLine(line: string): string {
        let normalized = String(line || "").trim();
        // 去掉 Markdown ATX 标题前缀（「## 问题个数：10」「### 执行结论：...」）。
        // 模型经常把固定字段写成小节标题，若只剥离行首的列表/引用标记，
        // 这些完整字段会被 ^ 锚定匹配判成缺失，进而误触发续写并最终 evaluation_failed。
        normalized = normalized.replace(/^#{1,6}\s*/, "");
        // Remove common markdown prefixes: quote/list/ordered-list
        normalized = normalized.replace(/^\s*(?:>+\s*)?(?:(?:[-*+]\s+)|(?:\d+\.\s+))?/, "");
        // 去掉行内加粗/斜体/删除线/行内代码标记：
        // 模型经常输出「**问题个数：13**」「**执行结论：需要主Agent继续迭代**」，
        // 若只去掉首尾修饰符，「**问题个数**：13」这类写法仍会被判成缺失字段。
        normalized = normalized.replace(/[*_~`]/g, "");
        return normalized.trim();
    }

    private parseDecision(finalReply: string): EvaluationDecision {
        const source = String(finalReply || "");
        const text = source.replace(/\s+/g, "");

        // 优先解析“执行结论：xxx”这一显式字段，降低误判概率。
        const explicitLine = source
            .split(/\r?\n/)
            .map((line) => this.normalizeDecisionLine(line))
            .find((line) => /^执行结论\s*[：:]/.test(line));

        if (explicitLine) {
            const normalized = explicitLine.replace(/\s+/g, "");
            if (normalized.includes("评估失败")) return "evaluation_failed";
            if (normalized.includes("需要主Agent继续迭代")) return "continue_main_agent";
            if (normalized.includes("已经达成目标")) return "goal_achieved";
            if (normalized.includes("条件不满足、目标无法达成") || normalized.includes("无法达成")) return "goal_unachievable";
            if (normalized.includes("需要用户进一步操作或提供信息") || normalized.includes("需要用户操作") || normalized.includes("需要用户提供信息")) {
                return "need_user_input";
            }
        }

        if (!text) return "continue_main_agent";
        if (text.includes("执行结论：评估失败") || text.includes("评估报告不完整") || text.includes("评估执行异常")) {
            return "evaluation_failed";
        }
        if (text.includes("需要主Agent继续迭代") || text.includes("执行结论：需要主Agent继续迭代")) {
            return "continue_main_agent";
        }
        if (text.includes("已经达成目标") || text.includes("执行结论：已经达成目标")) {
            return "goal_achieved";
        }
        if (text.includes("条件不满足、目标无法达成") || text.includes("无法达成")) {
            return "goal_unachievable";
        }
        if (text.includes("需要用户进一步操作或提供信息") || text.includes("需要用户操作") || text.includes("需要用户提供信息")) {
            return "need_user_input";
        }

        // 歧义输出不再静默放行为“继续迭代”，直接要求补充信息。
        return "need_user_input";
    }

    /**
     * 解析评估报告中的 P0+P1 级别问题个数。
     * 质量门禁仅以此值为准：P0+P1=0 时放行，P2/P3 不阻塞交付。
     * 若报告未显式给出该字段，保守回退到总问题数（issueCount）。
     */
    private parseP0P1IssueCount(finalReply: string, fallbackTotalIssueCount: number): number {
        const source = String(finalReply || "");
        if (!source.trim()) return fallbackTotalIssueCount;

        // 优先解析显式字段：P0+P1问题个数/P0P1问题个数：M
        const explicitLine = source
            .split(/\r?\n/)
            .map((line) => this.normalizeDecisionLine(line))
            .find((line) => /^(P0\+P1问题个数|P0P1问题个数|P0\+P1问题数|P0P1问题数)\s*[：:]/.test(line));

        if (explicitLine) {
            const normalized = explicitLine.replace(/\s+/g, "");
            const m = normalized.match(/(?:P0\+P1问题个数|P0P1问题个数|P0\+P1问题数|P0P1问题数)[：:](\d+)/);
            if (m) {
                const count = Number(m[1] || 0);
                // P0+P1 不应超过总问题数，若超过则以上限为准
                return Math.min(count, fallbackTotalIssueCount);
            }
            if (/(?:P0\+P1问题个数|P0P1问题个数|P0\+P1问题数|P0P1问题数)[：:](?:0|0个?)/.test(normalized)) return 0;
        }

        // 回退：尝试从「可直接修复清单」中统计 P0/P1 标记
        const p0p1Matches = source.match(/[（(]P[01][）)]/g);
        if (p0p1Matches && p0p1Matches.length > 0) {
            return Math.min(p0p1Matches.length, fallbackTotalIssueCount);
        }

        // 无法解析 P0+P1 计数时，保守使用总问题数
        return fallbackTotalIssueCount;
    }

    private parseIssueCount(finalReply: string): number {
        const source = String(finalReply || "");
        if (!source.trim()) return 1;

        // 优先解析显式字段：问题个数/问题数量/问题数：N
        const explicitLine = source
            .split(/\r?\n/)
            .map((line) => this.normalizeDecisionLine(line))
            .find((line) => /^(问题个数|问题数量|问题数)\s*[：:]/.test(line));

        if (explicitLine) {
            const normalized = explicitLine.replace(/\s+/g, "");
            const m = normalized.match(/(?:问题个数|问题数量|问题数)[：:](\d+)/);
            if (m) return Number(m[1] || 0);
            if (/(?:问题个数|问题数量|问题数)[：:](?:0|0个?)/.test(normalized)) return 0;
        }

        // 回退：全文提取“问题X个/发现X个问题/问题共X项”等表述。
        const normalized = source.replace(/\s+/g, "");
        const patterns = [
            /(?:问题个数|问题数量|问题数)[：:]?(\d+)/,
            /发现(\d+)个问题/,
            /存在(\d+)个问题/,
            /问题(?:共计|共|合计)?(\d+)(?:个|项)/,
        ];

        for (const pattern of patterns) {
            const match = normalized.match(pattern);
            if (match) return Number(match[1] || 0);
        }

        if (/无问题|没有问题|问题为0|问题=0|问题:0|问题：0/.test(normalized)) {
            return 0;
        }

        // 无法解析时保持保守策略：视为存在问题，促使主Agent继续迭代。
        return 1;
    }
}
