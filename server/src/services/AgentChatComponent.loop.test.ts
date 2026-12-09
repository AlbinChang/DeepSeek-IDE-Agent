import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function readSource(name: string): Promise<string> {
    return readFile(path.join(process.cwd(), "src", "services", name), "utf8");
}

describe("AgentChatComponent outer-loop safety contracts", () => {
    it("bounds TODO/evaluator-driven iterations independently from inner model retries", async () => {
        const source = await readSource("AgentChatComponent.ts");

        expect(source).toContain("globalConfig.agent.maxOuterIterations");
        expect(source).toContain("if (outerIterations >= maxOuterIterations)");
        expect(source).toContain("code: 'AGENT_OUTER_ITERATION_LIMIT'");
        expect(source).toContain("当前结果不能视为已核验完成");
    });

    it("does not turn terminal TODO labels into an unsupported business completion claim", async () => {
        const source = await readSource("AgentChatComponent.ts");

        expect(source).toContain("仅为 TODO 状态，不代表业务目标已经执行或验证完成");
        expect(source).not.toContain("所有任务已执行完毕。");
    });

    it("always writes reasoning_content when restoring the main agent reply into history", async () => {
        const source = await readSource("AgentChatComponent.ts");

        // 恢复路径回填的 assistant 消息同样要带非空 reasoning_content（没有推理内容时写 "continue"），
        // 否则携带 tools 的续写请求会被 DeepSeek thinking mode 以 400 拒绝。
        expect(source).toContain('{ role: "assistant", content: mainAgentFinalReply, reasoning_content: "continue" }');
        expect(source).not.toContain('{ role: "assistant", content: mainAgentFinalReply }');
    });

    it("runs the evaluator in the session worker and returns continue_main_agent to the outer loop", async () => {
        const [source, workerSource] = await Promise.all([
            readSource("AgentChatComponent.ts"),
            readFile(path.join(process.cwd(), "..", "electron", "src", "workers", "agentWorker.ts"), "utf8"),
        ]);

        // worker 只加载一套主 Agent 服务与聊天组件；评估通过进程内方法调用复用同一 agentService。
        expect(workerSource).toContain("agentService = AgentService.getInstance()");
        expect(workerSource).toContain("agentChatComponent = AgentChatComponent.getInstance()");
        expect(source).toContain("const agentService = AgentService.getInstance()");
        expect(source).toMatch(/EvaluationAgentService\.getInstance\(\)\.runEvaluation\(\{\s*agentService,/);
        expect(source).not.toMatch(/(?:fork|spawn|utilityProcess)\s*\([^\n]*EvaluationAgent/i);

        // 正常循环与崩溃恢复循环都必须把继续迭代结论交回 while(true)，不得直接 done。
        const continueDecisions = source.match(/evaluationResult\.decision === "continue_main_agent"/g) || [];
        expect(continueDecisions).toHaveLength(2);
        expect(source).toContain('emit({ type: "stage", content: "评估完成：需要继续迭代，主Agent正在根据评估报告执行下一轮..." });');
        expect(source).toContain('return "continue";');
        expect(source).toContain("continue;");
    });
});
