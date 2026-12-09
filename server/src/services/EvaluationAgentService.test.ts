import { afterEach, describe, expect, it, vi } from "vitest";

import { EvaluationAgentService } from "./EvaluationAgentService.js";
import { AgentService } from "./AgentService.js";
import { AgentTurnEngine } from "./AgentTurnEngine.js";
import { AIProviderFactory } from "./AIProviderFactory.js";
import { HistoryOptimizerService } from "./HistoryOptimizerService.js";
import { SettingsService } from "./SettingsService.js";
import { TodoService } from "./TodoService.js";

afterEach(() => vi.restoreAllMocks());

describe("EvaluationAgentService request gate", () => {
    it("propagates a gate failure instead of returning a successful evaluation", async () => {
        const agentService = AgentService.getInstance();
        vi.spyOn(agentService, "buildSystemPrompt").mockResolvedValue("system");
        vi.spyOn(HistoryOptimizerService.getInstance(), "optimizeHistory").mockResolvedValue({ messages: [] });
        vi.spyOn(AIProviderFactory, "getClient").mockReturnValue({} as ReturnType<typeof AIProviderFactory.getClient>);
        vi.spyOn(AgentTurnEngine, "runTurns").mockImplementation(async (options) => {
            await options.beforeApiRequest?.();
            throw new Error("unreachable");
        });
        await expect(new EvaluationAgentService().runEvaluation({
            agentService,
            root: process.cwd(),
            userId: "workflow-evaluator-test",
            traceId: "trace",
            emit: vi.fn(),
            providerConfig: SettingsService.getDefaultSettings().providers[0],
            modelId: "model",
            thinkingOptions: {},
            userInstruction: "test",
            mainAgentFinalReply: "result",
            persistReport: false,
            beforeApiRequest: async () => { throw new Error("gate failed"); },
        })).rejects.toThrow("gate failed");
    });
});

describe("EvaluationAgentService vision context", () => {
    const metadata = [
        { type: "function" as const, function: { name: "read_file", description: "", parameters: {} } },
        { type: "function" as const, function: { name: "view_image", description: "", parameters: {} } },
    ];
    const complete = {
        activeHistory: [],
        usage: null,
        totalSteps: 1,
        finalAssistantContent: COMPLETE_GOAL_REPORT,
        finalAssistantReasoning: "",
        finishReason: "stop" as const,
    };

    it("inherits the main turn's vision state and exposes view_image", async () => {
        const agentService = mockEvaluationDependencies();
        vi.spyOn(agentService, "getSharedToolsMetadata").mockReturnValue(metadata);
        const visionState = {
            outputDir: "session/images/converted",
            providedImageKeys: new Set<string>(),
            batchIdByImageKey: new Map<string, string>(),
        };
        const runTurns = vi.spyOn(AgentTurnEngine, "runTurns").mockResolvedValue(complete);
        const input = { ...buildEvaluationInput(agentService), visionState };
        const result = await new EvaluationAgentService().runEvaluation(input);

        expect(result.decision).toBe("goal_achieved");
        expect(runTurns).toHaveBeenCalledTimes(1);
        const options = runTurns.mock.calls[0][0];
        expect(options.visionState).toBe(visionState);
        expect(options.toolsMetadata.map((tool: any) => tool.function.name)).toContain("view_image");
        expect(agentService.buildSystemPrompt).toHaveBeenCalledWith(
            "evaluation-report-test",
            "zh-CN",
            "evaluator-agent.json",
            process.cwd(),
            expect.any(String),
            "完成文档",
            { visionEnabled: true },
        );
    });

    it("keeps the evaluator in default mode and filters view_image without a vision state", async () => {
        const agentService = mockEvaluationDependencies();
        vi.spyOn(agentService, "getSharedToolsMetadata").mockReturnValue(metadata);
        const runTurns = vi.spyOn(AgentTurnEngine, "runTurns").mockResolvedValue(complete);

        await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(runTurns).toHaveBeenCalledTimes(1);
        const options = runTurns.mock.calls[0][0];
        expect(options.visionState).toBeUndefined();
        expect(options.toolsMetadata.map((tool: any) => tool.function.name)).toEqual(["read_file"]);
    });
});

