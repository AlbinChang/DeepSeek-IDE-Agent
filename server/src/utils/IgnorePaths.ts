/**
 * 目录过滤的单一真值来源。
 *
 * 编辑器文件树（Electron `file:list`）、内容搜索（`file:search`）与 Agent 侧的
 * 目录枚举共用这里的集合，避免同一份“忽略目录”清单在多处漂移。
 */

import { WORKSPACE_SKILL_CONTAINER_DIRECTORIES } from './WorkspaceSkillPaths.js';

/** 内容搜索时忽略的目录（依赖、构建产物、缓存、虚拟环境等）。 */
export const SEARCH_SKIP_DIRS: ReadonlySet<string> = new Set([
    // 版本控制
    '.git', '.svn', '.hg', '.bzr', 'CVS',
    // 依赖与包管理器
    'node_modules', 'bower_components', 'jspm_packages', 'vendor', 'Pods', '.pnpm-store',
    // 构建产物与缓存
    'dist', 'build', 'out', 'target', '.next', '.nuxt', '.turbo', '.cache', '.output',
    '.svelte-kit', '.parcel-cache', '.docusaurus', 'storybook-static', 'coverage', '.nyc_output',
    // 虚拟环境
    '.venv', 'venv', 'env', '.env', 'virtualenv', '.conda', 'conda-meta',
    // IDE 与 Agent 内部目录
    '.idea', '.vscode', '.vs', '.ide-agent', '.llm',
    // Agent 自身的 LLM 请求/响应落盘目录：每次模型调用都会新增一个大 JSON，
    // 既不是用户资产也不该被内容检索命中
    '.llm-request', '.llm_response',
    '.tools', '.memory', '.cursor', '.duckdb', '.pg', '.esb-tcp',
    // 语言与框架缓存
    '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.gradle', '.cargo', 'tmp', 'temp',
]);

/**
 * 工作区中必须能被文件工具正常检索的点目录。
 *
 * 这些目录承载任务资产：workflow 定义/资产、规则、命令完整输出、评估报告、
 * 技能与临时产物。它们以 "." 开头只是因为约定，不能因此被文件树/搜索整体跳过。
 * `.evaluate` 只做写保护（见 AgentSystemPaths），读取/列举/搜索必须放行。
 */
export const WORKSPACE_VISIBLE_DOT_DIRS: ReadonlySet<string> = new Set([
    '.workflow',
    '.rules',
    '.command',
    '.evaluate',
    '.temp',
    '.3d',
    '.lingma',
    ...WORKSPACE_SKILL_CONTAINER_DIRECTORIES,
]);

/**
 * Agent 内部运行目录：默认从文件树与内容搜索中隐藏，由专用工具访问。
 * 注意不要把 `.evaluate` 放进来——它是只读可检索的评估报告目录。
 */
export const AGENT_INTERNAL_DIRS: ReadonlySet<string> = new Set([
    '.ide-agent',
    '.llm',
    '.llm_response',
    '.llm-request',
    '.tools',
    '.memory',
]);

/**
 * 内容搜索是否跳过该目录。
 *
 * 旧逻辑“点目录一律跳过”会把 `.workflow`、`.evaluate` 这类任务资产一起挡掉；
 * 这里改为：显式黑名单 + 点目录白名单。未知点目录仍跳过，避免 `.git`、缓存目录爆炸。
 */
export function shouldSkipSearchDir(name: string): boolean {
    if (!name) return false;
    if (SEARCH_SKIP_DIRS.has(name) || AGENT_INTERNAL_DIRS.has(name)) return true;
    return name.startsWith('.') && !WORKSPACE_VISIBLE_DOT_DIRS.has(name);
}

/**
 * 文件树中隐藏的目录（点目录）。
 * 非点目录（如 dist、node_modules）仍会作为条目展示，只是不向下递归，
 * 以免大仓库遍历爆炸；递归控制见 {@link FILE_TREE_SKIP_RECURSION}。
 */
export const FILE_TREE_SKIP_DIRS: ReadonlySet<string> = new Set([
    '.git', 'node_modules', '.ide-agent', '.llm',
    // LLM 请求/响应日志：每次调用都会落一个几百 KB 的 JSON，纯 Agent 内部产物
    '.llm-request', '.llm_response',
    '.tools',
    '.memory', '__pycache__', '.vscode', 'dist', '.next', '.duckdb', '.pg', '.esb-tcp',
]);

/** 文件树可展示但不再向下递归的目录。 */
export const FILE_TREE_SKIP_RECURSION: ReadonlySet<string> = new Set(['node_modules']);

/** 文件树是否隐藏该目录项（与既有语义一致：仅对点目录生效）。 */
export function shouldHideInFileTree(name: string): boolean {
    return name.startsWith('.') && FILE_TREE_SKIP_DIRS.has(name);
}
