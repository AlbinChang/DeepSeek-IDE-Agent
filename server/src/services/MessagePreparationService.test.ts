import { describe, expect, it, vi } from "vitest";

import {
    MessagePreparationService,
    estimateMessagesJsonBytes,
    normalizeReplayToolChains,
    markPreviousRoundReply,
    foldPreviousReplyIntoUserIntent,
    PREVIOUS_ROUND_REPLY_MARKER,
    PREVIOUS_ROUND_REPLY_SECTION_HEADER,
    CURRENT_INSTRUCTION_SECTION_HEADER,
} from "./MessagePreparationService.js";

const SYSTEM_PROMPT = "MAIN_SYSTEM_PROMPT";
const PINNED_USER = "本轮用户原始指令";

function build(
    messages: any[],
    opts: {
        maxBytes?: number;
        lowWatermarkBytes?: number;
        minMessagesBeforeTrim?: number;
        pinnedUserMessage?: string;
        provider?: any;
        forceCompact?: boolean;
    } = {}
) {
    return MessagePreparationService.buildMessages({
        systemPrompt: SYSTEM_PROMPT,
        pinnedUserMessage: opts.pinnedUserMessage ?? PINNED_USER,
        incomingMessages: messages,
        provider: opts.provider,
        ...opts,
    });
}

const QWEN_PROVIDER = { id: "qwen", name: "Qwen", modelId: "qwen38" };

const assistantToolCall = (toolCalls: any[], content = "") => ({
    role: "assistant",
    content,
    tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: "{}" },
    })),
    reasoning_content: "",
});

const toolResult = (id: string) => ({ role: "tool", tool_call_id: id, content: `result-of-${id}` });

describe("MessagePreparationService.buildMessages — 大历史性能", () => {
    it("重复重建同一批消息对象时复用字节长度缓存，不再次 JSON.stringify", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "完成", reasoning_content: "推理" },
        ];

        const stringify = vi.spyOn(JSON, "stringify");
        try {
            build(messages);
            const firstPassCalls = stringify.mock.calls.length;
            expect(firstPassCalls).toBeGreaterThan(0);

            build(messages);
            // 第二轮命中 WeakMap，不应再序列化任何消息
            expect(stringify.mock.calls.length).toBe(firstPassCalls);
        } finally {
            stringify.mockRestore();
        }
    });
});

