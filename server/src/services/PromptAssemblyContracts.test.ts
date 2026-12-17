import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
async function readSource(relativePath: string) {
    return readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}
async function readJson(relativePath: string) { return JSON.parse(await readSource(relativePath));
}
/**
 * 系统提示词装配契约：
 * - 专业任务长规范必须沉淀到内置技能，常驻提示词只保留索引与核心约束；
 * - main-agent.json 不再承载 PPT/SVG/文档/PDF/检索类的整段规范；
 * - 提示词总预算受控，避免再次膨胀。
 */
describe('system prompt assembly contracts', () => {
    it('keeps relocated specialist contracts out of the always-on agent config', async () => {
        const config = await readJson('config/main-agent.json');
        const keys = Object.keys(config.operation_guidelines);
        expect(keys.filter((key) => key.startsWith('ppt_'))).toEqual([]);
        expect(keys).not.toContain('diagram_and_visual_contract');
        expect(keys).not.toContain('node_md_to_pdf_contract');
        expect(keys).not.toContain('webpage_markdown_local_image_contract');
        expect(keys).not.toContain('knowledge_exploration_priority_contract');
        expect(keys).not.toContain('git_clone_mirror_priority_contract');
        expect(keys).not.toContain('markdown_doc_material_grounding_contract');
        expect(keys).not.toContain('browser_mcp_call_argument_contract');
        expect(keys).toContain('skill_usage_contract');
    });
    it('keeps the always-on guideline and tip budget small', async () => {
        const config = await readJson('config/main-agent.json');
        const textLength = (value: unknown) => (Array.isArray(value) ? value.join('') : String(value)).length;
        const guidelineChars = Object.values(config.operation_guidelines as Record<string, unknown>)
            .reduce<number>((total, value) => total + textLength(value), 0);
        const tipChars = (config.important_tips as string[])
            .reduce((total, text) => total + text.length, 0);
        expect(Object.keys(config.operation_guidelines).length).toBeLessThanOrEqual(16);
        // 预算含「知识图谱」「数值计算」「Office 文档」「ESB TCP」约束；新增常驻能力时同步评估，避免提示词持续膨胀。
        // 2026-11 新增 office_document_contract（189 字符）：Office 是三格式一体的重型能力，
        // 细则已下沉到 skills/office-docs 与动态 office 提示块，常驻只留禁令与入口。
        // 2026-12 新增 esb_tcp_contract（154 字符）：TCP 组包/用例/历史细则下沉到 skills/esb-tcp，
        // 常驻只留「只经 esb_tcp_* + dryRun 预检 + 短连接默认 + 错误码定位」。
        // 2026-12 新增 document_governance_contract：Workflow 细则继续下沉到 workflow 技能，
        // 常驻只留「>100K 原地重写 + 删旧留新 + 禁止无限追加」。
        // 2026-12 提示词精简 20%：guidelines 2800→2240，tips 800→640；新增规则优先下沉技能，保持预算只降不升。
        expect(guidelineChars).toBeLessThanOrEqual(2240);
        expect(tipChars).toBeLessThanOrEqual(640);
    });
    it('keeps numeric tool requirements consistent with each agent capability', async () => {
        const main = await readJson('config/main-agent.json');
        const evaluator = await readJson('config/evaluator-agent.json');
        const workflowStep = await readJson('config/workflow-step-agent.json');
        expect(main.operation_guidelines.numeric_computation_contract).toContain('`calculate`');
        expect(main.operation_guidelines.numeric_computation_contract).toContain('禁止心算');
        expect(evaluator.operation_guidelines.numeric_verification_contract).toContain('`calculate`');
        expect(workflowStep.operation_guidelines.no_tools_contract).toContain('本步骤无工具');
        expect(workflowStep.operation_guidelines.numeric_contract).toBeUndefined();
        const service = await readSource('services/AgentService.ts');
        expect(service).toContain('### 数值计算准则：先算后写，禁止心算');
        expect(service).toContain('凭心算、估算或记忆写出的数字一律视为幻觉');
    });
    it('exposes the parallel tool execution contract in the system prompt and tool schema', async () => {
        const service = await readSource('services/AgentService.ts');
        expect(service).toContain('### 工具并行执行');
        expect(service).toContain('`parallel: true`');
        expect(service).toContain('不传或 false 严格串行');
        expect(service).toContain('withToolParallelParameter(t.parameters)');
        const scheduler = await readSource('services/ToolExecutionScheduler.ts');
        expect(scheduler).toContain("TOOL_PARALLEL_PARAMETER = 'parallel'");
        expect(scheduler).toContain('TOOL_PARALLEL_DESCRIPTION');
    });
    it('requires efficient algorithm and performance design in generation and evaluation prompts', async () => {
        const service = await readSource('services/AgentService.ts');
        expect(service).toContain('### 高效算法与性能设计准则');
        expect(service).toContain('O(n log n)');
        expect(service).toContain('O(n²)');
        expect(service).toContain('交付前性能自检');
        expect(service).toContain('禁止重复造 worker');
        const evaluator = await readJson('config/evaluator-agent.json');
        expect(evaluator.operation_guidelines.algorithm_efficiency_contract).toContain('复杂度');
        expect(evaluator.operation_guidelines.algorithm_efficiency_contract).toContain('前后测量');
        const reviewSkill = await readSource('config/skills/code-review/SKILL.md');
        expect(reviewSkill).toContain('算法与性能');
        expect(reviewSkill).toContain('复杂度依据');
    });
    it('keeps the evaluator config compact', async () => {
        const evaluator = await readJson('config/evaluator-agent.json');
        const textLength = (value: unknown) => (Array.isArray(value) ? value.join('') : String(value)).length;
        const guidelineChars = Object.values(evaluator.operation_guidelines as Record<string, unknown>)
            .reduce<number>((total, value) => total + textLength(value), 0);
        const tipChars = (evaluator.important_tips as string[])
            .reduce((total, text) => total + text.length, 0);
        // 提示词精简 20%：guidelines 1500→1200，tips 900→640（当前均留有余量）。
        expect(guidelineChars).toBeLessThanOrEqual(1200);
        expect(tipChars).toBeLessThanOrEqual(640);
    });
    it('routes professional guidance to the matching builtin skill', async () => {
        const ppt = await readSource('config/skills/ppt-design/SKILL.md');
        expect(ppt).toContain('960pt');
        expect(ppt).toContain('1280px');
        expect(ppt).toContain('逐页检查');
        expect(ppt).not.toContain('涉及 PPT/幻灯片任务时，');
        const svg = await readSource('config/skills/svg-diagram/SKILL.md');
        expect(svg).toContain('Mermaid');
        expect(svg).toContain('viewBox');
        expect(svg).toContain('check_svg');
        const pdf = await readSource('config/skills/md-to-pdf/SKILL.md');
        expect(pdf).toContain('md-to-pdf');
        expect(pdf).toContain('乱码');
        const research = await readSource('config/skills/web-research/SKILL.md');
        expect(research).toContain('gitee.com/mirrors');
        expect(research).toContain('docs/images/');
        const review = await readSource('config/skills/code-review/SKILL.md');
        expect(review).toContain('P0');
        expect(review).toContain('问题清单');
        const workflow = await readSource('config/skills/workflow/SKILL.md');
        expect(workflow).toContain('validate_workflow');
        expect(workflow).toContain('run_workflow');
        expect(workflow).toContain('acceptedExitCodes');
        expect(workflow).toContain('call: agent');
        expect(workflow).toContain('document.input.schema');
        const threeD = await readSource('config/skills/3d-asset/SKILL.md');
        expect(threeD).toContain('scene3d/v1');
        expect(threeD).toContain('create_3d_scene');
        expect(threeD).toContain('create_3d_shader');
        expect(threeD).toContain('material.shader');
        expect(threeD).toContain('uTime');
        expect(threeD).toContain('+Y Up');
        expect(threeD).toContain('.3d/.temp/');
    });
    it('routes office documents to the office-docs skill instead of text tools', async () => {
        const office = await readSource('config/skills/office-docs/SKILL.md');
        expect(office).toContain('office_read');
        expect(office).toContain('office_edit');
        expect(office).toContain('office_validate');
        expect(office).toContain('/Sheet1/A1');
        expect(office).toContain('禁止 `read_file`');
        // 其他载体技能必须显式让位，避免把 HTML 幻灯片当成 pptx 交付
        const ppt = await readSource('config/skills/ppt-design/SKILL.md');
        expect(ppt).toContain('office-docs');
        const config = await readJson('config/main-agent.json');
        expect(config.operation_guidelines.office_document_contract).toContain('office_');
        expect(config.capabilities.some((item: string) => item.includes('Office'))).toBe(true);
    });
    it('routes java archive inspection to the jar skill instead of reading binaries', async () => {
        const jar = await readSource('config/skills/jar-analysis/SKILL.md');
        expect(jar).toContain('jar tf');
        expect(jar).toContain('jar xf');
        expect(jar).toContain('MANIFEST.MF');
        expect(jar).toContain('javap');
        const config = await readJson('config/main-agent.json');
        const tips = config.important_tips as string[];
        expect(tips.some((tip) => tip.includes('jar-analysis'))).toBe(true);
        expect(tips.some((tip) => tip.includes('read_file 直接读取'))).toBe(true);
    });
    it('governs documents over 100K in main, evaluator and doc-writing prompts', async () => {
        const main = await readJson('config/main-agent.json');
        const governance = main.operation_guidelines.document_governance_contract;
        expect(governance).toContain('100K');
        expect(governance).toContain('原地压缩重写');
        expect(governance).toContain('禁止用 insert_in_file 无限追加');
        expect(governance).toContain('删除过期历史');
        expect(governance).toContain('保留最新结论');
        const evaluator = await readJson('config/evaluator-agent.json');
        const tips = evaluator.important_tips as string[];
        expect(tips.some((tip) => tip.includes('文档治理') && tip.includes('100K') && tip.includes('P1'))).toBe(true);
        const docWriting = await readSource('config/skills/doc-writing/SKILL.md');
        expect(docWriting).toContain('## 7. 超大文档治理（>100K）');
        expect(docWriting).toContain('删旧留新');
        expect(docWriting).toContain('禁止用 `insert_in_file` 持续追加');
        expect(docWriting).toContain('目标 <50K');
    });
    it('registers a concise read_skill tool for on-demand retrieval', async () => {
        const source = await readSource('services/AgentService.ts');
        const toolIndex = source.indexOf("name: 'read_skill'");
        expect(toolIndex).toBeGreaterThanOrEqual(0);
        const descriptionIndex = source.indexOf('description:', toolIndex);
        const parametersIndex = source.indexOf('parameters:', descriptionIndex);
        const description = source.slice(descriptionIndex, parametersIndex);
        expect(description.length).toBeLessThanOrEqual(150);
        expect(source).toContain('buildBuiltinSkillIndex');
        expect(source).toContain('buildAutoLoadedSkills');
    });
});