describe("EvaluationAgentService.parseIssueCount", () => {
    const service = new EvaluationAgentService() as any;

    it("extracts the explicit issue count from the provided evaluation sample", () => {
        const sample = [
            "产出文件 Anthropic_Agent_培训材料.html 满足用户指令的核心要求：36 页幻灯片、31 个 SVG 图形（全部正确闭合）、MD 源文档 16 章全覆盖、内容无重复。SVG 排版布局整体良好，仅 Slide 14 存在 1 处轻微文本重叠。总体目标已达成，剩余问题不构成功能性阻塞。",
            "",
            "问题个数：1",
            "",
            "执行结论：已经达成目标",
        ].join("\n");

        expect(service.parseIssueCount(sample)).toBe(1);
    });

    it("extracts counts from markdown-bold field labels", () => {
        const boldReport = [
            "# 评估Agent的评估报告",
            "",
            "**问题个数：13**",
            "**P0+P1问题个数：5**",
            "**执行结论：需要主Agent继续迭代**",
        ].join("\n");

        expect(service.parseIssueCount(boldReport)).toBe(13);
        expect(service.parseP0P1IssueCount(boldReport, 13)).toBe(5);
        expect(service.parseDecision(boldReport)).toBe("continue_main_agent");
    });

    it("extracts counts when only the field label is bold", () => {
        const halfBold = [
            "# 评估Agent的评估报告",
            "",
            "**问题个数**：13",
            "**P0+P1问题个数**：5",
            "**执行结论**：需要主Agent继续迭代",
        ].join("\n");

        expect(service.parseIssueCount(halfBold)).toBe(13);
        expect(service.parseP0P1IssueCount(halfBold, 13)).toBe(5);
        expect(service.parseDecision(halfBold)).toBe("continue_main_agent");
    });

    it("stays conservative when the final reply is empty", () => {
        expect(service.parseIssueCount("")).toBe(1);
    });

    it("does not misread '无法确认' as zero issues", () => {
        const sample = [
            "## 最终判定",
            "",
            "问题个数：无法确认",
            "执行结论：已经达成目标",
        ].join("\n");

        expect(service.parseIssueCount(sample)).toBe(1);
    });

    it("recognizes an explicit zero issue count", () => {
        const sample = [
            "## 最终判定",
            "",
            "问题个数：0",
            "执行结论：已经达成目标",
        ].join("\n");

        expect(service.parseIssueCount(sample)).toBe(0);
    });
});

describe("EvaluationAgentService.parseP0P1IssueCount", () => {
    const service = new EvaluationAgentService() as any;

    it("extracts explicit P0+P1 count when P0+P1=0, total=3 (only P2/P3 issues)", () => {
        const sample = [
            "## 评估报告",
            "",
            "问题个数：3",
            "P0+P1问题个数：0",
            "",
            "执行结论：已经达成目标",
        ].join("\n");

        // P0+P1=0 → quality gate should pass despite 3 total issues
        expect(service.parseP0P1IssueCount(sample, 3)).toBe(0);
    });

    it("extracts explicit P0+P1 count when both exist", () => {
        const sample = [
            "## 评估报告",
            "",
            "问题个数：5",
            "P0+P1问题个数：2",
            "",
            "执行结论：需要主Agent继续迭代",
        ].join("\n");

        expect(service.parseP0P1IssueCount(sample, 5)).toBe(2);
    });

    it("extracts P0P1 count using alternate field name 'P0P1问题个数'", () => {
        const sample = [
            "问题个数：4",
            "P0P1问题个数：1",
            "执行结论：需要主Agent继续迭代",
        ].join("\n");

        expect(service.parseP0P1IssueCount(sample, 4)).toBe(1);
    });

    it("falls back to total issue count when P0+P1 field is missing", () => {
        const sample = [
            "## 评估报告",
            "",
            "问题个数：3",
            "执行结论：已经达成目标",
        ].join("\n");

        // No P0+P1 field → conservative fallback to total=3
        expect(service.parseP0P1IssueCount(sample, 3)).toBe(3);
    });

    it("caps P0+P1 count at total issue count when P0+P1 > total (safety)", () => {
        const sample = [
            "问题个数：2",
            "P0+P1问题个数：5",
            "执行结论：需要主Agent继续迭代",
        ].join("\n");

        // P0+P1=5 > total=2 → cap at 2
        expect(service.parseP0P1IssueCount(sample, 2)).toBe(2);
    });

    it("falls back to total count when reply is empty", () => {
        expect(service.parseP0P1IssueCount("", 3)).toBe(3);
    });

    it("detects P0/P1 from repair checklist as secondary fallback", () => {
        const sample = [
            "## 可直接修复清单",
            "",
            "- (P0) 严重问题：端口冲突",
            "- (P1) 设计问题：配色刺眼",
            "- (P2) 轻微问题：注释缺失",
            "",
            "问题个数：3",
            "执行结论：需要主Agent继续迭代",
        ].join("\n");

        // No explicit P0+P1 field, but checklist has 2 P0/P1 items
        expect(service.parseP0P1IssueCount(sample, 3)).toBe(2);
    });

    it("returns 0 for P0+P1 when explicit field shows 0", () => {
        const sample = [
            "问题个数：2",
            "P0+P1问题个数：0",
            "执行结论：已经达成目标",
        ].join("\n");

        expect(service.parseP0P1IssueCount(sample, 2)).toBe(0);
    });
});