describe("MessagePreparationService.buildMessages — 工具调用链完整性", () => {
    it("system 消息插入工具结果之间时，不割裂 tool_calls 与 tool 消息（修复 DeepSeek 400）", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            assistantToolCall([
                { id: "call-1", name: "update_todo" },
                { id: "call-2", name: "append_never_mistake_rule" },
            ]),
            toolResult("call-1"),
            { role: "system", content: "【系统注入指令】示例：工具结果之间的 system 消息。" },
            toolResult("call-2"),
        ];

        const result = build(messages);

        const assistant = result.find((m) => m.role === "assistant");
        expect(assistant?.tool_calls).toHaveLength(2);
        const toolMsgs = result.filter((m) => m.role === "tool");
        expect(toolMsgs.map((t) => t.tool_call_id)).toEqual(["call-1", "call-2"]);
        // 中间插入的 system 消息必须保留（语义不可丢）
        expect(result.some((m) => m.role === "system" && String(m.content).includes("系统注入指令"))).toBe(true);
    });

    it("view_image 图片消息夹在多个工具结果之间时，移到整组 tool 结果之后", () => {
        const imageUser = {
            role: "user",
            content: [
                { type: "text", text: "图片批次 batch-legacy 来自工具调用 call-view（view_image）。" },
                { type: "image_url", image_url: { url: "data:image/webp;base64,AAAABBBB" } },
            ],
        };
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            assistantToolCall([
                { id: "call-view", name: "view_image" },
                { id: "call-read", name: "read_file" },
            ]),
            toolResult("call-view"),
            imageUser,
            toolResult("call-read"),
        ];

        const result = build(messages);

        expect(result.map((message) => message.role)).toEqual([
            "system", "user", "assistant", "tool", "tool", "user",
        ]);
        expect(result[3].tool_call_id).toBe("call-view");
        expect(result[4].tool_call_id).toBe("call-read");
        expect(result[5]).toEqual(imageUser);
        expect(result.find((message) => message.role === "assistant")?.tool_calls).toHaveLength(2);
    });

    it("崩溃残留的不完整工具链在重放前被清理，不留下悬空 tool_calls", () => {
        const imageUser = {
            role: "user",
            content: [
                { type: "text", text: "图片批次 batch-legacy 来自工具调用 call-view（view_image）。" },
                { type: "image_url", image_url: { url: "data:image/webp;base64,AAAABBBB" } },
            ],
        };
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            assistantToolCall([
                { id: "call-view", name: "view_image" },
                { id: "call-read", name: "read_file" },
            ], "先尝试读取"),
            toolResult("call-view"),
            imageUser,
        ];

        const result = normalizeReplayToolChains(messages);

        expect(result).not.toBe(messages);
        expect(result.filter(message => message.role === "tool")).toEqual([]);
        expect(result.some(message => Array.isArray(message.tool_calls))).toBe(false);
        expect(result.find(message => message.role === "assistant")?.content).toBe("先尝试读取");
        expect(result.at(-1)).toEqual(imageUser);
    });

    it("完整工具链保持原引用，重放不做额外归一化", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            assistantToolCall([{ id: "call-a", name: "read_file" }]),
            toolResult("call-a"),
        ];
        expect(normalizeReplayToolChains(messages)).toBe(messages);
    });

    it("孤儿 tool 消息（assistant 被裁剪）被丢弃，不产生悬空引用", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            // assistant(call-9) 连同第一条工具结果被裁掉，留下孤儿 tool 消息
            assistantToolCall([{ id: "call-9", name: "list_files" }]),
            toolResult("call-9"),
            toolResult("call-9-orphan"),
        ];

        // 强制触发裁剪：极小低水位 + 裁剪从队首按 2 条移除。
        // 裁剪后 msgsToProcess 只保留孤儿 tool 消息（其 assistant 已被移除）→ 必须被丢弃
        const result = build(messages, { maxBytes: 1, lowWatermarkBytes: 1, minMessagesBeforeTrim: 1 });

        expect(result.filter((m) => m.role === "tool")).toHaveLength(0);
        expect(result.filter((m) => m.role === "assistant")).toHaveLength(0);
    });

    it("assistant 的 tool_calls 缺少响应时整体删除，且不残留孤儿 tool 消息", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            // call-a 有响应，call-b 无响应 → 整体删除 tool_calls，残余 tool 消息一并丢弃
            assistantToolCall([
                { id: "call-a", name: "read_file" },
                { id: "call-b", name: "write_file" },
            ]),
            toolResult("call-a"),
        ];

        const result = build(messages);

        const assistant = result.find((m) => m.role === "assistant");
        expect(assistant?.tool_calls).toBeUndefined();
        expect(result.filter((m) => m.role === "tool")).toHaveLength(0);
    });

    it("assistant 的 tool_calls 全部有响应时完整保留", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            assistantToolCall([
                { id: "call-x", name: "update_todo" },
                { id: "call-y", name: "list_todos" },
            ]),
            toolResult("call-x"),
            toolResult("call-y"),
        ];

        const result = build(messages);

        const assistant = result.find((m) => m.role === "assistant");
        expect(assistant?.tool_calls).toHaveLength(2);
        expect(result.filter((m) => m.role === "tool")).toHaveLength(2);
    });

    it("工具轮的 reasoning_content 原封不动透传（不增、不删、不改）", () => {
        const exactReasoning = "第一轮推理内容\n包含换行与 `反引号` ★ 原始字符";
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { ...assistantToolCall([{ id: "call-r1", name: "list_files" }]), reasoning_content: exactReasoning },
            toolResult("call-r1"),
        ];

        const result = build(messages);

        const assistant = result.find((m) => m.role === "assistant");
        // 逐字一致，不允许任何加工
        expect(assistant?.reasoning_content).toBe(exactReasoning);
        expect(assistant?.tool_calls).toHaveLength(1);
    });

    it("工具轮 reasoning_content 为空字符串时保持空字符串（不伪造、不兜底）", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            assistantToolCall([{ id: "call-r1", name: "list_files" }]), // 源消息 reasoning_content 为 ""
            toolResult("call-r1"),
        ];

        const result = build(messages);

        const assistant = result.find((m) => m.role === "assistant");
        expect(assistant?.reasoning_content).toBe("");
        expect(assistant?.tool_calls).toHaveLength(1);
    });

    it("源消息没有 reasoning_content 字段时不新增该字段（原样透传）", () => {
        const noReasoningToolCall = {
            role: "assistant",
            content: "",
            tool_calls: [{ id: "call-solo", type: "function", function: { name: "list_files", arguments: "{}" } }],
        };
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            noReasoningToolCall,
            toolResult("call-solo"),
        ];

        const result = build(messages);

        const assistant = result.find((m) => m.role === "assistant");
        expect(Object.prototype.hasOwnProperty.call(assistant, "reasoning_content")).toBe(false);
        expect(assistant?.tool_calls).toHaveLength(1);
    });

    it("无工具调用的 assistant 消息同样原样透传 reasoning_content", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "最终回答", reasoning_content: "最终回答前的推理" },
        ];

        const result = build(messages);

        const assistant = result.find((m) => m.role === "assistant");
        expect(assistant?.reasoning_content).toBe("最终回答前的推理");
    });

    it("仅含 reasoning_content 的 assistant 轮次不被丢弃（携带 tools 请求须回传）", () => {
        // DeepSeek thinking mode（2026-09-10 口径）：携带 tools 的请求要求所有轮次回传
        // reasoning_content；中间轮可能 content 为空、只输出思维链，必须原封保留。
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "", reasoning_content: "中间轮只输出思维链" },
        ];

        const result = build(messages);

        const assistants = result.filter((m) => m.role === "assistant");
        expect(assistants).toHaveLength(1);
        expect(assistants[0].reasoning_content).toBe("中间轮只输出思维链");
        expect(assistants[0].content).toBe("");
    });

    it("content 与 reasoning_content 均为空的 assistant 空轮仍被丢弃", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "" },
        ];

        const result = build(messages);

        expect(result.filter((m) => m.role === "assistant")).toHaveLength(0);
    });
});

