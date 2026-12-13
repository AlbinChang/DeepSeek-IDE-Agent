import { randomUUID } from "node:crypto";
import { describeHttpStatusHint } from '@/utils/ApiRetryUtils.js';
import { AgentService } from "@/services/AgentService.js";
import { AIProviderFactory } from "@/services/AIProviderFactory.js";
import type { ModelProviderConfig } from "@/services/SettingsService.js";
import { HistoryOptimizerService } from "@/services/HistoryOptimizerService.js";
import { TodoService } from "@/services/TodoService.js";
import { TelemetryService } from "@/services/TelemetryService.js";
import { AgentTurnEngine, type PrepareMessagesOptions } from "@/services/AgentTurnEngine.js";
import { EvaluationAgentService } from "@/services/EvaluationAgentService.js";
import { requiresUserInputOrDecision } from "@/services/UserInputIntent.js";
import type { ToolEvidence } from "@/services/CompletionClaimGuard.js";
import { MessagePreparationService, foldPreviousReplyIntoUserIntent } from "@/services/MessagePreparationService.js";
import { FileIO } from "@/utils/FileIO.js";
import { resolveAgentStateRoot } from "@/utils/AgentSessionState.js";
import { getBeijingLogTimePrefix } from "@/utils/TimeUtils.js";
import { accumulateTokenUsage, type TokenUsage } from "@/utils/TokenUsage.js";
import {
    LLMRequestJournal,
    type LLMRequestRecord,
} from "@/services/LLMRequestJournal.js";
import { LLMResponseLog } from "@/services/LLMResponseLog.js";
import { OfficeCliService } from "@/services/OfficeCliService.js";
import { mentionsOfficeTask } from "@/tools/OfficeTools.js";
import { config as globalConfig } from "@/config/index.js";
import {
    buildInitialVisionMessageContent,
    createVisionTurnState,
    formatVisionErrorMessage,
    prepareInitialVisionImages,
    resolveVisionEnabledForChat,
    selectVisionToolsMetadata,
    type VisionAttachmentReference,
} from "@/services/AgentVisionService.js";

const getTS = () => getBeijingLogTimePrefix();

export interface AgentChatVisionOptions {
    enabled?: boolean;
    imageAttachments?: VisionAttachmentReference[];
}

function textContentOf(messageContent: unknown): string {
    if (typeof messageContent === "string") return messageContent;
    if (!Array.isArray(messageContent)) return String(messageContent ?? "");
    return messageContent
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n");
}

function recoveryTextOf(content: string | any[]): string {
    const text = textContentOf(content);
    const imageCount = Array.isArray(content)
        ? content.filter((block) => block?.type === "image_url").length
        : 0;
    return imageCount > 0
        ? `${text}\n[本轮图片 ${imageCount} 片；恢复请求不重复携带图片内容]`
        : text;
}

function extractSessionHistory(record: LLMRequestRecord, pinnedUserMessage?: string): any[] {
    const messages = record.payload.messages.filter((message: any) => message?.role !== "system");
    if (typeof pinnedUserMessage === "string") {
        for (let index = messages.length - 1; index >= 0; index--) {
            if (messages[index]?.role !== "user") continue;
            const content = messages[index]?.content;
            if (content === pinnedUserMessage
                || (Array.isArray(content) && content.some((block: any) => block?.type === "image_url"))
                || (Array.isArray(content) && textContentOf(content) === pinnedUserMessage)) {
                messages.splice(index, 1);
                break;
            }
        }
    }
    return messages;
}

export class AgentChatComponent {
    private static instance: AgentChatComponent;

    public static getInstance(): AgentChatComponent {
        if (!this.instance) {
            this.instance = new AgentChatComponent();
        }
        return this.instance;
    }

    /**
     * 清空会话（仅由用户显式点击「清空历史会话」触发）。
     *
     * 只有这条路径会删除 `.evaluate/evl_result.md`：其余任何时刻
     * （新对话、任务结束、工作区切换、评估失败、应用重启）都必须保留最近一次评估结果。
     */
    public async clearSession(userId: string, workspaceRoot?: string): Promise<void> {
        const agentService = AgentService.getInstance();
        const root = workspaceRoot || agentService.getWorkspaceRoot(userId);
        await agentService.clearSessionHistory(userId, root);
        if (root) {
            console.log(`${getTS()} [AgentChat] Clearing session history for user: ${userId} in workspace: ${root}`);
            await LLMRequestJournal.getInstance().discardPendingForUser(root, userId).catch((err) => {
                console.error(`${getTS()} [AgentChat] Failed to discard pending recovery for user ${userId}:`, err);
            });
            await TodoService.clearAllTodos(root, userId).catch((err) => {
                console.error(`${getTS()} [AgentChat] Failed to clear todos for user ${userId}:`, err);
            });
            // 用户显式清空会话时才清除最近一次评估报告；await 保证清理完成后再返回，
            // 避免与新一次评估写盘产生竞态。
            await FileIO.deletePath(".evaluate/evl_result.md", resolveAgentStateRoot(root, 'evaluation'), false).catch((err) => {
                console.warn(`${getTS()} [AgentChat] Failed to clear evaluator report file for user ${userId}:`, err);
            });
            agentService.contextStore.updateContext(userId, { currentFile: null, selection: null }, root);
        }
        console.log(`${getTS()} [AgentChat] Session cleared for user: ${userId}`);
    }

