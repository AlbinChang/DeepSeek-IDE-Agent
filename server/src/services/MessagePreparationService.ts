import { config as globalConfig } from "@/config/index.js";
import { AIProviderFactory } from "@/services/AIProviderFactory.js";
import type { ModelProviderConfig } from "@/services/SettingsService.js";

/** 与 imageConversion 的 IMAGE_TOKEN_ESTIMATE_BYTES_PER_SLICE 保持一致；此处避免引入 sharp 依赖。 */
const IMAGE_TOKEN_ESTIMATE_BYTES_PER_SLICE = 2048;

/**
 * 消息 JSON 字节数缓存。
 * 每轮工具调用后都会重建 activeHistory，历史消息对象引用保持稳定；
 * 大仓库/长会话下重复 JSON.stringify 整段历史会占用可观的 CPU，
 * WeakMap 让同一消息只在首次计算时序列化。
 */
const messageByteLengthCache = new WeakMap<object, number>();

function isImageBlock(block: any): boolean {
    return block?.type === "image_url";
}

/**
 * 估算消息体积时，image_url 的 base64 不能按原字符串长度计入预算。
 * 按每片 2048 字节估算；其余字段仍按真实 JSON 字节计算。
 */
function getMessageJsonByteLength(message: any): number {
    if (!message || typeof message !== "object") {
        return Buffer.byteLength(JSON.stringify(message), "utf8");
    }
    const cached = messageByteLengthCache.get(message);
    if (cached !== undefined) return cached;

    let length: number;
    if (Array.isArray(message.content) && message.content.some(isImageBlock)) {
        const imageCount = message.content.filter(isImageBlock).length;
        const sanitizedContent = message.content.map((block: any) => (
            isImageBlock(block)
                ? { ...block, image_url: { ...(block.image_url || {}), url: "" } }
                : block
        ));
        length = Buffer.byteLength(
            JSON.stringify({ ...message, content: sanitizedContent }),
            "utf8",
        ) + imageCount * IMAGE_TOKEN_ESTIMATE_BYTES_PER_SLICE;
    } else {
        length = Buffer.byteLength(JSON.stringify(message), "utf8");
    }
    messageByteLengthCache.set(message, length);
    return length;
}

/**
 * 估算一段消息数组序列化为请求 JSON 后的字节数。
 * 复用按消息对象缓存的字节长度，供限流场景判断“压缩前后是否真的变小”。
 */
export function estimateMessagesJsonBytes(messages: any[]): number {
    if (!Array.isArray(messages) || messages.length === 0) return 0;
    let total = messages.length + 1; // [ ] + (n-1) 个逗号
    for (const message of messages) {
        total += getMessageJsonByteLength(message);
    }
    return total;
}

/**
 * 「上一轮对话历史回复」标注（兼容保留）。
 *
 * 现行策略是把上一轮最终回复直接并入本轮 user 消息（见 foldPreviousReplyIntoUserIntent），
 * 不再单独回传 assistant 消息。该标注仅用于剥离/兼容带旧标注的历史消息。
 */
export const PREVIOUS_ROUND_REPLY_MARKER =
    "【上一轮对话历史回复｜生成于当前用户指令之前，不是对本轮指令的回复】";

/** 历史回复是否已经带过标注（避免重复叠加）。 */
export function isPreviousRoundReplyMarked(content: unknown): boolean {
    return typeof content === "string" && content.trimStart().startsWith("【上一轮对话历史回复");
}

/**
 * 给「上一轮对话的最终回复」加上时序标注。
 *
 * 目标消息是历史中最后一条「有正文、无工具调用」的 assistant 消息（即上一轮的最终答复）。
 * 返回新的数组与新消息对象，不修改入参：调用方可能还要把原始历史持久化，标注只用于本次请求。
 */