describe("MessagePreparationService — 上一轮回复的历史标注", () => {
    it("给历史中最后一条最终回复加标注，且不修改原始历史对象", () => {
        const previousReply = { role: "assistant", content: "上一轮已完成交付" };
        const history = [
            { role: "user", content: "上一轮指令" },
            previousReply,
        ];

        const marked = markPreviousRoundReply(history);

        expect(marked[1].content).toBe(`${PREVIOUS_ROUND_REPLY_MARKER}\n上一轮已完成交付`);
        // 原始对象（会被持久化）不能被污染
        expect(previousReply.content).toBe("上一轮已完成交付");
        expect(history[1]).toBe(previousReply);
        // 其余消息按引用复用，避免无谓拷贝
        expect(marked[0]).toBe(history[0]);
    });

    it("跳过工具调用轮，只标注最终回复", () => {
        const history = [
            { role: "user", content: "上一轮指令" },
            assistantToolCall([{ id: "call-1", name: "read_file" }], "先读文件"),
            toolResult("call-1"),
            { role: "assistant", content: "上一轮最终回复" },
        ];

        const marked = markPreviousRoundReply(history);

        expect(marked[1]).toBe(history[1]);
        expect(marked[1].content).toBe("先读文件");
        expect(marked[3].content).toBe(`${PREVIOUS_ROUND_REPLY_MARKER}\n上一轮最终回复`);
    });

    it("已标注的历史回复不重复叠加", () => {
        const alreadyMarked = `${PREVIOUS_ROUND_REPLY_MARKER}\n已有标注的最终回复`;
        const history = [
            { role: "user", content: "上一轮指令" },
            { role: "assistant", content: alreadyMarked },
        ];

        const marked = markPreviousRoundReply(history);

        expect(marked[1]).toBe(history[1]);
        expect(marked[1].content).toBe(alreadyMarked);
    });

    it("没有可标注的最终回复时原样返回", () => {
        const history = [
            { role: "user", content: "上一轮指令" },
            assistantToolCall([{ id: "call-1", name: "read_file" }]),
        ];

        expect(markPreviousRoundReply(history)).toBe(history);
        expect(markPreviousRoundReply([])).toEqual([]);
    });

    it("历史中没有本轮指令时追加到请求末尾，请求不以 assistant 结尾", () => {
        const result = build(
            markPreviousRoundReply([
                { role: "user", content: "上一轮指令" },
                { role: "assistant", content: "上一轮最终回复" },
            ])
        );

        expect(result.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
        expect(result[0]).toEqual({ role: "system", content: SYSTEM_PROMPT });
        expect(result[1]).toEqual({ role: "user", content: "上一轮指令" });
        expect(result[2].content).toBe(`${PREVIOUS_ROUND_REPLY_MARKER}\n上一轮最终回复`);
        expect(result[3]).toEqual({ role: "user", content: PINNED_USER });
    });
});

describe("MessagePreparationService — 上一轮回复并入本轮用户指令", () => {
    it("把历史末尾的 assistant 最终回复并入 pinned user 消息，且不修改入参", () => {
        const history = [
            { role: "user", content: "上一轮指令" },
            { role: "assistant", content: "上一轮最终回复" },
        ];

        const folded = foldPreviousReplyIntoUserIntent(history, "本轮新指令");

        expect(folded.history).toEqual([{ role: "user", content: "上一轮指令" }]);
        expect(folded.pinnedUserMessage).toBe([
            PREVIOUS_ROUND_REPLY_SECTION_HEADER,
            "上一轮最终回复",
            "",
            CURRENT_INSTRUCTION_SECTION_HEADER,
            "本轮新指令",
        ].join("\n"));
        // 持久化用的原始历史不能被修改
        expect(history).toHaveLength(2);
        expect(history[1].content).toBe("上一轮最终回复");
    });

    it("历史末尾没有 assistant 最终回复时历史保持不变，指令原样返回", () => {
        const history = [
            { role: "user", content: "上一轮指令" },
            assistantToolCall([{ id: "call-1", name: "read_file" }]),
            toolResult("call-1"),
        ];

        const folded = foldPreviousReplyIntoUserIntent(history, "本轮新指令");

        expect(folded.history).toEqual(history);
        expect(folded.pinnedUserMessage).toBe("本轮新指令");
    });

    it("剥离历史回复上的旧时序标注，避免合并后重复", () => {
        const history = [
            { role: "user", content: "上一轮指令" },
            { role: "assistant", content: `${PREVIOUS_ROUND_REPLY_MARKER}\n上一轮最终回复` },
        ];

        const folded = foldPreviousReplyIntoUserIntent(history, "本轮新指令");

        expect(folded.pinnedUserMessage).not.toContain(PREVIOUS_ROUND_REPLY_MARKER);
        expect(folded.pinnedUserMessage).toContain("上一轮最终回复");
    });

    it("合并后的请求以本轮用户指令收尾，且不再单独包含上一轮 assistant 消息", () => {
        const folded = foldPreviousReplyIntoUserIntent([
            { role: "user", content: "上一轮指令" },
            { role: "assistant", content: "上一轮最终回复" },
        ], "本轮新指令");

        const result = build(folded.history, { pinnedUserMessage: folded.pinnedUserMessage });

        expect(result.map((m) => m.role)).toEqual(["system", "user", "user"]);
        expect(result.some((m) => m.role === "assistant")).toBe(false);
        expect(result[result.length - 1].content).toBe(folded.pinnedUserMessage);
        expect(String(result[result.length - 1].content)).toContain("本轮新指令");
    });
});

describe("MessagePreparationService.buildMessages — 限流自救的强制压缩", () => {
    it("forceCompact 在未超过 maxBytes 时也裁剪到低水位，并允许保留少于 10 条消息", () => {
        const huge = "x".repeat(20_000);
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            ...Array.from({ length: 12 }, (_, index) => ({
                role: index % 2 === 0 ? "assistant" : "user",
                // 每 6 条插入一个新对象，避免引用被复用
                content: `${huge}-${index}`,
            })),
        ];
        const maxBytes = 10 * 1024 * 1024;
        const lowWatermarkBytes = 100_000;

        // 常规路径：未超过 maxBytes，不裁剪
        const normal = build(messages, { maxBytes, lowWatermarkBytes, minMessagesBeforeTrim: 10 });
        expect(normal).toHaveLength(messages.length);

        // 限流自救：即使远低于 maxBytes，也要压缩到低水位（可低于常规最小保留条数）
        const compacted = build(messages, {
            maxBytes,
            lowWatermarkBytes,
            minMessagesBeforeTrim: 10,
            forceCompact: true,
        });

        expect(compacted.length).toBeLessThan(messages.length);
        expect(compacted.length).toBeLessThan(10);
        expect(estimateMessagesJsonBytes(compacted)).toBeLessThanOrEqual(lowWatermarkBytes);
    });

    it("forceCompact 对已经处于低水位内的历史不产生额外裁剪", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "短回复" },
        ];

        const compacted = build(messages, { lowWatermarkBytes: 100_000, forceCompact: true });
        expect(compacted).toHaveLength(messages.length);
    });
});