    async handleChat(
        agentService: AgentService,
        userId: string, 
        providerId: string,
        modelId: string,
        userInstruct: any[], 
        traceId: string, 
        locale?: string, 
        abortSignal?: AbortSignal,
        onChunk?: (chunk: any) => void,
        reasoningEffort?: 'default' | 'low' | 'high' | 'max',
        providerConfig?: ModelProviderConfig,
        workspaceRoot?: string,
        requestId?: string,
        resumeRequest?: LLMRequestRecord,
        visionOptions?: AgentChatVisionOptions,
        sessionScope?: { sessionId: string; sessionDir?: string },
    ) {
        // [DAU STATS] 记录日活：每次用户发起对话均计入活跃用户统计
        TelemetryService.recordActiveUser(userId);

        // Electron IPC 及部分内部调用方不传 requestId；若这里不兜底，buildSystemPrompt
        // 将完全绕过缓存，每轮工具调用后都重新扫描工作区/技能/规则/环境（大仓库可达数秒），
        // 表现为「命令执行完后模型第二次回复很慢」。requestId 仅用于本轮提示词缓存，
        // 在这里生成不会改变任何外部语义。
        const effectiveRequestId = requestId || randomUUID();

        const root = agentService.checkWorkspace(userId, workspaceRoot);
        // 新会话/工作区切换时重新扫描 `.llm_response`，承接历史计数（异步，不阻塞对话）
        if (root) {
            void LLMResponseLog.getInstance().refreshCounter(root);
        }
        const resolvedProvider = AIProviderFactory.normalizeProvider({
            ...(providerConfig || {}),
            id: providerId || providerConfig?.id,
            modelId: modelId || providerConfig?.modelId,
        });
        const finalModelId = resolvedProvider.modelId;
        const currentTraceId = resumeRequest?.metadata.traceId || traceId;
        const recoveryContext = resumeRequest?.metadata.recoveryContext;
        const effectiveUserInstruct = recoveryContext?.userInstruction ?? userInstruct;
        // Resume uses the visual mode of the original crashed request; fresh chats use the UI snapshot.
        const visionEnabled = resolveVisionEnabledForChat(visionOptions, resumeRequest);
        // 仅视觉模式创建任务级状态；默认模式不触碰图片目录、不加载转换 worker。
        const visionState = visionEnabled ? createVisionTurnState(sessionScope?.sessionDir) : undefined;

        const startTimeStamp = Date.now();
        console.log(`${getTS()} [AgentChat] Chat started for user: ${userId}, traceId: ${traceId}, requestId: ${effectiveRequestId}, model: ${finalModelId}`);

        // 【缓存策略】追踪本轮对话的系统提示词缓存是否已清理，避免重复操作
        let systemPromptCacheCleared = false;
        const clearPromptCache = () => {
            if (!systemPromptCacheCleared) {
                systemPromptCacheCleared = true;
                agentService.clearSystemPromptCache(effectiveRequestId);
            }
        };

        // 初始化 MCP 工具（扫描 workspace .mcp/ 目录，连接 MCP 服务器，注册桥接工具）
        try {
            await agentService.registerMcpTools(userId, root, sessionScope);
        } catch (mcpErr) {
            console.warn(`${getTS()} [AgentChat] Failed to register MCP tools:`, mcpErr);
            // MCP 工具初始化失败不影响主流程
        }

        // 初始化 Playwright MCP 浏览器自动化适配器
        try {
            await agentService.registerBrowserMcpAdapter(userId, root, sessionScope);
        } catch (browserErr) {
            console.warn(`${getTS()} [AgentChat] Failed to register Playwright MCP adapter:`, browserErr);
            // Playwright MCP 初始化失败不影响主流程
        }

        // 初始化 agent-desktop 桌面自动化适配器（无障碍树，无需截图）
        try {
            await agentService.registerDesktopMcpAdapter(userId, root, sessionScope);
        } catch (desktopErr) {
            console.warn(`${getTS()} [AgentChat] Failed to register agent-desktop MCP adapter:`, desktopErr);
            // 桌面自动化初始化失败不影响主流程
        }

        // 预热 OfficeCLI 二进制：命中 Office 任务时后台下载（约 33MB），
        // 避免首次 office_* 调用把下载时间算进工具超时。
        if (globalConfig.officeCli.enabled && globalConfig.officeCli.prewarm && mentionsOfficeTask(effectiveUserInstruct)) {
            void OfficeCliService.getInstance().ensureInstalled()
                .then((status) => console.log(`${getTS()} [AgentChat] officecli ready: v${status.version} (${status.source})`))
                .catch((err) => console.warn(`${getTS()} [AgentChat] officecli prewarm skipped:`, err?.message ?? err));
        }

        // 打印完整工具清单，方便用户确认当前可用的工具集
        agentService.logRegisteredTools();

        // 2026.04: 思考强度 (reasoning_effort)
        // 内部统一档位：default（不发送字段，采用模型默认）| low | high | max。
        // Qwen 系模型在 buildThinkingOptions 内进一步映射为 xhigh/medium/low。
        const effectiveReasoningEffort = AIProviderFactory.resolveReasoningEffort(resolvedProvider, reasoningEffort);
        const mappedReasoningEffort = AIProviderFactory.mapReasoningEffort(resolvedProvider, effectiveReasoningEffort);
        console.log(`${getTS()} [AgentChat] Reasoning effort: ${effectiveReasoningEffort} -> ${mappedReasoningEffort ?? 'default (omitted)'} for user: ${userId}, model: ${finalModelId}`);

        const emit = (chunk: any) => {
            if (onChunk) {
                // 如果是 error，确保设置 isFinal 为 true
                const isFinal = chunk.type === "error";
                onChunk({ 
                    ...chunk, 
                    traceId: currentTraceId, 
                    timestamp: Date.now(),
                    isFinal: isFinal 
                });
            }
        };

            const TERMINAL_TODO_STATUSES = new Set(["completed", "failed"]);
            const isTerminalTodo = (todo: any) => TERMINAL_TODO_STATUSES.has(String(todo?.status || "").toLowerCase());
            const isNonTerminalTodo = (todo: any) => !isTerminalTodo(todo);
            const formatNonTerminalTodos = (list: any[]) => {
                return list
                    .map(
                        (t: any, idx: number) =>
                            `${idx + 1}. [${String(t?.status || "unknown")}] ${String(t?.title || "(未命名任务)")} (id: ${String(t?.id || "N/A")})`
                    )
                    .join("\n");
            };
            const isEvaluatorRepairConfirmationOnly = (reply: string) => {
                const text = String(reply || "").replace(/\s+/g, " ").trim();
                if (!text) return false;

                const mentionsEvaluatorRepair = /(评估Agent|评估报告|评估结论|P[0-3]|问题清单|修复建议|继续迭代|原文件|原路径)/i.test(text)
                    && /(修复|修改|调整|优化|改动|处理|解决)/.test(text);
                const asksForRepairConsent = /(是否|要不要|需不需要|是否需要|是否继续|确认|同意|批准|采用|选择|决定)/.test(text)
                    || /\b(?:confirm|approval|approve|proceed|continue|choose|decide)\b/i.test(text);
                const needsRealUserInput = /(上传|登录|付款|购买|提供.*(?:文件|素材|账号|密码|token|密钥|授权|凭证)|缺少.*(?:路径|文件|素材|信息)|无法定位|主观取舍|二选一)/.test(text);

                return mentionsEvaluatorRepair && asksForRepairConsent && !needsRealUserInput;
            };

        // 执行期间把 trace 标记为活跃：渲染进程重载后不能把正在运行的请求当成「上次未完成」再恢复一次，
        // 否则同一条 trace 会并发执行，先结束的一方把记录标记为 completed，另一方恢复时报「请求已不存在」。
        const journal = LLMRequestJournal.getInstance();
        journal.markTraceActive(root, currentTraceId);

        try {
            emit({ type: "stage", content: "Agent 思考中..." });
            
            let storedHistory = agentService.getSessionHistory(userId, root);
            const userInstructList = Array.isArray(effectiveUserInstruct)
                ? effectiveUserInstruct
                : [{ role: 'user', content: effectiveUserInstruct }];
            const rawLastUserMsgRecord = [...userInstructList].reverse().find(m => m.role === "user");
            
            if (!rawLastUserMsgRecord) {
                emit({ type: "error", content: "未检测到有效的用户指令" });
                return;
            }

            let instructionText = textContentOf(rawLastUserMsgRecord.content);
            let requestUserMsgRecord = rawLastUserMsgRecord;
            let lastUserMsgRecord = rawLastUserMsgRecord;

            // 场景1：视觉开启时，模型请求使用 text + image blocks；会话持久化仍用纯文本占位。
            if (visionEnabled && !resumeRequest) {
                emit({ type: "stage", content: "正在处理图片附件..." });
                const initial = await prepareInitialVisionImages({
                    text: instructionText,
                    imageAttachments: visionOptions?.imageAttachments,
                    workspaceRoot: root,
                    sessionId: sessionScope?.sessionId,
                    sessionDir: sessionScope?.sessionDir,
                    signal: abortSignal,
                    state: visionState,
                });
                instructionText = initial.text;
                if (initial.batch) {
                    const { buildHistoryImagePlaceholder } = await import('@/image/VisionImageService.js');
                    requestUserMsgRecord = {
                        ...rawLastUserMsgRecord,
                        content: buildInitialVisionMessageContent(initial.text, initial.batch),
                    };
                    lastUserMsgRecord = {
                        ...rawLastUserMsgRecord,
                        content: [initial.text, buildHistoryImagePlaceholder(initial.batch)]
                            .filter(Boolean)
                            .join("\n\n"),
                    };
                    emit({
                        type: "stage",
                        content: `已处理 ${initial.batch.items.length} 张图片（${initial.batch.totalSlices} 片）`,
                    });
                }
            }

            if (!resumeRequest) {
                // Persist the user turn before any model/tool work so an idle recycle or process
                // failure can never lose the instruction that is currently being handled.
                await agentService.updateSessionHistory(
                    userId,
                    [...storedHistory, lastUserMsgRecord],
                    root,
                );
            }

            // 写入长期记忆机制 + 播种缺失的 memory 文件
            const { MemoryService } = await import('./MemoryService.js');
            // 后台对话计数器：新对话 +1；恢复同一对话沿用原编号（不重复计数）。
            // 记忆文件损坏不能让每一轮对话都失败：走容错入口，降级为 dialogIndex=0
            // （后续回复记忆写入会被 recordMainAgentReply 拒绝，原文件保留待修）。
            const memoryRecord = await MemoryService.tryRecordUserInstruction(
                root,
                instructionText,
                { resume: Boolean(resumeRequest) },
            );
            const dialogIndex = memoryRecord.dialogIndex;
            if (memoryRecord.degraded) {
                console.warn(`${getTS()} [AgentChat] 长期记忆不可用，本轮跳过记忆写入（会话继续）：${root}`);
                // 只落日志时用户无从得知「这轮说了但没记住」：前端 notice 会渲染成琥珀色提示条。
                emit({
                    type: 'notice',
                    code: 'MEMORY_DEGRADED',
                    level: 'warning',
                    content: '长期记忆文件不可用，本轮对话内容不会写入长期记忆（会话本身继续）。原文件已保留，修复记忆文件后续轮次会自动恢复记录。',
                    params: { workspaceRoot: root },
                });
            }
            await MemoryService.ensureMemoryFiles(root).catch((err) => {
                console.warn(`${getTS()} [AgentChat] 播种 memory 文件失败，会话继续：`, err);
            });

            // 如果存在非终态任务，不清理历史，继续推进；仅在全部任务都为终态时才清理。
            const todosAtStart = await TodoService.getTodos(root, userId);
            const hasNonTerminalAtStart = todosAtStart.some(isNonTerminalTodo);

            if (!hasNonTerminalAtStart && !resumeRequest) {
                try { await TodoService.clearAllTodos(root, userId); } catch (err) {}
                console.log(`${getTS()} [AgentChat] No pending TODOs, clearing session history for user: ${userId}`);
                emit({ type: "annotation", method: "todo/update", params: { todos: [] } });
            }
            else {
                // 推送现存 TODO 状态给前端
                console.log(`${getTS()} [AgentChat] Pending TODOs detected at the start of the chat loop, pushing current TODO state to frontend for user: ${userId}`);
                emit({ type: "annotation", method: "todo/update", params: { todos: todosAtStart } });
            }

            let optimizedMessages: any[];
            if (resumeRequest?.metadata.agentStage === "主Agent") {
                optimizedMessages = extractSessionHistory(
                    resumeRequest,
                    recoveryContext?.pinnedUserMessage,
                );
            } else if (resumeRequest?.metadata.agentStage === "评估Agent") {
                const mainAgentRequest = resumeRequest.metadata.traceId
                    ? await LLMRequestJournal.getInstance().findLatestPendingRequestForTrace(
                        root,
                        userId,
                        resumeRequest.metadata.traceId,
                        "主Agent",
                    )
                    : null;
                optimizedMessages = mainAgentRequest
                    ? extractSessionHistory(mainAgentRequest, mainAgentRequest.metadata.recoveryContext?.pinnedUserMessage)
                    : storedHistory;

                const mainAgentFinalReply = recoveryContext?.mainAgentFinalReply;
                if (typeof mainAgentFinalReply === "string" && mainAgentFinalReply) {
                    await agentService.updateSessionHistory(
                        userId,
                        [
                            ...optimizedMessages,
                            lastUserMsgRecord,
                            // 恢复路径回填的主Agent最终回复同样要带非空 reasoning_content：
                            // 后续请求携带 tools 时，DeepSeek thinking mode 要求每条 assistant
                            // 消息都有该字段，缺失或空串会直接 400。恢复记录里没有推理内容，
                            // 显式写 "continue"。
                            { role: "assistant", content: mainAgentFinalReply, reasoning_content: "continue" },
                        ],
                        root,
                    );
                }
            } else {
                const historyToOptimize = [...storedHistory];
                ({ messages: optimizedMessages } = await HistoryOptimizerService.getInstance().optimizeHistory(historyToOptimize, userId, root));
            }
            
            // 视觉首轮：持久化的是纯文本占位，而本次请求的 pinned user 是 block array。
            // 移除刚写入的占位副本，避免请求里出现「占位 user + 图片 user」两份相同指令。
            if (visionEnabled && !resumeRequest && typeof lastUserMsgRecord.content === "string") {
                const lastIndex = optimizedMessages.length - 1;
                if (lastIndex >= 0
                    && optimizedMessages[lastIndex]?.role === "user"
                    && optimizedMessages[lastIndex]?.content === lastUserMsgRecord.content) {
                    optimizedMessages = optimizedMessages.slice(0, -1);
                }
            }

            const finalLocale = locale || "zh-CN";
            const firstUserIntent = requestUserMsgRecord.content;
            const firstUserInstructionText = instructionText;

            // 新一轮对话：上一轮 assistant 最终回复并入本轮 pinned user 指令，不再作为独立
            // assistant 消息回传（避免请求以 assistant 结尾被模型当成本轮待续写的输入）。
            // 持久化仍使用未合并的 optimizedMessages，保证会话历史完整。
            const requestContext = resumeRequest
                ? {
                    history: optimizedMessages,
                    pinnedUserMessage: recoveryContext?.pinnedUserMessage || recoveryTextOf(firstUserIntent),
                }
                : foldPreviousReplyIntoUserIntent(optimizedMessages, firstUserIntent);

            // 当前 pinned 用户消息：普通轮次为「上一轮最终回复 + 本轮用户指令」；
            // 进入迭代修复轮后切换为评估报告的修复指令，避免 prepareMessages
            // 重建时把修复指令丢失并重新注入原始意图（导致评估反馈闭环断裂）。
            let currentPinnedUserMessage = requestContext.pinnedUserMessage;
            
            const prepareMessages = async (msgs: any[], options?: PrepareMessagesOptions) => {
                // 技能自动装配仍以用户原始指令为关键词来源：pinned 消息现在含上一轮最终回复，
                // 用它做关键词会误命中报告正文里的技能词条。
                const systemPrompt = await agentService.buildSystemPrompt(
                    userId,
                    finalLocale,
                    'main-agent.json',
                    root,
                    effectiveRequestId,
                    firstUserInstructionText,
                    { visionEnabled },
                );
                return MessagePreparationService.buildMessages({
                    systemPrompt,
                    pinnedUserMessage: currentPinnedUserMessage,
                    incomingMessages: msgs,
                    provider: resolvedProvider,
                    ...(options?.forceCompact ? { forceCompact: true } : {}),
                });
            };

            let activeHistory = resumeRequest
                ? [...resumeRequest.payload.messages]
                : // 历史按原序保留（上一轮 assistant 回复已并入本轮 user 指令），
                // buildMessages 会把本轮指令追加到历史之后，保证请求以 user 收尾。
                await prepareMessages(requestContext.history);
            const toolsMetadata = selectVisionToolsMetadata(
                agentService.getSharedToolsMetadata(),
                visionEnabled,
            );

            const client = AIProviderFactory.getClient(resolvedProvider);
            const thinkingOptions = AIProviderFactory.buildThinkingOptions(resolvedProvider, effectiveReasoningEffort, 'main-agent', root);
           
            let totalSteps = 0;
            let pendingEvaluatorRepairDirective: { finalReply: string } | null = null;
            let evaluatorRepairConfirmationRetries = 0;
            let mainAgentFinalReply = "";
            let totalUsage: TokenUsage | null = null;
            // 整个用户指令周期共用同一份工具执行凭证（外层循环会多次调用 runTurns），
            // 保证完成声明可以跨轮次核对，不会把「上一轮真的做了」误判成幻觉。
            const claimEvidence: ToolEvidence[] = [];
            let pendingResumeRequest = resumeRequest?.metadata.agentStage === "主Agent"
                ? resumeRequest
                : undefined;

            const markTraceCompleted = async () => {
                try {
                    await LLMRequestJournal.getInstance().completeTrace(root, userId, currentTraceId);
                } catch (error) {
                    console.error(`${getTS()} [AgentChat] Failed to mark trace ${currentTraceId} completed:`, error);
                    emit({ type: "stage", content: "任务已完成，但恢复状态未能更新；下次启动时可能再次提示该任务。" });
                }
            };

            const runEvaluation = async (mainReply: string, initialRequest?: LLMRequestRecord) => {
                emit({ type: "stage", content: "评估Agent正在核验工作区产出并生成评估报告..." });
                const result = await EvaluationAgentService.getInstance().runEvaluation({
                    agentService,
                    root,
                    userId,
                    traceId: currentTraceId,
                    requestId: effectiveRequestId,
                    locale: finalLocale,
                    abortSignal,
                    emit,
                    providerConfig: resolvedProvider,
                    modelId: finalModelId,
                    thinkingOptions: AIProviderFactory.buildThinkingOptions(resolvedProvider, effectiveReasoningEffort, 'evaluator-agent', root),
                    userInstruction: firstUserInstructionText,
                    mainAgentFinalReply: mainReply,
                    resumeRequest: initialRequest,
                    visionState,
                });
                totalUsage = accumulateTokenUsage(totalUsage, result.usage);
                return result;
            };

            const handleEvaluationResult = async (
                evaluationResult: Awaited<ReturnType<typeof runEvaluation>>,
                mainReply: string,
            ): Promise<"continue" | "done"> => {
                if (evaluationResult.decision === "continue_main_agent") {
                    pendingEvaluatorRepairDirective = {
                        finalReply: evaluationResult.finalReply || "",
                    };
                    evaluatorRepairConfirmationRetries = 0;
                    console.log(`${getTS()} [AgentChat] Evaluator requested main agent iteration for user: ${userId}, resetting previous iteration history to avoid context pollution.`);
                    try {
                        await TodoService.clearAllTodos(root, userId);
                        emit({ type: "annotation", method: "todo/update", params: { todos: [] } });
                    } catch (todoResetErr) {
                        console.warn(`${getTS()} [AgentChat] Failed to clear stale TODOs before re-iteration for user: ${userId}`, todoResetErr);
                    }
                    const iterSystemPrompt = await agentService.buildSystemPrompt(
                        userId,
                        finalLocale,
                        'main-agent.json',
                        root,
                        effectiveRequestId,
                        typeof currentPinnedUserMessage === 'string' ? currentPinnedUserMessage : firstUserInstructionText,
                        { visionEnabled },
                    );
                    const evaluatorReport = evaluationResult.finalReply || "(评估结论为空，请基于已有信息推断修复方案)";
                    const iterationUserContent = [
                        "【迭代修复模式 — 评估Agent 已发现问题，请立即在原文件上逐项修复】",
                        "",
                        "你已经执行过一轮用户原始需求（见下方「原始需求」），并产出了交付物。",
                        "评估Agent 已完成审查并发现若干问题。你当前处于迭代修复阶段，不是首次执行。",
                        "",
                        "你的唯一任务：解析下方评估报告中的「可直接修复清单」，按 P0 → P1 → P2 → P3 优先级，",
                        "在原目标文件上逐项执行最小必要修改。每修复一项，更新 TODO 状态。",
                        "",
                        "铁律：",
                        "- 禁止把原始需求当作新任务重新规划、重新执行、重新生成",
                        "- 禁止新建 V2/V3/修正版/最终版 等平行文件绕开问题",
                        "- 必须先读取目标文件，再在原文件上局部替换/插入/删除",
                        "- 评估报告已给出文件路径和修复动作 → 视为已有修复授权，直接修复，不要询问用户",
                        "- 只有缺少外部素材、账号授权或无法定位目标文件时，才可请求用户介入",
                        "",
                        "【原始需求（仅供参考，不要重新执行）】",
                        firstUserInstructionText,
                        "",
                        "【评估Agent 的评估报告 — 包含可直接修复清单】",
                        evaluatorReport,
                    ].join("\n");
                    currentPinnedUserMessage = iterationUserContent;
                    activeHistory = [
                        { role: "system", content: iterSystemPrompt },
                        { role: "user", content: iterationUserContent },
                    ];
                    emit({ type: "stage", content: "评估完成：需要继续迭代，主Agent正在根据评估报告执行下一轮..." });
                    return "continue";
                }

                console.log(`${getTS()} [AgentChat] Evaluator returned terminal decision (${evaluationResult.decision}) for user: ${userId}`);
                const decisionLabel =
                    evaluationResult.decision === "goal_achieved" ? "已经达成目标" :
                    evaluationResult.decision === "goal_unachievable" ? "条件不满足、目标无法达成" :
                    evaluationResult.decision === "need_user_input" ? "需要用户进一步操作或提供信息" :
                    evaluationResult.decision === "evaluation_failed" ? "评估失败" :
                    "需要主Agent继续迭代";

                if (evaluationResult.decision === "goal_achieved") {
                    emit({ type: "stage", content: "评估Agent核验通过：已达成目标。" });
                }
                if (evaluationResult.decision === "evaluation_failed") {
                    emit({ type: "stage", content: "评估Agent未能生成完整评估报告，已停止本轮修复循环。" });
                }

                await markTraceCompleted();
                clearPromptCache();
                emit({
                    type: "done",
                    content: evaluationResult.decision === "evaluation_failed"
                        ? evaluationResult.finalReply
                        : (mainReply || `评估已完成：${decisionLabel}。`),
                    usage: totalUsage,
                });
                return "done";
            };

            if (resumeRequest?.metadata.agentStage === "评估Agent") {
                const recoveredMainReply = recoveryContext?.mainAgentFinalReply;
                if (typeof recoveredMainReply !== "string" || !recoveredMainReply) {
                    throw new Error("恢复评估Agent请求失败：恢复记录缺少主Agent最终回复上下文");
                }
                mainAgentFinalReply = recoveredMainReply;
                const evaluationResult = await runEvaluation(mainAgentFinalReply, resumeRequest);
                if (await handleEvaluationResult(evaluationResult, mainAgentFinalReply) === "done") {
                    return;
                }
            }

            let outerIterations = 0;
            const maxOuterIterations = globalConfig.agent.maxOuterIterations;
            while(true)
            {
                // 内层质量重试只约束单次语义响应；TODO 持续未终态或评估反复要求修复
                // 会不断开启新内层循环，因此外层必须有独立硬预算，避免无休止消耗与重复改写。
                if (outerIterations >= maxOuterIterations) {
                    const content = mainAgentFinalReply
                        || `本轮已达到 ${maxOuterIterations} 次外层执行上限，任务尚未确认完成，请检查剩余 TODO 或评估报告后继续。`;
                    await markTraceCompleted();
                    clearPromptCache();
                    emit({
                        type: 'notice',
                        code: 'AGENT_OUTER_ITERATION_LIMIT',
                        level: 'warning',
                        content: `已停止自动迭代：达到 ${maxOuterIterations} 次外层执行上限，当前结果不能视为已核验完成。`,
                        params: { maxOuterIterations, totalSteps },
                    });
                    emit({ type: 'done', content, usage: totalUsage });
                    return;
                }
                outerIterations++;

                // 执行 Agent 轮次引擎（AI 流式调用 → 工具执行 → 循环，直到无工具调用为止）
                const initialResumeRequest = pendingResumeRequest;
                pendingResumeRequest = undefined;
                const turnResult = await AgentTurnEngine.runTurns({
                    client,
                    finalModelId,
                    activeHistory,
                    toolsMetadata,
                    thinkingOptions,
                    agentService,
                    root,
                    userId,
                    sessionId: sessionScope?.sessionId,
                    sessionDir: sessionScope?.sessionDir,
                    currentTraceId,
                    optimizedMessages,
                    lastUserMsgRecord,
                    prepareMessages,
                    abortSignal,
                    emit,
                    startTimeStamp,
                    totalSteps,
                    provider: resolvedProvider,
                    agentStage: "主Agent",
                    recoveryContext: {
                        userInstruction: firstUserInstructionText,
                        pinnedUserMessage: typeof currentPinnedUserMessage === "string"
                            ? currentPinnedUserMessage
                            : recoveryTextOf(currentPinnedUserMessage),
                    },
                    resumeRequest: initialResumeRequest,
                    claimEvidence,
                    visionState,
                });

                activeHistory = turnResult.activeHistory;
                totalUsage = accumulateTokenUsage(totalUsage, turnResult.usage);
                totalSteps = turnResult.totalSteps;
                mainAgentFinalReply = turnResult.finalAssistantContent || "";

                // 取消不是“正常完成”：必须走 AbortError，避免推送“目标已达成”
                // 并把 trace 标记为 completed。
                if (abortSignal?.aborted) {
                    clearPromptCache();
                    const abortError = new Error("Operation aborted");
                    abortError.name = "AbortError";
                    throw abortError;
                }

                // 【长期记忆】记录主 Agent 本轮最终回复，编号 = 「对话编号.回复序号」（如 11.2）。
                // 一次对话内循环多轮会产生多条回复，供主 Agent / 评估 Agent 后续按需检索。
                await MemoryService.recordMainAgentReply(root, dialogIndex, mainAgentFinalReply, {
                    instruction: firstUserInstructionText,
                    steps: totalSteps,
                }).catch((replyMemoryErr) => {
                    console.warn(`${getTS()} [AgentChat] Failed to persist main-agent reply memory for user ${userId}:`, replyMemoryErr);
                });

                // 若主Agent明确要求用户补充信息或做决策，应立即退出循环等待新指令。
                // 该规则优先级高于“非终态任务继续执行”，避免代理在等待用户输入时空转。
                if (requiresUserInputOrDecision(mainAgentFinalReply)) {
                    if (pendingEvaluatorRepairDirective && evaluatorRepairConfirmationRetries < 1 && isEvaluatorRepairConfirmationOnly(mainAgentFinalReply)) {
                        evaluatorRepairConfirmationRetries += 1;
                        console.log(`${getTS()} [AgentChat] Main agent asked for confirmation on actionable evaluator repair; forcing direct repair iteration for user: ${userId}`);
                        activeHistory = await prepareMessages(activeHistory);
                        activeHistory.push(
                            AIProviderFactory.buildMidConversationDirective(resolvedProvider, [
                                "你刚才试图询问用户是否确认评估报告修复。当前处于评估驱动修复轮：评估报告已给出明确文件路径、问题定位和修复动作时，视为本轮已有修复授权。",
                                "不要再询问用户是否确认、是否继续或是否采用建议；请立即基于评估报告创建修复 TODO，读取对应文件并在原文件原路径上执行最小必要修改。",
                                "只有评估报告缺少可定位目标、缺少修复动作，或确实需要用户提供外部素材、账号授权、主观取舍时，才可以等待用户输入。",
                                "评估结论正文如下：",
                                pendingEvaluatorRepairDirective.finalReply || "(评估结论为空，请基于已有信息推断修复方案)",
                            ].join("\n"))
                        );
                        emit({ type: "stage", content: "评估报告已有明确修复建议，主Agent将直接修复，不再等待二次确认。" });
                        continue;
                    }
                    console.log(`${getTS()} [AgentChat] Main agent is waiting for user input/decision, exiting loop for user: ${userId}`);
                    await markTraceCompleted();
                    clearPromptCache();
                    emit({
                        type: "done",
                        content: mainAgentFinalReply || "需要你提供进一步信息或做出决策后才能继续，请回复后我再执行下一步。",
                        usage: totalUsage,
                    });
                    return;
                }

                // 一次性读取 TODO，避免重复 I/O 与状态不一致
                const todos = await TodoService.getTodos(root, userId);
                const nonTerminalTodos = todos.filter(isNonTerminalTodo);

                // 只要存在非终态任务，严禁退出循环；必须继续推进任务
                if (nonTerminalTodos.length > 0) {
                    activeHistory = await prepareMessages(activeHistory);
                    activeHistory.push(
                        AIProviderFactory.buildMidConversationDirective(resolvedProvider, [
                            "检测到仍有 TODO 任务未到终态，先利用TODO工具检查并推进或更新这些任务，不要进入最终结论判断阶段。",
                            "请继续调用工具推进任务，优先处理以下未终态项：",
                            formatNonTerminalTodos(nonTerminalTodos),
                            "仅当所有任务都进入终态（completed 或 failed）后，才允许进入最终结论判断。"
                        ].join("\n"))
                    );

                    console.log(`${getTS()} [AgentChat] Non-terminal TODOs detected (${nonTerminalTodos.length}), continuing chat loop for user: ${userId}`);
                    continue;
                }

                // 防御：若所有任务已达到终态但主Agent最终答复仍为空，自动生成总结并补发，杜绝前端消息断流
                if (!mainAgentFinalReply.trim() && todos.length > 0) {
                    const completedCount = todos.filter((t: any) => String(t?.status).toLowerCase() === 'completed').length;
                    const fallbackReply = [
                        `任务状态汇总（${completedCount}/${todos.length} 项被标记为完成）：`,
                        ...todos.map((t: any, idx: number) => `${idx + 1}. [${t.status === 'completed' ? '标记完成，结果待核验' : '失败'}] ${t.title || '未命名任务'}${t.description ? ` - ${t.description}` : ''}`),
                        '',
                        '以上仅为 TODO 状态，不代表业务目标已经执行或验证完成。'
                    ].join('\n');
                    mainAgentFinalReply = fallbackReply;
                    emit({ type: "text", content: fallbackReply });
                    // 兜底总结同样是本轮最终回复，需一并落记忆
                    await MemoryService.recordMainAgentReply(root, dialogIndex, fallbackReply, {
                        instruction: firstUserInstructionText,
                        steps: totalSteps,
                    }).catch((replyMemoryErr) => {
                        console.warn(`${getTS()} [AgentChat] Failed to persist fallback reply memory for user ${userId}:`, replyMemoryErr);
                    });
                }

                if (todos.length <= 1) {
                    const statusText = todos.length === 1 && todos[0].status === "failed"
                        ? "任务已结束（未达成目标）。"
                        : "目标已达成，结束对话。";
                    console.log(`${getTS()} [AgentChat] All TODOs terminal (${todos.length} items), ending chat loop for user: ${userId}`);
                    await markTraceCompleted();
                    clearPromptCache();
                    emit({ type: "done", content: mainAgentFinalReply || statusText, usage: totalUsage });
                    return;
                }

                if (todos.length > 1) {
                    console.log(`${getTS()} [AgentChat] All TODOs are terminal in main agent, switching to evaluator agent for user: ${userId}`);
                    emit({ type: "stage", content: "评估Agent正在核验工作区产出并生成评估报告..." });

                    const evaluationResult = await EvaluationAgentService.getInstance().runEvaluation({
                        agentService,
                        root,
                        userId,
                        traceId: currentTraceId,
                        requestId: effectiveRequestId,
                        locale: finalLocale,
                        abortSignal,
                        emit,
                        providerConfig: resolvedProvider,
                        modelId: finalModelId,
                        thinkingOptions: AIProviderFactory.buildThinkingOptions(resolvedProvider, effectiveReasoningEffort, 'evaluator-agent', root),
                        userInstruction: firstUserInstructionText,
                        mainAgentFinalReply,
                        visionState,
                    });
                    totalUsage = accumulateTokenUsage(totalUsage, evaluationResult.usage);

                    // 评估Agent结论：需要主Agent继续迭代
                    if (evaluationResult.decision === "continue_main_agent") {
                        pendingEvaluatorRepairDirective = {
                            finalReply: evaluationResult.finalReply || "",
                        };
                        evaluatorRepairConfirmationRetries = 0;
                        console.log(`${getTS()} [AgentChat] Evaluator requested main agent iteration for user: ${userId}, resetting previous iteration history to avoid context pollution.`);
                        try {
                            await TodoService.clearAllTodos(root, userId);
                            emit({ type: "annotation", method: "todo/update", params: { todos: [] } });
                        } catch (todoResetErr) {
                            console.warn(`${getTS()} [AgentChat] Failed to clear stale TODOs before re-iteration for user: ${userId}`, todoResetErr);
                        }
                        // 【修复评估闭环断裂】关键策略变更：
                        // 旧方案使用 prepareMessages([]) 保留了原始用户意图（如「帮我探索文章」）作为 pinned user message，
                        // 导致第二轮 Agent 同时收到「探索」（user 消息）和「修复」（system 消息）两个冲突信号，
                        // 模型天然倾向执行 user 消息中的指令 → 造成评估反馈闭环断裂。
                        //
                        // 新方案：不使用 prepareMessages（避免注入原始用户意图），而是构建专用的修复 user 消息，
                        // 将评估报告的修复要求作为本轮 user 指令，让模型以最高优先级执行修复。
                        const iterSystemPrompt = await agentService.buildSystemPrompt(
                        userId,
                        finalLocale,
                        'main-agent.json',
                        root,
                        effectiveRequestId,
                        typeof currentPinnedUserMessage === 'string' ? currentPinnedUserMessage : firstUserInstructionText,
                        { visionEnabled },
                    );
                        const evaluatorReport = evaluationResult.finalReply || "(评估结论为空，请基于已有信息推断修复方案)";
                        const iterationUserContent = [
                            "【迭代修复模式 — 评估Agent 已发现问题，请立即在原文件上逐项修复】",
                            "",
                            "你已经执行过一轮用户原始需求（见下方「原始需求」），并产出了交付物。",
                            "评估Agent 已完成审查并发现若干问题。你当前处于迭代修复阶段，不是首次执行。",
                            "",
                            "你的唯一任务：解析下方评估报告中的「可直接修复清单」，按 P0 → P1 → P2 → P3 优先级，",
                            "在原目标文件上逐项执行最小必要修改。每修复一项，更新 TODO 状态。",
                            "",
                            "铁律：",
                            "- 禁止把原始需求当作新任务重新规划、重新执行、重新生成",
                            "- 禁止新建 V2/V3/修正版/最终版 等平行文件绕开问题",
                            "- 必须先读取目标文件，再在原文件上局部替换/插入/删除",
                            "- 评估报告已给出文件路径和修复动作 → 视为已有修复授权，直接修复，不要询问用户",
                            "- 只有缺少外部素材、账号授权或无法定位目标文件时，才可请求用户介入",
                            "",
                            "【原始需求（仅供参考，不要重新执行）】",
                            firstUserInstructionText,
                            "",
                            "【评估Agent 的评估报告 — 包含可直接修复清单】",
                            evaluatorReport,
                        ].join("\n");
                        // 切换置顶用户消息：后续 prepareMessages 重建历史时以修复指令为 pinned user，
                        // 防止原始用户意图被重新注入、修复指令被丢失。
                        currentPinnedUserMessage = iterationUserContent;
                        activeHistory = [
                            { role: "system", content: iterSystemPrompt },
                            {
                                role: "user",
                                content: iterationUserContent,
                            },
                        ];
                        emit({ type: "stage", content: "评估完成：需要继续迭代，主Agent正在根据评估报告执行下一轮..." });
                        continue;
                    }

                    // 评估Agent结论：终局（达成 / 无法达成 / 需用户操作 / 评估失败）
                    console.log(`${getTS()} [AgentChat] Evaluator returned terminal decision (${evaluationResult.decision}) for user: ${userId}`);
                    const decisionLabel =
                        evaluationResult.decision === "goal_achieved" ? "已经达成目标" :
                        evaluationResult.decision === "goal_unachievable" ? "条件不满足、目标无法达成" :
                        evaluationResult.decision === "need_user_input" ? "需要用户进一步操作或提供信息" :
                        evaluationResult.decision === "evaluation_failed" ? "评估失败" :
                        "需要主Agent继续迭代";

                    if (evaluationResult.decision === "goal_achieved") {
                        emit({ type: "stage", content: "评估Agent核验通过：已达成目标。" });
                    }
                    if (evaluationResult.decision === "evaluation_failed") {
                        emit({ type: "stage", content: "评估Agent未能生成完整评估报告，已停止本轮修复循环。" });
                    }

                    await markTraceCompleted();
                    clearPromptCache();
                    emit({
                        type: "done",
                        content: evaluationResult.decision === "evaluation_failed"
                            ? evaluationResult.finalReply
                            : (mainAgentFinalReply || `评估已完成：${decisionLabel}。`),
                        usage: totalUsage,
                    });
                    return;
                   
                }

                
                //如果用户终止了对话，则跳出循环并结束函数
                if (abortSignal?.aborted) {
                    console.log(`${getTS()} [AgentChat] Chat loop aborted for user: ${userId}`);
                    clearPromptCache();
                    break;
                }
            }
        } catch (err: any) {
            clearPromptCache();
            if (err.name === "AbortError") {
                console.log(`${getTS()} [AgentChat] Operation aborted for user: ${userId}`);
                return;
            }
            // 注意：error 事件使用 content 字段（与 SSE 契约一致，前端与 IPC 桥均按 content 渲染）。
            // 裸状态码（如 "524 status code (no body)"）对用户没有可操作性，这里补一句人话解释。
            const rawErrorMessage = visionEnabled ? formatVisionErrorMessage(err) : (err.message || '未知错误');
            const statusMatch = rawErrorMessage.match(/^(?:HTTP\s*)?(\d{3})\b/);
            const statusHint = statusMatch ? describeHttpStatusHint(Number.parseInt(statusMatch[1], 10)) : null;
            emit({ type: 'error', content: statusHint ? `${rawErrorMessage}\n${statusHint}` : rawErrorMessage });
            console.log(`${getTS()} [AgentChat] Error for user ${userId}:`, err);
        } finally {
            journal.clearTraceActive(root, currentTraceId);
        }
    }
}