export function markPreviousRoundReply(messages: any[]): any[] {
    if (!Array.isArray(messages) || messages.length === 0) return messages;
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message?.role !== "assistant") continue;
        if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) continue;
        const content = typeof message.content === "string" ? message.content : "";
        if (!content.trim()) continue;
        // 已经标注过（例如崩溃恢复重放的历史）→ 保持原样，不重复叠加
        if (isPreviousRoundReplyMarked(content)) return messages;
        const marked = [...messages];
        marked[index] = { ...message, content: `${PREVIOUS_ROUND_REPLY_MARKER}\n${content}` };
        return marked;
    }
    return messages;
}

/** 合并「上一轮最终回复」与「本轮用户指令」时的分段标题。 */
export const PREVIOUS_ROUND_REPLY_SECTION_HEADER = "【上一轮最终回复（仅作为上下文）】";
export const CURRENT_INSTRUCTION_SECTION_HEADER = "【最新用户指令】";

/**
 * 新一轮对话：把历史末尾的 assistant 最终回复并入本轮 pinned user 消息。
 *
 * 请求若以上一轮 assistant 最终回复结尾，模型会把它当作本轮输入继续补写
 * （assistant 前缀续写语义），最新用户指令因此被忽略。这里不再把这条 assistant
 * 消息单独回传，而是与最新用户指令合并成一条 user 消息。
 *
 * 返回新数组，不修改入参：调用方仍需用原始历史做持久化。
 */
type MessageContent = string | any[];

function blockText(content: any[]): string {
    return content
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n");
}

function foldPreviousReplyIntoBlockContent(
    userIntent: any[],
    previousReply: string,
): any[] {
    const imageBlocks = userIntent.filter((block) => !(block?.type === "text"));
    const currentText = blockText(userIntent);
    return [
        {
            type: "text",
            text: [
                PREVIOUS_ROUND_REPLY_SECTION_HEADER,
                previousReply,
                "",
                CURRENT_INSTRUCTION_SECTION_HEADER,
                currentText,
            ].join("\n"),
        },
        ...imageBlocks,
    ];
}

export function foldPreviousReplyIntoUserIntent(
    history: any[],
    userIntent: MessageContent,
): { history: any[]; pinnedUserMessage: MessageContent } {
    const remaining = Array.isArray(history) ? [...history] : [];
    let previousReply = "";

    // 正常历史只有一条末尾最终回复；异常历史连续多条时按原序拼接
    while (remaining.length > 0) {
        const last = remaining[remaining.length - 1];
        if (last?.role !== "assistant") break;
        if (Array.isArray(last.tool_calls) && last.tool_calls.length > 0) break;
        remaining.pop();
        const rawContent = typeof last.content === "string" ? last.content.trim() : "";
        if (!rawContent) continue;
        // 防御：历史可能带着旧的时序标注，合并前剥离，避免同一句话出现两份标注
        const content = isPreviousRoundReplyMarked(rawContent)
            ? rawContent.replace(/^【上一轮对话历史回复[^\n]*】\s*/, "").trim()
            : rawContent;
        if (!content) continue;
        previousReply = previousReply ? `${content}\n\n${previousReply}` : content;
    }

    if (!previousReply) {
        return { history: remaining, pinnedUserMessage: userIntent };
    }

    if (Array.isArray(userIntent)) {
        return {
            history: remaining,
            pinnedUserMessage: foldPreviousReplyIntoBlockContent(userIntent, previousReply),
        };
    }

    return {
        history: remaining,
        pinnedUserMessage: [
            PREVIOUS_ROUND_REPLY_SECTION_HEADER,
            previousReply,
            "",
            CURRENT_INSTRUCTION_SECTION_HEADER,
            userIntent,
        ].join("\n"),
    };
}