describe("MessagePreparationService.buildMessages — Qwen 中途 system 兼容", () => {
    it("Qwen 模型：中途 system 指令降级为 user 消息并加前缀，首条 system 保持 system", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "先调用工具" },
            { role: "system", content: "【系统注入指令】中途继续推进任务。" },
        ];

        const result = build(messages, { provider: QWEN_PROVIDER });

        // 首条 system 保持不变
        expect(result[0]).toEqual({ role: "system", content: SYSTEM_PROMPT });
        // 中途 system → user + 前缀
        const converted = result.find((m) => String(m.content).includes("系统注入指令"));
        expect(converted?.role).toBe("user");
        expect(String(converted?.content)).toBe(`系统提示(非用户指令): 【系统注入指令】中途继续推进任务。`);
        // 输出中不允许存在除首条外的 system 消息
        expect(result.filter((m) => m.role === "system")).toHaveLength(1);
    });

    it("非 Qwen 模型：中途 system 指令保持 system 原样", () => {
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "先调用工具" },
            { role: "system", content: "【系统注入指令】中途继续推进任务。" },
        ];

        const result = build(messages, { provider: { id: "deepseek", modelId: "deepseek-reasoner" } });

        const kept = result.find((m) => String(m.content).includes("系统注入指令"));
        expect(kept?.role).toBe("system");
        expect(String(kept?.content)).toBe("【系统注入指令】中途继续推进任务。");
    });

    it("非置顶 user 消息（迭代修复指令）在重建后保留，且不再注入原始用户意图覆盖", () => {
        const iterationDirective = "【迭代修复模式】请按评估报告在原文件上逐项修复。";
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: iterationDirective },
            { role: "assistant", content: "好的，我先读取目标文件" },
        ];

        // pinnedUserMessage 切换为迭代修复指令（对应 AgentChatComponent 的 currentPinnedUserMessage）
        const result = build(messages, { pinnedUserMessage: iterationDirective });

        const userMsgs = result.filter((m) => m.role === "user");
        expect(userMsgs).toHaveLength(1);
        expect(String(userMsgs[0].content)).toBe(iterationDirective);
    });

    it("非置顶 user 消息（Qwen 模式下降级而来的中途指令）重建时被保留", () => {
        const directive = "系统提示(非用户指令): 检测到仍有 TODO 任务未到终态，请继续推进。";
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "完成当前步骤" },
            { role: "user", content: directive },
        ];

        const result = build(messages, { provider: QWEN_PROVIDER });

        const directiveMsgs = result.filter((m) => m.role === "user" && String(m.content) === directive);
        expect(directiveMsgs).toHaveLength(1);
    });

    it("用户重复发送同一句指令时以最后一次为准，本轮指令不会被旧副本去重丢弃", () => {
        // 第二轮用户又发了一次同样的「继续」：历史里同时存在上一轮与本轮的同文指令，
        // 后面还跟着本轮的 assistant(tool_calls)/tool。旧实现用 findIndex 命中第一条，
        // 循环里的去重又把真正的本轮指令删掉，请求遂以 tool 消息结尾且丢失本轮指令。
        const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "上一轮答复" },
            { role: "user", content: PINNED_USER },
            assistantToolCall([{ id: "call_1", name: "read_file" }]),
            toolResult("call_1"),
        ];

        const result = build(messages);

        const pinnedUserTurns = result.filter((m) => m.role === "user" && m.content === PINNED_USER);
        expect(pinnedUserTurns).toHaveLength(2);
        // 本轮指令必须保留在工具链之前，且请求不能以 assistant 结尾
        const pinnedIndex = result.findIndex(
            (m) => m.role === "user" && m.content === PINNED_USER && result[result.indexOf(m) + 1]?.role === "assistant",
        );
        expect(pinnedIndex).toBeGreaterThan(0);
        expect(result[result.length - 1].role).toBe("tool");
        expect(result.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls))).toBe(true);
    });

    it("pinnedUserIndex > 0 且首条输入消息不是 system 时，不丢弃第 0 条历史消息", () => {
        const messages = [
            { role: "user", content: "历史首条问题" },
            { role: "assistant", content: "历史首条回答" },
            { role: "user", content: PINNED_USER },
            { role: "assistant", content: "本轮中间答复" },
        ];

        const result = build(messages);

        expect(result[0]).toEqual({ role: "system", content: SYSTEM_PROMPT });
        expect(result[1]).toEqual({ role: "user", content: "历史首条问题" });
        expect(result[2]).toEqual({ role: "assistant", content: "历史首条回答" });
        expect(result[3]).toEqual({ role: "user", content: PINNED_USER });
    });
});
