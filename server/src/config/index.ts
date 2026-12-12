import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { PROJECT_ROOT, SERVER_ROOT } from '@/utils/PathUtils.js';

interface ServerConf {
    port?: number;
    portRetryLimit?: number;
    host?: string;
}

interface ClientConf {
    devPort?: number;
    staticPort?: number;
    host?: string;
    apiPort?: number;
    wsPort?: number;
    terminalPort?: number;
}

interface TerminalConf {
    port?: number;
    portRetryLimit?: number;
    host?: string;
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number = 0): number {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    const normalized = Math.floor(parsed);
    if (normalized < min) return fallback;
    return normalized;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
    if (raw === undefined) return fallback;
    const normalized = raw.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return fallback;
}

function defaultWorkflowMaxWorkers(): number {
    const cpuCount = os.cpus()?.length || 1;
    return Math.max(1, Math.min(4, cpuCount - 1));
}

/**
 * OfficeCLI 二进制下载源（按顺序回退）。
 * d.officecli.ai 为官方 CDN（国内可直连），中间两个为 GitHub 加速代理，
 * 最后才是 GitHub 原始地址。可用 OFFICECLI_MIRRORS 覆盖。
 */
const DEFAULT_OFFICECLI_MIRRORS = [
    'https://d.officecli.ai',
    'https://ghproxy.net/https://github.com/iOfficeAI/OfficeCLI',
    'https://gh-proxy.com/https://github.com/iOfficeAI/OfficeCLI',
    'https://github.com/iOfficeAI/OfficeCLI',
].join(',');