const COMPLETE_GOAL_REPORT = [
    "# 评估Agent的评估报告",
    "",
    "## 核验结论",
    "主Agent产出与用户目标一致，关键文件均已核验。",
    "",
    "问题个数：0",
    "P0+P1问题个数：0",
    "执行结论：已经达成目标",
].join("\n");

/**
 * 真实生产日志（会话 ea8cd195-7f07-4402-bd31-9065b1783cb5）中的报告尾部：
 * 固定字段被模型写成 Markdown 二级标题，曾被误判为「缺字段」而触发续写。
 */
const HEADING_FIELDS_ITERATE_REPORT = [
    "# 评估Agent的评估报告",
    "",
    "## 核验结论",
    "主Agent产出已逐项复核，仍存在需要修复的阻塞问题。",
    "",
    "## 可直接修复清单",
    "- (P1) server/src/services/Foo.ts：第 20 行参数需做空值校验，修复后重跑单测。",
    "",
    "## 问题个数：10",
    "",
    "## P0+P1问题个数：2",
    "",
    "## 执行结论：需要主Agent继续迭代",
].join("\n");

function mockEvaluationDependencies() {
    const agentService = AgentService.getInstance();
    vi.spyOn(agentService, "buildSystemPrompt").mockResolvedValue("system");
    vi.spyOn(HistoryOptimizerService.getInstance(), "optimizeHistory").mockResolvedValue({ messages: [] });
    vi.spyOn(AIProviderFactory, "getClient").mockReturnValue({} as ReturnType<typeof AIProviderFactory.getClient>);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    return agentService;
}

function buildEvaluationInput(agentService: AgentService) {
    return {
        agentService,
        root: process.cwd(),
        userId: "evaluation-report-test",
        traceId: "trace",
        emit: vi.fn(),
        providerConfig: SettingsService.getDefaultSettings().providers[0],
        modelId: "model",
        thinkingOptions: {},
        userInstruction: "完成文档",
        mainAgentFinalReply: "已完成",
        persistReport: false,
        skipJournal: true,
        skipTelemetry: true,
    };
}