function contentComparable(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        // 比较 pinned user 时不能对整段 base64 做 JSON.stringify：
        // 图片块用长度+尾部指纹即可区分，避免每轮重建上下文都复制几十 MB 字符串。
        return JSON.stringify(content.map((block: any) => {
            if (block?.type === "image_url") {
                const url = String(block?.image_url?.url || "");
                return { type: "image_url", bytes: url.length, tail: url.slice(-24) };
            }
            return block;
        }));
    }
    try {
        return JSON.stringify(content);
    } catch {
        return String(content);
    }
}

function isVisionToolUserMessage(message: any): boolean {
    if (message?.role !== "user" || !Array.isArray(message.content)) return false;
    if (!message.content.some(isImageBlock)) return false;
    return message.content.some((block: any) => (
        block?.type === "text"
        && typeof block.text === "string"
        && block.text.includes("view_image")
    ));
}

/**
 * 兼容旧版已落盘的视觉工具历史：同一条 assistant 声明多个工具时，图片 user 消息不能
 * 插在该组 tool 结果之间。只移动 view_image 生成的图片消息，不改变普通用户消息的时序。
 * 没有需要修复的顺序时返回原数组，保证正常恢复请求仍然“原样重放”。
 */
export function repairVisionToolMessageSequence(messages: any[]): any[] {
    if (!Array.isArray(messages) || messages.length === 0) return messages;
    let changed = false;
    const normalized: any[] = [];
    for (let index = 0; index < messages.length; index++) {
        const current = messages[index];
        normalized.push(current);
        if (current?.role !== "assistant" || !Array.isArray(current.tool_calls) || current.tool_calls.length === 0) {
            continue;
        }

        const remainingToolIds = new Set<string>(
            current.tool_calls
                .map((call: any) => call?.id)
                .filter((id: unknown): id is string => typeof id === "string" && id.length > 0),
        );
        const segment: any[] = [];
        const toolResults: any[] = [];
        const deferredVisionUsers: any[] = [];
        let cursor = index + 1;
        while (cursor < messages.length) {
            const next = messages[cursor];
            if (next?.role === "tool" && remainingToolIds.has(next.tool_call_id)) {
                segment.push(next);
                toolResults.push(next);
                remainingToolIds.delete(next.tool_call_id);
                cursor++;
                continue;
            }
            if (remainingToolIds.size > 0 && isVisionToolUserMessage(next)) {
                segment.push(next);
                deferredVisionUsers.push(next);
                cursor++;
                continue;
            }
            break;
        }
        if (segment.length > 0) {
            // Only reorder when every tool call has a matching result. If a crash left an
            // incomplete chain, preserve the segment for normalizeReplayToolChains() to repair.
            if (remainingToolIds.size === 0 && deferredVisionUsers.length > 0) {
                normalized.push(...toolResults, ...deferredVisionUsers);
                changed = true;
            } else {
                normalized.push(...segment);
            }
        }
        index = cursor - 1;
    }
    return changed ? normalized : messages;
}

/**
 * Recovery replay is different from normal message rebuilding: it preserves unrelated payload
 * fields verbatim, but must never send an assistant tool_calls chain with a missing result.
 * Incomplete chains are collapsed to any textual assistant content; their orphan tool results
 * are dropped. Valid payloads keep their original array reference and incur no extra copies.
 */
export function normalizeReplayToolChains(messages: any[]): any[] {
    if (!Array.isArray(messages) || messages.length === 0) return messages;
    const respondedCallIds = new Set<string>(
        messages
            .filter((message) => message?.role === "tool" && typeof message.tool_call_id === "string")
            .map((message) => message.tool_call_id),
    );
    const survivingCallIds = new Set<string>();
    let changed = false;
    const normalized: any[] = [];

    for (const message of messages) {
        if (message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            const complete = message.tool_calls.every((call: any) => (
                typeof call?.id === "string" && call.id.length > 0 && respondedCallIds.has(call.id)
            ));
            if (!complete) {
                changed = true;
                const { tool_calls: _incomplete, ...assistant } = message;
                const hasContent = typeof assistant.content === "string"
                    ? assistant.content.length > 0
                    : Boolean(assistant.content);
                if (hasContent || assistant.reasoning_content) normalized.push(assistant);
                continue;
            }
            for (const call of message.tool_calls) survivingCallIds.add(call.id);
        }
        normalized.push(message);
    }

    const result = normalized.filter((message) => {
        if (message?.role !== "tool") return true;
        if (survivingCallIds.has(message.tool_call_id)) return true;
        changed = true;
        return false;
    });
    return changed ? result : messages;
}

