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
});