describe("EvaluationAgentService report integrity", () => {
    const service = new EvaluationAgentService() as any;

    it("treats a heading-only final reply as an incomplete report", () => {
        const integrity = service.inspectReport("# 评估Agent的评估报告\n\n只核验了开头。");
        expect(integrity.complete).toBe(false);
        expect(integrity.hasHeading).toBe(true);
        expect(integrity.hasIssueCount).toBe(false);
        expect(integrity.hasDecision).toBe(false);
    });

    it("requires a repair checklist when the decision asks for another iteration", () => {
        const withoutList = [
            "# 评估Agent的评估报告",
            "",
            "发现若干问题。",
            "",
            "问题个数：2",
            "P0+P1问题个数：1",
            "执行结论：需要主Agent继续迭代",
        ].join("\n");
        expect(service.inspectReport(withoutList).complete).toBe(false);

        const withList = `${withoutList}\n\n## 可直接修复清单\n- (P1) docs/a.md：替换第 3 节`;
        expect(service.inspectReport(withList).complete).toBe(true);
    });

    it("accepts a complete report whose field labels are wrapped in markdown bold", () => {
        const boldReport = [
            "# 评估Agent的评估报告",
            "",
            "## 七、最终判定",
            "**问题个数：13**",
            "**P0+P1问题个数：5**",
            "**执行结论：需要主Agent继续迭代**",
            "",
            "## 可直接修复清单",
            "- (P1) docs/a.md：替换第 3 节",
        ].join("\n");

        const integrity = service.inspectReport(boldReport);
        expect(integrity.hasIssueCount).toBe(true);
        expect(integrity.hasP0P1Count).toBe(true);
        expect(integrity.hasDecision).toBe(true);
        expect(integrity.requiresRepairList).toBe(true);
        expect(integrity.complete).toBe(true);
    });

    it("accepts a complete report whose fixed fields are Markdown headings (production shape)", () => {
        const integrity = service.inspectReport(HEADING_FIELDS_ITERATE_REPORT);

        expect(integrity.hasIssueCount).toBe(true);
        expect(integrity.hasP0P1Count).toBe(true);
        expect(integrity.hasDecision).toBe(true);
        expect(integrity.requiresRepairList).toBe(true);
        expect(integrity.hasRepairList).toBe(true);
        expect(integrity.complete).toBe(true);
        expect(service.parseIssueCount(HEADING_FIELDS_ITERATE_REPORT)).toBe(10);
        expect(service.parseP0P1IssueCount(HEADING_FIELDS_ITERATE_REPORT, 10)).toBe(2);
        expect(service.parseDecision(HEADING_FIELDS_ITERATE_REPORT)).toBe("continue_main_agent");
    });

    it("drives another repair round without continuation when a heading-style complete report has P0+P1 > 0", async () => {
        const agentService = mockEvaluationDependencies();
        const runTurns = vi.spyOn(AgentTurnEngine, "runTurns").mockResolvedValue({
            activeHistory: [],
            usage: null,
            totalSteps: 1,
            finalAssistantContent: HEADING_FIELDS_ITERATE_REPORT,
            finalAssistantReasoning: "",
            finishReason: "stop",
        });

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        // 报告已完整：不得触发续写（只应发生一次评估请求）
        expect(runTurns).toHaveBeenCalledTimes(1);
        expect(result.decision).toBe("continue_main_agent");
        expect(result.finalReply).toBe(HEADING_FIELDS_ITERATE_REPORT);
    });

    it("keeps goal_achieved for a heading-style complete report with P0+P1 = 0", async () => {
        const agentService = mockEvaluationDependencies();
        const headingGoalReport = [
            "# 评估Agent的评估报告",
            "",
            "## 核验结论",
            "主Agent产出与用户目标一致，关键文件均已核验。",
            "",
            "## 问题个数：2",
            "",
            "## P0+P1问题个数：0",
            "",
            "## 执行结论：已经达成目标",
        ].join("\n");
        const runTurns = vi.spyOn(AgentTurnEngine, "runTurns").mockResolvedValue({
            activeHistory: [],
            usage: null,
            totalSteps: 1,
            finalAssistantContent: headingGoalReport,
            finalAssistantReasoning: "",
            finishReason: "stop",
        });

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(runTurns).toHaveBeenCalledTimes(1);
        expect(result.decision).toBe("goal_achieved");
    });

    it("keeps evaluation_failed when a genuinely incomplete report lacks the fixed fields", async () => {
        const agentService = mockEvaluationDependencies();
        // 只有标题与正文：没有「问题个数」「执行结论」，属于真实缺字段，必须续写并最终失败
        vi.spyOn(AgentTurnEngine, "runTurns").mockResolvedValue({
            activeHistory: [],
            usage: null,
            totalSteps: 1,
            finalAssistantContent: "# 评估Agent的评估报告\n\n## 核验结论\n主Agent产出已完成关键核验。",
            finalAssistantReasoning: "",
            finishReason: "length",
        });

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(result.decision).toBe("evaluation_failed");
    });

    it("recovers a complete report written into reasoning_content", () => {
        const resolved = service.resolveReport({
            finalAssistantContent: "# 评估Agent的评估报告\n\n只输出了开头。",
            finalAssistantReasoning: COMPLETE_GOAL_REPORT,
            activeHistory: [],
            finishReason: "stop",
        });

        expect(resolved.source).toBe("reasoning");
        expect(resolved.report).toBe(COMPLETE_GOAL_REPORT);
        expect(resolved.integrity.complete).toBe(true);
    });

    it("continues an incomplete report and returns the complete continuation", async () => {
        const agentService = mockEvaluationDependencies();
        const runTurns = vi.spyOn(AgentTurnEngine, "runTurns")
            .mockResolvedValueOnce({
                activeHistory: [{ role: "system", content: "system" }],
                usage: null,
                totalSteps: 1,
                finalAssistantContent: "# 评估Agent的评估报告\n\n只核验了开头。",
                finalAssistantReasoning: "",
                finishReason: "length",
            })
            .mockResolvedValueOnce({
                activeHistory: [],
                usage: null,
                totalSteps: 1,
                finalAssistantContent: COMPLETE_GOAL_REPORT,
                finalAssistantReasoning: "",
                finishReason: "stop",
            });

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(runTurns).toHaveBeenCalledTimes(2);
        const continuationOptions = runTurns.mock.calls[1][0];
        expect(continuationOptions.forceFinalAnswer).toBe(true);
        expect(continuationOptions.activeHistory.some(
            (message: any) => String(message?.content || "").includes("评估报告续写"),
        )).toBe(true);
        expect(result.decision).toBe("goal_achieved");
        expect(result.finalReply).toBe(COMPLETE_GOAL_REPORT);
    });

    it("forces one continuation when finish_reason=length even if the required fields are present", async () => {
        const agentService = mockEvaluationDependencies();
        const runTurns = vi.spyOn(AgentTurnEngine, "runTurns")
            .mockResolvedValueOnce({
                activeHistory: [],
                usage: null,
                totalSteps: 1,
                finalAssistantContent: COMPLETE_GOAL_REPORT,
                finalAssistantReasoning: "",
                finishReason: "length",
            })
            .mockResolvedValueOnce({
                activeHistory: [],
                usage: null,
                totalSteps: 1,
                finalAssistantContent: COMPLETE_GOAL_REPORT,
                finalAssistantReasoning: "",
                finishReason: "stop",
            });

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(runTurns).toHaveBeenCalledTimes(2);
        expect(result.decision).toBe("goal_achieved");
        expect(result.finalReply).toBe(COMPLETE_GOAL_REPORT);
    });

    it("merges a continuation that only contains the missing report tail", async () => {
        const agentService = mockEvaluationDependencies();
        const head = "# 评估Agent的评估报告\n\n## 核验结论\n主Agent产出已完成关键核验，未发现阻塞问题。";
        const tail = "问题个数：0\nP0+P1问题个数：0\n执行结论：已经达成目标";
        vi.spyOn(AgentTurnEngine, "runTurns")
            .mockResolvedValueOnce({
                activeHistory: [],
                usage: null,
                totalSteps: 1,
                finalAssistantContent: head,
                finalAssistantReasoning: "",
                finishReason: "length",
            })
            .mockResolvedValueOnce({
                activeHistory: [],
                usage: null,
                totalSteps: 1,
                finalAssistantContent: tail,
                finalAssistantReasoning: "",
                finishReason: "stop",
            });

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(result.decision).toBe("goal_achieved");
        expect(result.finalReply).toContain("主Agent产出已完成关键核验");
        expect(result.finalReply).toContain("执行结论：已经达成目标");
    });

    it("recovers a truncated report through a real engine continuation", async () => {
        const agentService = mockEvaluationDependencies();
        vi.spyOn(TodoService, "getTodos").mockResolvedValue([]);
        const payloads: any[] = [];
        const create = vi.fn()
            .mockImplementationOnce(async (payload: Record<string, any>) => {
                payloads.push(payload);
                return (async function* () {
                    yield { choices: [{ delta: { content: "# 评估Agent的评估报告\n\n只核验了开头。" } }] };
                    yield { choices: [{ delta: {}, finish_reason: "length" }] };
                })();
            })
            .mockImplementationOnce(async (payload: Record<string, any>) => {
                payloads.push(payload);
                return (async function* () {
                    yield { choices: [{ delta: { content: COMPLETE_GOAL_REPORT }, finish_reason: "stop" }] };
                })();
            });
        vi.spyOn(AIProviderFactory, "getClient").mockReturnValue({
            chat: { completions: { create } },
        } as unknown as ReturnType<typeof AIProviderFactory.getClient>);

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(create).toHaveBeenCalledTimes(2);
        expect(payloads[1].tool_choice).toBe("none");
        expect(payloads[1].messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ role: "assistant", content: expect.stringContaining("只核验了开头") }),
            expect.objectContaining({ content: expect.stringContaining("评估报告续写") }),
        ]));

        // 续写请求带 tools，DeepSeek thinking mode 要求每条 assistant 都回传
        // 非空 reasoning_content；缺失字段或空串会直接 400。空推理回填 "continue"。
        const assistantMessages = (payloads[1].messages as any[]).filter((message) => message?.role === "assistant");
        expect(assistantMessages.length).toBeGreaterThan(0);
        for (const assistant of assistantMessages) {
            expect(assistant.reasoning_content).toBe("continue");
        }
        const appendedAssistant = assistantMessages.find(
            (message) => typeof message.content === "string" && message.content.includes("只核验了开头"),
        );
        expect(appendedAssistant?.reasoning_content).toBe("continue");

        expect(result.decision).toBe("goal_achieved");
        expect(result.finalReply).toBe(COMPLETE_GOAL_REPORT);
    });

    it("writes a non-empty continue fallback on every continuation assistant, including empty reasoning", () => {
        const originalHistory = [
            { role: "system", content: "system" },
            { role: "user", content: "任务" },
            // 崩溃恢复取回的旧 payload 可能缺该字段
            { role: "assistant", content: "中间轮工具调用", tool_calls: [{ id: "call-1" }] },
            // 旧 payload 也可能存在空串
            { role: "assistant", content: "只核验了开头。", reasoning_content: "" },
        ];
        const result = {
            activeHistory: originalHistory,
            usage: null,
            totalSteps: 1,
            finalAssistantContent: "只核验了开头。",
            finalAssistantReasoning: "",
            finishReason: "length",
        };

        const continuation = service.buildContinuationHistory(result, "只核验了开头。后续内容", "请续写", {});
        const assistants = continuation.filter((message: any) => message?.role === "assistant");

        expect(assistants).toHaveLength(3);
        // 缺字段、空串和新追加的 assistant 全部回填非空的 "continue"
        for (const assistant of assistants) {
            expect(assistant.reasoning_content).toBe("continue");
        }
        // 新续写片段确实被追加，而不是复用同内容的旧 assistant
        expect(assistants[2].content).toBe("只核验了开头。后续内容");
        // 不修改引擎返回的历史对象本身
        expect(Object.prototype.hasOwnProperty.call(originalHistory[2], "reasoning_content")).toBe(false);
        expect(originalHistory[3].reasoning_content).toBe("");
        // 续写指令追加在末尾
        expect(continuation[continuation.length - 1].content).toContain("请续写");
    });

    it("carries non-empty final reasoning into the appended continuation assistant", () => {
        const result = {
            activeHistory: [
                { role: "user", content: "任务" },
                { role: "assistant", content: "旧的完整报告正文", reasoning_content: "旧推理" },
            ],
            usage: null,
            totalSteps: 1,
            finalAssistantContent: "被截断的开头",
            finalAssistantReasoning: "本轮推理",
            finishReason: "length",
        };

        const continuation = service.buildContinuationHistory(result, "被截断的开头", "请续写", {});
        const appended = continuation[continuation.length - 2];

        expect(appended).toMatchObject({
            role: "assistant",
            content: "被截断的开头",
            reasoning_content: "本轮推理",
        });
        expect(continuation[1].reasoning_content).toBe("旧推理");
    });

    it("returns evaluation_failed instead of driving another repair loop when the report stays incomplete", async () => {
        const agentService = mockEvaluationDependencies();
        const incomplete = {
            activeHistory: [],
            usage: null,
            totalSteps: 1,
            finalAssistantContent: "# 评估Agent的评估报告\n\n只核验了开头。",
            finalAssistantReasoning: "",
            finishReason: "length",
        };
        vi.spyOn(AgentTurnEngine, "runTurns").mockResolvedValue(incomplete);

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(result.decision).toBe("evaluation_failed");
        expect(result.finalReply).toContain("评估执行异常");
        expect(result.finalReply).toContain("执行结论：评估失败");
        expect(result.finalReply).toContain("臆造问题清单");
    });

    it("marks evaluator exceptions as evaluation_failed", async () => {
        const agentService = mockEvaluationDependencies();
        vi.spyOn(AgentTurnEngine, "runTurns").mockRejectedValueOnce(new Error("gateway closed"));

        const result = await new EvaluationAgentService().runEvaluation(buildEvaluationInput(agentService));

        expect(result.decision).toBe("evaluation_failed");
        expect(result.finalReply).toContain("gateway closed");
        expect(result.finalReply).toContain("执行结论：评估失败");
    });
});