export interface MessagePreparationOptions {
    systemPrompt: string;
    pinnedUserMessage: MessageContent;
    incomingMessages: any[];
    pinnedUserPrefix?: string;
    minMessagesBeforeTrim?: number;
    maxBytes?: number;
    lowWatermarkBytes?: number;
    /**
     * 强制压缩：忽略 maxBytes 上限，直接把历史裁剪到 lowWatermarkBytes。
     * 用于累计限流（HTTP 429）后的提前压缩，降低请求体积以避免上下文过长导致的持续限流。
     */
    forceCompact?: boolean;
    /**
     * 当前使用的模型供应商配置。
     * Qwen 系模型不允许中途插入 system 消息，历史中的中途 system 指令会降级为
     * user 消息（加前缀），非 Qwen 模型保持 system 原样。
     */
    provider?: Partial<ModelProviderConfig>;
}

/**
 * 统一的消息预处理器：
 * - 历史按原序保留；历史中没有本轮指令时，把它追加到末尾作为请求收尾
 * - 按字节阈值裁剪历史，避免上下文无限膨胀
 * - 支持 forceCompact：连续限流时忽略常规上限，直接裁剪到低水位
 * - 校验工具调用链完整性，防止 API 400
 */
export class MessagePreparationService {
    public static buildMessages(options: MessagePreparationOptions): any[] {
        const {
            systemPrompt,
            pinnedUserMessage,
            incomingMessages,
            pinnedUserPrefix = "",
            minMessagesBeforeTrim = 10,
            maxBytes = globalConfig.agent.maxHistoryBytes,
            lowWatermarkBytes = globalConfig.agent.lowWatermarkBytes,
            forceCompact = false,
        } = options;

        const result: any[] = [{ role: "system", content: systemPrompt }];
        const pinnedContent: MessageContent = Array.isArray(pinnedUserMessage)
            ? (pinnedUserPrefix
                ? [{ type: "text", text: pinnedUserPrefix }, ...pinnedUserMessage]
                : pinnedUserMessage)
            : `${pinnedUserPrefix}${pinnedUserMessage}`;
        const pinnedUserMsg = { role: "user", content: pinnedContent };
        const pinnedComparable = contentComparable(pinnedContent);

        let msgsToProcess = [...incomingMessages];

        // 找到 pinnedUserMsg 在 incomingMessages 中的索引。
        // 必须取「最后一次」出现：用户可能重复发送同一句指令（如「继续」「重试」），
        // 若命中较早的旧副本，循环内的同文去重会把真正的本轮指令删掉，请求遂丢失当前意图。
        let pinnedUserIndex = -1;
        for (let index = msgsToProcess.length - 1; index >= 0; index -= 1) {
            const candidate = msgsToProcess[index];
            if (candidate?.role === "user" && contentComparable(candidate.content) === pinnedComparable) {
                pinnedUserIndex = index;
                break;
            }
        }

        // 历史中没有本轮指令（用户刚开始新一轮对话）：先按原序处理历史，
        // 最后再把本轮指令追加到末尾，保证请求以 user 消息收尾；
        // 否则最后一条 assistant 会被模型当成本轮待续写的输入。
        const appendPinnedUserAtEnd = pinnedUserIndex < 0;

        // pinnedUserIndex之前的消息不做裁剪，直接加入结果
        if (pinnedUserIndex > 0) {
            // Qwen 兼容：该区间内若存在中途 system 指令（非首条系统提示词），
            // 降级为 user 消息并加前缀，避免 Qwen 网关拒绝中途 system。
            const sliceStart = msgsToProcess[0]?.role === "system" ? 1 : 0;
            result.push(
                ...msgsToProcess.slice(sliceStart, pinnedUserIndex + 1).map((m: any) =>
                    m.role === "system" && m.content !== systemPrompt
                        ? AIProviderFactory.buildMidConversationDirective(options.provider, m.content)
                        : m
                )
            ); // 若第0条是system消息则跳过（已加入result），否则保留首条历史消息
            msgsToProcess = msgsToProcess.slice(pinnedUserIndex+1);
        }
        else if (pinnedUserIndex === 0)
        {
            // 历史本身以本轮指令开头（没有 system 头）：先加入，循环内按内容去重
            result.push(pinnedUserMsg);
        }

        // 预计算每条消息的 JSON 字节数（只序列化一次每条消息），用于 O(n) 增量裁剪
        const msgJsonByteLens = msgsToProcess.map(getMessageJsonByteLength);
        // JSON 数组序列化的开销：首尾 [ ] = 2 字节，每两个元素间一个逗号 = (n-1) 字节
        const arrayOverhead = (n: number) => (n > 0 ? n + 1 : 0); // 2 + (n-1) = n+1

        // 后缀和：suffixSum[i] = 从 i 到末尾的所有消息 JSON 字节数之和
        const n = msgsToProcess.length;
        const suffixSum = new Array(n + 1).fill(0);
        for (let i = n - 1; i >= 0; i--) {
            suffixSum[i] = suffixSum[i + 1] + msgJsonByteLens[i];
        }
        const calcTotalBytes = (startIdx: number) =>
            suffixSum[startIdx] + arrayOverhead(n - startIdx);

        let startIdx = 0;
        // 强制压缩用于限流自救：只要超过低水位就裁剪，并且允许比常规路径保留更少的历史消息，
        // 否则“最近 10 条巨大的工具结果”仍然会超过低水位，压缩不生效。
        const trimFloor = forceCompact ? Math.min(minMessagesBeforeTrim, 2) : minMessagesBeforeTrim;
        const shouldTrim = n > trimFloor && (forceCompact
            ? calcTotalBytes(0) > lowWatermarkBytes
            : calcTotalBytes(0) > maxBytes);
        if (shouldTrim) {
            while (n - startIdx > trimFloor && calcTotalBytes(startIdx) > lowWatermarkBytes) {
                // 移除队首 2 条消息：减去它们的 JSON 字节数 + 2（逗号开销）
                startIdx += 2;
            }
        }
        if (startIdx > 0) {
            msgsToProcess = msgsToProcess.slice(startIdx);
        }

        // 修复旧版视觉工具历史：assistant(tool_calls) → tool → user(image) → tool
        // 必须整理为 assistant(tool_calls) → tool → tool → user(image)。
        msgsToProcess = repairVisionToolMessageSequence(msgsToProcess);

        // 单次反向扫描构建 tool_call 响应状态表：tool_call_id → 是否存在后续 tool 消息回复
        const toolCallHasResponse = new Map<string, boolean>();
        for (let i = msgsToProcess.length - 1; i >= 0; i--) {
            const m = msgsToProcess[i];
            if (m.role === "tool" && m.tool_call_id) {
                toolCallHasResponse.set(m.tool_call_id, true);
            }
        }

        // 【修复 400 工具链断裂】幸存 tool_call_id 集合：仅登记「tool_calls 未被删除」的 assistant 消息。
        // tool 消息只允许引用幸存集合中的 id，从根上保证输出序列合法：
        //   - assistant(tool_calls) 之后必有对应 tool 消息（API 400 防御）
        //   - 不残留孤儿 tool 消息（其 assistant 被裁剪或 tool_calls 被删除时一并丢弃）
        // 旧的 preRole 检查会在「system 指令插入工具结果之间」时误删后续 tool 消息，
        // 而 assistant 的 tool_calls 因响应表仍视为齐全而被保留 → 触发 DeepSeek 400。
        const survivingCallIds = new Set<string>();

        for (let i = 0; i < msgsToProcess.length; i++) {
            const m = msgsToProcess[i];
            if (m.role === "system") {
                if (m.content !== systemPrompt) {
                    // Qwen 兼容：中途 system 指令降级为 user 消息（加前缀），
                    // 其他模型保持 system 原样（buildMidConversationDirective 内部判定）。
                    result.push(AIProviderFactory.buildMidConversationDirective(options.provider, m.content));
                }
                continue;
            }

            if (m.role === "user") {
                // 去重：与已加入的 pinned user 完全相同的消息跳过（pinnedUserIndex === 0 的场景）；
                // 其余 user 消息（如 Qwen 模式下降级而来的中途指令、迭代修复指令）必须保留，
                // 否则 Qwen 的中途系统提示语义会在 prepareMessages 重建后被丢弃。
                if (contentComparable(m.content) === pinnedComparable) {
                    continue;
                }
                // user 消息支持 OpenAI block array：必须原样透传，禁止 String() 或模板字符串化。
                result.push({ role: "user", content: m.content ?? "" });
                continue;
            }

            // 携带 tools 的请求要求所有 assistant 轮次完整回传 reasoning_content（DeepSeek 官方口径），
            // 纯推理轮（content 为空、仅含 reasoning_content）也必须保留，保证「原封不动」。
            if (!m.role || (!m.content && !m.tool_calls && !m.tool_call_id && !m.reasoning_content)) continue;

            const clean: any = { role: m.role, content: m.content || "" };
            if (m.tool_calls) clean.tool_calls = m.tool_calls;
            if (m.tool_call_id) clean.tool_call_id = m.tool_call_id;

            // 【原封不动】DeepSeek thinking mode 协议（2026-09-10 口径）：本项目所有请求都携带 tools
            // 参数，因此历史中每一轮 assistant 消息的 reasoning_content 都必须逐字透传，
            // 缺失会触发 API 400（判定依据是「是否携带 tools」，而非「该轮是否实际工具调用」）。
            // 源消息有该字段就原样复制（含空字符串），没有就不新增 —— 不增、不删、不改。
            if (m.role === "assistant" && Object.prototype.hasOwnProperty.call(m, "reasoning_content")) {
                clean.reasoning_content = m.reasoning_content;
            }

            if (m.role === "tool") {
                // 孤儿 tool 消息（对应 assistant 被裁剪，或 assistant 的 tool_calls 已被删除）→ 丢弃
                if (!survivingCallIds.has(m.tool_call_id)) {
                    continue;
                }
            }

            if (m.role === "assistant" && Array.isArray(clean.tool_calls) && clean.tool_calls.length > 0) {
                // O(1) 检查每个 tool_call 是否有响应（替代原 O(N) 向前扫描）
                const allResponded = clean.tool_calls.every(
                    (tc: any) => toolCallHasResponse.has(tc.id)
                );
                if (!allResponded) {
                    // 响应不完整：删除 tool_calls 避免 API 400，且不登记幸存集合
                    // （其后残余的 tool 消息将因不在幸存集合中而被丢弃）
                    delete clean.tool_calls;
                    if (!clean.content) {
                        continue;
                    }
                } else {
                    for (const tc of clean.tool_calls) {
                        if (tc.id) survivingCallIds.add(tc.id);
                    }
                }
            }

            result.push(clean);
        }

        // 历史中没有本轮指令时，在历史之后追加，确保请求以 user 消息收尾
        if (appendPinnedUserAtEnd) {
            result.push(pinnedUserMsg);
        }

        return result;
    }
}