function loadServerConf(): ServerConf {
    const confPath = path.join(SERVER_ROOT, 'server_conf.json');
    try {
        if (!fs.existsSync(confPath)) return {};
        const raw = fs.readFileSync(confPath, 'utf-8');
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch {
        return {};
    }
}

function loadClientConf(): ClientConf {
    const confPath = path.join(PROJECT_ROOT, 'client', 'server_conf.json');
    try {
        if (!fs.existsSync(confPath)) return {};
        const raw = fs.readFileSync(confPath, 'utf-8');
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch {
        return {};
    }
}

function loadTerminalConf(): TerminalConf {
    return {
        port: parsePositiveInt(process.env.TERMINAL_PORT, 3003, 1),
    };
}

// 多环境适配：尝试加载不同位置的 .env
const envPathRoot = path.join(PROJECT_ROOT, '.env');
const envPathServer = path.join(SERVER_ROOT, '.env');

if (fs.existsSync(envPathRoot)) {
    dotenv.config({ path: envPathRoot });
} else if (fs.existsSync(envPathServer)) {
    dotenv.config({ path: envPathServer });
} else {
    dotenv.config();
}

const serverConf = loadServerConf();
const clientConf = loadClientConf();
const terminalConf = loadTerminalConf();

/**
 * 全局配置对象
 * 对齐技术规范 第 3.2 节：环境感知与集中配置管理
 */
export const config = {
    // 基础服务配置
    port: Number(serverConf.port) || Number(process.env.PORT) || 3001,
    portRetryLimit: Number(serverConf.portRetryLimit) || parsePositiveInt(process.env.PORT_RETRY_LIMIT, 20, 0),
    host: String(serverConf.host || process.env.HOST || '0.0.0.0'),
    servicePorts: {
        clientDevPort: Number(clientConf.devPort) || Number(clientConf.staticPort) || 5174,
        serverPort: Number(serverConf.port) || Number(process.env.PORT) || 3001,
        terminalPort: Number(terminalConf.port) || Number(clientConf.terminalPort) || 3003,
    },
    workspaceRoot: process.env.WORKSPACE_ROOT || '',
    
    // 日志与调试
    debug: {
        log: process.env.DEBUG_LOG === 'true',
        verbose: process.env.ENABLE_VERBOSE_LOGS === 'true',
    },

    // AI 模型配置 (DeepSeek 优先)
    ai: {
        apiKey: process.env.DEEPSEEK_API_KEY || '',
        baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
        model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
    },

    // 用户指令记忆配置
    memory: {
        // user_instructs.json 最多保留的指令条数（默认 20；MemoryService 另有 20 条硬上限，只能调低）。
        // 主 Agent 回复记忆（user_instructs_reply.json）按同一批 dialogIndex 同步保留，无需单独配置。
        maxStoredInstructions: parsePositiveInt(process.env.AGENT_MAX_STORED_INSTRUCTIONS, 20, 1),
    },

    // Agent 运行参数
    agent: {
        // 网络层错误重试次数（DNS/连接/流中断等）
        apiRetryLimit: parsePositiveInt(process.env.AGENT_API_RETRY_LIMIT, 3, 0),
        // 服务过载类错误重试次数（HTTP 408/409/425/5xx，如 DeepSeek 503 Service is too busy）
        apiServiceBusyRetryLimit: parsePositiveInt(process.env.AGENT_API_SERVICE_BUSY_RETRY_LIMIT, 100, 0),
        // 服务限流（HTTP 429）重试次数；超过该上限仍未恢复则如实上抛，避免无休止等待
        apiRateLimitRetryLimit: parsePositiveInt(process.env.AGENT_API_RATE_LIMIT_RETRY_LIMIT, 10, 0),
        // 累计限流超过该次数后，提前把对话历史压缩到低水位（降低请求体积，避免上下文过长导致持续限流）
        rateLimitCompactThreshold: parsePositiveInt(process.env.AGENT_RATE_LIMIT_COMPACT_THRESHOLD, 3, 1),
        // 连续重试的墙钟预算（毫秒）：限流/过载连续重试超过该时长仍未恢复就如实报错，
        // 避免「指数退避 + 上百次重试」把一次对话拖成几十分钟的假死（0 = 不限制）
        apiRetryMaxElapsedMs: parsePositiveInt(process.env.AGENT_API_RETRY_MAX_ELAPSED_MS, 10 * 60 * 1000, 0),
        maxHistoryBytes: parsePositiveInt(process.env.AGENT_MAX_HISTORY_BYTES, 1024 * 1024, 1),
        lowWatermarkBytes: parsePositiveInt(process.env.AGENT_LOW_WATERMARK_BYTES, 128 * 1024, 1),
        // 单次 shell 输出回传给模型的上限（字符）。stdout 走「头部 55% + 尾部 45%」双窗口，
        // stderr 只保留头部；完整输出始终落盘到 .command/output.txt。
        shellMaxOutputChars: parsePositiveInt(process.env.AGENT_SHELL_MAX_OUTPUT_CHARS, 2560, 256),
        // 单次模型输出 token 上限；0 = 不发送 max_tokens，采用供应商默认值。
        // 生产网关常把默认值设得很小，导致评估报告等长输出被截断，可按需显式设置。
        maxOutputTokens: parsePositiveInt(process.env.AGENT_MAX_OUTPUT_TOKENS, 0, 0),
        // 拦截“控制标记泄漏”的异常模型输出（BOS/EOS 等被当成正文），避免污染会话历史
        modelOutputGuard: parseBoolean(process.env.AGENT_MODEL_OUTPUT_GUARD, true),
        // 检测到服务端返回的模型与所选不一致时，丢弃本次回复并重试的次数（0 = 不重试，仅提示）
        modelSubstitutionRetries: parsePositiveInt(process.env.AGENT_MODEL_SUBSTITUTION_RETRIES, 2, 0),
        // 模型输出异常（控制标记泄漏等）时丢弃本次响应并重试的次数（0 = 不重试，直接失败）
        modelCorruptionRetries: parsePositiveInt(process.env.AGENT_MODEL_CORRUPTION_RETRIES, 3, 0),
        // 主 Agent 完整答复、TODO 推进和评估修复共同构成的外层循环硬上限。
        // 内层工具轮与单次语义响应重试有独立预算，不能用它们替代这里的终止条件。
        maxOuterIterations: parsePositiveInt(process.env.AGENT_MAX_OUTER_ITERATIONS, 16, 1),
    },

    // read_file 工具限制
    readFile: {
        // 单次最多读取的行数，硬上限 1000（环境变量只能下调，不能突破）
        maxLines: Math.min(parsePositiveInt(process.env.AGENT_READ_FILE_MAX_LINES, 1000, 1), 1000),
        maxFileSizeBytes: parsePositiveInt(process.env.AGENT_READ_FILE_MAX_FILE_SIZE_BYTES, 200 * 1024, 1),
        maxContentBytes: parsePositiveInt(process.env.AGENT_READ_FILE_MAX_CONTENT_BYTES, 200 * 1024, 1),
        longLineThreshold: parsePositiveInt(process.env.AGENT_READ_FILE_LONG_LINE_THRESHOLD, 1000, 1),
    },

    // Git 基础配置
    git: {
        historyLimit: parsePositiveInt(process.env.AGENT_GIT_HISTORY_LIMIT, 50, 1),
    },

    // Office 文档处理（docx / xlsx / pptx，OfficeCLI 内核）
    officeCli: {
        // 总开关；关闭后 office_* 工具不注册，提示词也不注入 Office 能力
        enabled: parseBoolean(process.env.OFFICECLI_ENABLED, true),
        // 缺失时是否允许自动下载二进制（约 33MB）
        autoInstall: parseBoolean(process.env.OFFICECLI_AUTO_INSTALL, true),
        // 目标版本（同时决定下载 tag 与缓存目录）
        version: (process.env.OFFICECLI_VERSION || '1.0.163').trim(),
        // 手动指定的二进制路径（优先级最高，适合内网离线部署）
        binaryPath: (process.env.OFFICECLI_PATH || '').trim(),
        // 二进制缓存根目录；默认 <PROJECT_ROOT>/.officecli
        home: (process.env.OFFICECLI_HOME || '').trim(),
        // 下载镜像，逗号分隔，按顺序回退
        mirrors: (process.env.OFFICECLI_MIRRORS || DEFAULT_OFFICECLI_MIRRORS)
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean),
        // npm 兜底安装使用的 registry（国内默认 npmmirror）
        npmRegistry: (process.env.OFFICECLI_NPM_REGISTRY || 'https://registry.npmmirror.com').trim(),
        // 普通命令超时
        timeoutMs: parsePositiveInt(process.env.OFFICECLI_TIMEOUT_MS, 60_000, 1000),
        // 渲染（screenshot / html / pdf）超时
        renderTimeoutMs: parsePositiveInt(process.env.OFFICECLI_RENDER_TIMEOUT_MS, 180_000, 1000),
        // 二进制下载 / npm 安装超时
        installTimeoutMs: parsePositiveInt(process.env.OFFICECLI_INSTALL_TIMEOUT_MS, 300_000, 5000),
        // 单次工具返回给模型的最大字符数
        maxOutputChars: parsePositiveInt(process.env.OFFICECLI_MAX_OUTPUT_CHARS, 40_000, 1000),
        // 指令命中 Office 关键词时后台预热安装，避免首次调用阻塞
        prewarm: parseBoolean(process.env.OFFICECLI_PREWARM, true),
    },

    // 工程级规范配置（按顺序探测，命中首个存在主文件的目录）
    rules: {
        maxMainRuleLength: 10000,
        sources: [
            { directory: '.rules', mainFileName: 'rule.md', discoverSiblingRules: false },
            { directory: '.lingma/rules', mainFileName: 'project_rule.md', discoverSiblingRules: true },
        ]
    },

    // 声明式 Workflow 编排（.workflow 目录）
    workflow: {
        // 总开关；关闭后 workflow:run/cancel/resume 直接拒绝，只读接口仍可用
        enabled: parseBoolean(process.env.WORKFLOW_ENABLED, true),
        // 定时和文件变更自动触发默认关闭
        triggersEnabled: parseBoolean(process.env.WORKFLOW_TRIGGERS_ENABLED, false),
        // utilityProcess Worker 池大小
        maxWorkers: parsePositiveInt(process.env.WORKFLOW_MAX_WORKERS, defaultWorkflowMaxWorkers(), 1),
        // 排队 run 上限，超过后拒绝新 run
        maxQueueSize: parsePositiveInt(process.env.WORKFLOW_MAX_QUEUE_SIZE, 20, 1),
        // 同一 workflow 的并发 run 上限（写型流程建议保持 1）
        maxConcurrentRunsPerWorkflow: parsePositiveInt(process.env.WORKFLOW_MAX_CONCURRENT_RUNS_PER_WORKFLOW, 1, 1),
        // 单次 run 最大执行时长（默认 2 小时）
        maxRunDurationMs: parsePositiveInt(process.env.WORKFLOW_MAX_RUN_DURATION_MS, 2 * 60 * 60 * 1000, 1000),
        // Worker 堆上限（MB），通过 --js-flags=--max-old-space-size 传入
        workerHeapMB: parsePositiveInt(process.env.WORKFLOW_WORKER_HEAP_MB, 512, 128),
        // 心跳与超时
        heartbeatIntervalMs: parsePositiveInt(process.env.WORKFLOW_HEARTBEAT_INTERVAL_MS, 5000, 500),
        heartbeatTimeoutMs: parsePositiveInt(process.env.WORKFLOW_HEARTBEAT_TIMEOUT_MS, 30000, 1000),
        // Worker 启动就绪超时 / 取消后强制回收宽限期
        workerReadyTimeoutMs: parsePositiveInt(process.env.WORKFLOW_WORKER_READY_TIMEOUT_MS, 15000, 1000),
        cancelGraceMs: parsePositiveInt(process.env.WORKFLOW_CANCEL_GRACE_MS, 8000, 200),
        // Worker 复用与崩溃重启策略
        maxRunsPerWorker: parsePositiveInt(process.env.WORKFLOW_MAX_RUNS_PER_WORKER, 20, 1),
        maxWorkerRestarts: parsePositiveInt(process.env.WORKFLOW_MAX_WORKER_RESTARTS, 3, 0),
        workerRestartWindowMs: parsePositiveInt(process.env.WORKFLOW_WORKER_RESTART_WINDOW_MS, 5 * 60 * 1000, 1000),
        // 运行记录保留数量与单 run 预算
        maxStoredRuns: parsePositiveInt(process.env.WORKFLOW_MAX_STORED_RUNS, 100, 1),
        maxSteps: parsePositiveInt(process.env.WORKFLOW_MAX_STEPS, 200, 1),
        // 单个 fork 同时运行的分支数上限，避免大量分支同时占用资源
        maxForkParallel: parsePositiveInt(process.env.WORKFLOW_MAX_FORK_PARALLEL, 4, 1),
        // 已报告的模型 token 用量上限；0 表示关闭
        maxTokens: parsePositiveInt(process.env.WORKFLOW_MAX_TOKENS, 0, 0),
        maxSubworkflowDepth: parsePositiveInt(process.env.WORKFLOW_MAX_SUBWORKFLOW_DEPTH, 3, 1),
        maxStepOutputChars: parsePositiveInt(process.env.WORKFLOW_MAX_STEP_OUTPUT_CHARS, 64 * 1024, 1024),
        defaultStepTimeoutMs: parsePositiveInt(process.env.WORKFLOW_DEFAULT_STEP_TIMEOUT_MS, 10 * 60 * 1000, 1000),
        agentStepMaxTurns: parsePositiveInt(process.env.WORKFLOW_AGENT_STEP_MAX_TURNS, 12, 1),
        // 全局限流：同一 provider:model 同时执行的 agent/evaluator 步骤上限
        agentConcurrencyPerProvider: parsePositiveInt(process.env.WORKFLOW_AGENT_CONCURRENCY_PER_PROVIDER, 2, 1),
        // 每个 provider:model 的真实模型请求速率；0 表示关闭，不影响普通对话
        agentRequestsPerMinute: parsePositiveInt(process.env.WORKFLOW_AGENT_REQUESTS_PER_MINUTE, 0, 0),
        agentRequestBurst: parsePositiveInt(process.env.WORKFLOW_AGENT_REQUEST_BURST, 2, 1),
        // HTTP 步骤：默认禁止内网地址，限制响应大小与超时
        httpAllowPrivate: parseBoolean(process.env.WORKFLOW_HTTP_ALLOW_PRIVATE, false),
        httpMaxResponseBytes: parsePositiveInt(process.env.WORKFLOW_HTTP_MAX_RESPONSE_BYTES, 1024 * 1024, 1024),
        httpTimeoutMs: parsePositiveInt(process.env.WORKFLOW_HTTP_TIMEOUT_MS, 60_000, 1000),
    }
};
