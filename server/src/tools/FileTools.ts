import * as fs from 'fs/promises';
import * as path from 'path';
import crypto from 'crypto';
import simpleGit from 'simple-git';
import { PathUtils } from '@/utils/PathUtils.js';
import { FileIO } from '@/utils/FileIO.js';
import { compareFileSystemEntries } from '@/utils/FileOrdering.js';
import { config as globalConfig } from '@/config/index.js';
import { isWorkspaceSkillPath } from '@/utils/WorkspaceSkillPaths.js';
import { assertAgentStatePathWritable } from '@/utils/AgentSystemPaths.js';
import { sanitizeLoneSurrogates } from '@/utils/UnicodeUtils.js';
import { AGENT_INTERNAL_DIRS, SEARCH_SKIP_DIRS, WORKSPACE_VISIBLE_DOT_DIRS } from '@/utils/IgnorePaths.js';
import { buildSkipGlobs, compareSearchPaths, searchContentsWithRipgrep } from '@/utils/RipgrepSearch.js';
import { resolveAgentStateRoot } from '@/utils/AgentSessionState.js';

/**
 * `.command/...` 与 `.evaluate/...` 是 Agent 可见的逻辑路径；会话 worker 中分别映射到
 * 该 session 的 command/evaluation 私有目录。非会话环境仍回落到工作区，保持既有行为。
 */
const AGENT_STATE_READ_ALIASES = [
    { logical: '.command', kind: 'command' },
    { logical: '.evaluate', kind: 'evaluation' },
] as const;

function normalizeAgentReadPath(unsafePath: string): string {
    return String(unsafePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveAgentReadPath(unsafePath: string, workspaceRoot: string): string {
    const normalized = normalizeAgentReadPath(unsafePath);
    const alias = AGENT_STATE_READ_ALIASES.find(
        (entry) => normalized === entry.logical || normalized.startsWith(`${entry.logical}/`),
    );
    if (alias) {
        return PathUtils.resolveReadPath(normalized, resolveAgentStateRoot(workspaceRoot, alias.kind));
    }
    return PathUtils.resolveReadPath(unsafePath, workspaceRoot);
}

/** 物理路径回写为 Agent 可见的逻辑路径，避免会话目录泄漏为 `../session/...`。 */
function resolveAgentReadRelativePath(fullPath: string, workspaceRoot: string): string {
    for (const alias of AGENT_STATE_READ_ALIASES) {
        const aliasRoot = path.join(resolveAgentStateRoot(workspaceRoot, alias.kind), alias.logical);
        const relative = PathUtils.getRelativePath(fullPath, aliasRoot);
        if (relative === '' || relative === '.') return alias.logical;
        if (!relative.startsWith('../') && relative !== '..' && !path.isAbsolute(relative)) {
            return path.posix.join(alias.logical, relative);
        }
    }
    return PathUtils.getRelativePath(fullPath, workspaceRoot);
}

const EDIT_PREVIEW_MAX_CHARS = 480;
const EDIT_PREVIEW_LINE_MAX_CHARS = 180;

/** 内容搜索按扩展名直接跳过的二进制类型（zip/png/ffmpeg 产物等） */
const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.apng', '.pdf',
    '.zip', '.gz', '.tar', '.7z', '.rar', '.jar', '.class', '.pyc',
    '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.glb',
    '.mp3', '.mp4', '.wav', '.webm', '.mov', '.avi', '.mkv',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.sqlite', '.duckdb', '.db',
]);

/** glob → RegExp：支持 `*`、`**`、`?`；不含 `/` 时按文件名匹配。 */
function globToRegExp(glob: string): RegExp | null {
    const trimmed = glob.trim().replace(/\\/g, '/');
    if (!trimmed) return null;
    const hasSlash = trimmed.includes('/');
    let source = '';
    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (ch === '*') {
            if (trimmed[i + 1] === '*') {
                source += '.*';
                i += 1;
                if (trimmed[i + 1] === '/') i += 1;
            } else {
                source += '[^/]*';
            }
        } else if (ch === '?') {
            source += '[^/]';
        } else if ('\\^$.|+()[]{}'.includes(ch)) {
            source += `\\${ch}`;
        } else {
            source += ch;
        }
    }
    try {
        return new RegExp(hasSlash ? `^${source}$` : `(?:^|/)${source}$`, 'i');
    } catch {
        return null;
    }
}

/**
 * Office 容器格式（zip + XML）。read_file 只能读出乱码，write_file 写入纯文本会
 * 直接破坏包结构，因此统一重定向到 office_* 工具（OfficeCLI 内核）。
 */
const OFFICE_CONTAINER_EXTENSIONS = new Set(['.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm']);
const isOfficeContainer = (filePath: string): boolean =>
    OFFICE_CONTAINER_EXTENSIONS.has(path.extname(filePath).toLowerCase());

const officeDocumentHint = (target: string): string =>
    `"${target}" 是 Office 容器文档。结构化读取用 office_read（mode=outline/text/element/issues），`
    + '新建/修改用 office_edit（create + operations / merge），校验用 office_validate；'
    + '面向大模型阅读或全文转 Markdown 用 document_to_markdown。';

const clipPreviewLine = (line: string): string => (
    line.length > EDIT_PREVIEW_LINE_MAX_CHARS
        ? `${line.slice(0, EDIT_PREVIEW_LINE_MAX_CHARS)}…`
        : line
);

/**
 * 编辑结果只回传变更范围与首尾少量上下文，避免把 newText 整段回显给模型。
 * 需要完整内容时由模型自行 read_file，节省每次编辑的 token。
 */
function buildCompactEditPreview(lines: string[], startIdx: number, endIdx: number) {
    const safeStart = Math.max(0, Math.min(startIdx, lines.length));
    const safeEnd = Math.max(safeStart, Math.min(endIdx, lines.length));
    const parts: string[] = [];

    if (safeStart > 0) parts.push(`${safeStart}: ${clipPreviewLine(lines[safeStart - 1])}`);
    if (safeStart < lines.length) parts.push(`${safeStart + 1}: ${clipPreviewLine(lines[safeStart])}`);

    const changedCount = safeEnd - safeStart;
    if (changedCount > 1) {
        const lastChanged = safeEnd - 1;
        parts.push(`... ${changedCount - 2} lines ...`);
        parts.push(`${lastChanged + 1}: ${clipPreviewLine(lines[lastChanged])}`);
    }
    if (safeEnd < lines.length) parts.push(`${safeEnd + 1}: ${clipPreviewLine(lines[safeEnd])}`);

    let preview = parts.join('\n');
    if (preview.length > EDIT_PREVIEW_MAX_CHARS) {
        preview = `${preview.slice(0, EDIT_PREVIEW_MAX_CHARS)}\n...`;
    }

    return {
        changedRange: `${safeStart + 1}-${Math.max(safeStart + 1, safeEnd)}`,
        preview,
    };
}

/** read_file 的规范分页参数（归一化后） */
export interface NormalizedReadArgs {
    startLine?: number;
    lineCount?: number;
    /** 命中并被接受的非规范参数名，用于在结果头里提示模型改用规范名 */
    aliases: string[];
}

/** 模型会把其他工具的分页参数名带过来，这里列全常见别名 */
const READ_ARG_ALIASES: Record<'startLine' | 'lineCount', readonly string[]> = {
    startLine: ['offset', 'start', 'from', 'start_line', 'startline'],
    lineCount: ['count', 'limit', 'lines', 'numlines', 'num_lines', 'line_count', 'linecount', 'take'],
};

function pickPositiveInt(value: unknown): number | undefined {
    const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof num !== 'number' || !Number.isFinite(num)) return undefined;
    const int = Math.floor(num);
    return int > 0 ? int : undefined;
}

/**
 * 归一 read_file 的参数别名。
 *
 * 旧实现直接忽略未知键：模型写 `count: 25` 时 `lineCount` 仍是 undefined，于是返回「从 startLine
 * 到文件末尾」的全部内容 —— 真实日志里一次 `{count:25, startLine:1068}` 的调用返回了 68,358 字符，
 * 模型以为只读了 25 行，尾部内容全部挤进后续每一轮上下文。这里把别名映射到规范参数，并把命中的
 * 别名回报给调用方写进结果头，让模型下次自己改过来。
 */
export function normalizeReadFileArgs(params: Record<string, unknown> | undefined | null): NormalizedReadArgs {
    const source = params && typeof params === 'object' ? params : {};
    const aliases: string[] = [];

    const resolve = (canonical: 'startLine' | 'lineCount'): number | undefined => {
        const direct = pickPositiveInt(source[canonical]);
        if (direct !== undefined) return direct;
        for (const alias of READ_ARG_ALIASES[canonical]) {
            const value = pickPositiveInt(source[alias]);
            if (value !== undefined) {
                aliases.push(`${alias}→${canonical}`);
                return value;
            }
        }
        return undefined;
    };

    const startLine = resolve('startLine');
    const lineCount = resolve('lineCount');
    return { startLine, lineCount, aliases };
}

export class FileTools {
    private static readonly LIST_FILES_MAX_DEPTH = 10;
    private static readonly LIST_FILES_MAX_ITEMS = 1200;
    /** 内容搜索的防御性上限：单文件 2MB、最多扫描 5000 个文件 */
    private static readonly SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
    private static readonly SEARCH_MAX_SCAN_FILES = 5000;
    /** 相同参数重复读取的去重窗口（同会话内），避免同一份正文反复占用上下文 */
    private static readonly REPEAT_READ_TTL_MS = 30 * 60_000;
    private static readonly REPEAT_READ_MAX_ENTRIES = 256;
    private static readonly recentReads = new Map<string, { hash: string; rangeHash: string; count: number; at: number }>();
    /**
     * Agent 内部运行目录（.memory/.tools/.llm* 等）：不参与 list_files / search_in_files 枚举。
     * `.evaluate` 不在其中——它只做写保护，评估报告必须可读可检索。
     */
    private static readonly AGENT_SYSTEM_DIR_NAMES = AGENT_INTERNAL_DIRS;
    /** 文件树中允许展示的点目录（与文件/搜索工具白名单共用）。 */
    private static readonly DIRECTORY_TREE_VISIBLE_DOT_DIR_NAMES = WORKSPACE_VISIBLE_DOT_DIRS;

    private static isAgentSystemDirPath(relativePath: string): boolean {
        const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!normalized || normalized === '.') return false;
        const segments = normalized.split('/');
        return segments.some((seg) => FileTools.AGENT_SYSTEM_DIR_NAMES.has(seg));
    }

    /**
     * 写操作前的系统状态目录守卫：`.evaluate/` 与 `.memory/` 只允许系统服务写入。
     * 评估报告只保留最近一次且仅由用户「清空历史会话」清除，任何 Agent 工具都不得改写或删除。
     */
    private static assertSystemStateWritable(fullPath: string, workspaceRoot: string, action: string): void {
        assertAgentStatePathWritable(PathUtils.getRelativePath(fullPath, workspaceRoot), action);
    }

    private static isDirectoryTreeImportantPath(relativePath: string): boolean {
        const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
        return normalized === '.rules' || normalized.startsWith('.rules/')
            || normalized === '.lingma/rules' || normalized.startsWith('.lingma/rules/')
            // 任务资产目录：文件本身也要出现在目录树里，便于模型直接定位
            || normalized === '.workflow' || normalized.startsWith('.workflow/')
            || normalized === '.command' || normalized.startsWith('.command/')
            || normalized === '.evaluate' || normalized.startsWith('.evaluate/')
            || isWorkspaceSkillPath(normalized);
    }

    /**
     * 获取文件 MD5 (Agent 校验使用)
     * 所有输入统一进入 resolvePath 进行绝对路径强制转化
     */
    static async getFileMd5(workspaceRoot: string, unsafePath: string): Promise<string> {
        try {
            const fullPath = resolveAgentReadPath(unsafePath, workspaceRoot);
            const content = await fs.readFile(fullPath);
            return crypto.createHash('md5').update(content).digest('hex');
        } catch (e) {
            return '';
        }
    }

    /**
     * Agent 受控目录扫描（递归深度必填，防止信息爆炸）
     */
    static async listFiles(workspaceRoot: string, unsafePath: string = '.', depth?: number) {
        if (!Number.isInteger(depth)) {
            return {
                status: 'error',
                error: 'DEPTH_REQUIRED',
                message: '参数 depth 为必填整数，范围 1-10。'
            };
        }

        const maxDepth = Number(depth);
        if (maxDepth < 1 || maxDepth > FileTools.LIST_FILES_MAX_DEPTH) {
            return {
                status: 'error',
                error: 'DEPTH_OUT_OF_RANGE',
                message: `参数 depth 超出范围：${maxDepth}。允许范围为 1-${FileTools.LIST_FILES_MAX_DEPTH}。`
            };
        }

        let fullPath: string;
        try {
            fullPath = resolveAgentReadPath(unsafePath, workspaceRoot);
        } catch (e: any) {
            return { status: 'error', error: 'PATH_SECURITY_VIOLATION', dirPath: unsafePath,
                message: `路径 "${unsafePath}" 非法或无法解析。` };
        }

        let dirStat: import('fs').Stats;
        try {
            dirStat = await fs.stat(fullPath);
        } catch (e: any) {
            if (e.code === 'ENOENT') {
                return { status: 'error', error: 'DIR_NOT_FOUND', dirPath: unsafePath,
                    message: `目录不存在："${unsafePath}"，请先通过 list_files 确认父路径后重试。` };
            }
            if (e.code === 'ENOTDIR') {
                return { status: 'error', error: 'NOT_A_DIRECTORY', dirPath: unsafePath,
                    message: `"${unsafePath}" 是文件，不是目录。请使用 read_file 读取其内容。` };
            }
            return { status: 'error', error: 'LIST_ERROR', dirPath: unsafePath, message: e.message };
        }

        if (!dirStat.isDirectory()) {
            return {
                status: 'error',
                error: 'NOT_A_DIRECTORY',
                dirPath: unsafePath,
                message: `"${unsafePath}" 是文件，不是目录。请使用 read_file 读取其内容。`
            };
        }

        const baseRelativePath = resolveAgentReadRelativePath(fullPath, workspaceRoot);
        if (FileTools.isAgentSystemDirPath(baseRelativePath)) {
            return {
                status: 'success',
                path: unsafePath,
                depth: maxDepth,
                count: 0,
                truncated: false,
                tree: '',
            };
        }

        const treeLines: string[] = [];
        const ignoredSystemDirs = new Set<string>();
        let truncated = false;

        const walk = async (currentPath: string, currentDepth: number): Promise<void> => {
            if (truncated) return;

            let entries: import('fs').Dirent[];
            try {
                entries = await fs.readdir(currentPath, { withFileTypes: true }) as import('fs').Dirent[];
            } catch {
                return;
            }

            entries.sort((left, right) =>
                compareFileSystemEntries(
                    left.name,
                    left.isDirectory(),
                    right.name,
                    right.isDirectory(),
                ),
            );

            for (const entry of entries) {
                if (truncated) break;

                const entryPath = path.join(currentPath, entry.name);
                const relativePath = resolveAgentReadRelativePath(entryPath, workspaceRoot);

                if (entry.isDirectory() && FileTools.isAgentSystemDirPath(relativePath)) {
                    ignoredSystemDirs.add(relativePath);
                    continue;
                }

                const depthFromBase = currentDepth + 1;
                const isDirectory = entry.isDirectory();

                // 紧凑格式：目录以 / 结尾，文件直接写路径
                treeLines.push(isDirectory ? relativePath + '/' : relativePath);

                if (treeLines.length >= FileTools.LIST_FILES_MAX_ITEMS) {
                    truncated = true;
                    break;
                }

                // depth=1 仅遍历当前目录下一层；depth=N 则最多展开 N 层。
                if (isDirectory && depthFromBase < maxDepth) {
                    await walk(entryPath, depthFromBase);
                }
            }
        };

        await walk(fullPath, 0);

        return {
            status: 'success',
            path: unsafePath,
            depth: maxDepth,
            count: treeLines.length,
            truncated,
            ...(ignoredSystemDirs.size > 0 ? { ignoredDirs: Array.from(ignoredSystemDirs).sort() } : {}),
            tree: treeLines.join('\n'),
        };
    }

    /**
     * 构建目录树结构 (用于 System Prompt 注入)
     * 限制深度和文件数量，防止 Prompt 过长
     */
static async getDirectoryTree(workspaceRoot: string, maxDepth: number = 3): Promise<string> {
        // 目录树会整段注入 System Prompt：没有条目上限时，大仓库（build/vendor/.next 等未忽略目录）
        // 会产出数万行，直接把上下文挤爆。这里与 list_files 的 1200 上限对齐取 800。
        const maxItems = 800;
        let emittedItems = 0;
        let truncated = false;

        const buildTree = async (currentPath: string, depth: number): Promise<string[]> => {
            // 当 maxDepth=0（仅首层）时，必须禁用任何深度穿透，避免额外 IO 与 Prompt 抖动。
            const allowImportantDirDepthBypass = maxDepth > 0;
            // 对 workspace skills、.rules 与任务资产目录放宽最大深度限制，确保关键文件能暴露。
            const currentRelativePath = PathUtils.getRelativePath(currentPath, workspaceRoot);
            const isImportantDir = allowImportantDirDepthBypass && FileTools.isDirectoryTreeImportantPath(currentRelativePath);
            if (depth > maxDepth && !isImportantDir) return [];
            if (truncated) return [];

            try {

                const entries = await fs.readdir(currentPath, { withFileTypes: true });
                const lines: string[] = [];

                entries.sort((left, right) =>
                    compareFileSystemEntries(
                        left.name,
                        left.isDirectory(),
                        right.name,
                        right.isDirectory(),
                    ),
                );
                
                // 过滤掉一些依赖库目录，减少不必要的 IO 和数据处理
                const ignoreList = ['node_modules', 'dist', '__pycache__'];
                
                for (const entry of entries) {
                    if (truncated) break;
                    if (ignoreList.includes(entry.name)) continue;

                    // 点目录只展示工作区白名单（.workflow/.rules/.command/.evaluate/.skills/.temp 等）；
                    // 其余点目录（.git/.memory/.llm* 等）仍隐藏，避免污染 Prompt。
                    if (entry.name.startsWith('.') && !FileTools.DIRECTORY_TREE_VISIBLE_DOT_DIR_NAMES.has(entry.name)) continue;
                    
                    const indent = '  '.repeat(depth);
                    if (entry.isDirectory()) {
                        lines.push(`${indent}📁 ${entry.name}/`);
                        emittedItems += 1;
                        if (emittedItems >= maxItems) { truncated = true; break; }
                        const subTree = await buildTree(path.join(currentPath, entry.name), depth + 1);
                        lines.push(...subTree);
                    } else {
                        // 重要目录（skills/.rules/.workflow/.command/.evaluate）的文件也展示；
                        // 普通目录仍只展示目录，减少超大项目下的 IO 与 context 过载
                        if (FileTools.isDirectoryTreeImportantPath(currentRelativePath)) {
                            lines.push(`${indent}📄 ${entry.name}`);
                            emittedItems += 1;
                            if (emittedItems >= maxItems) { truncated = true; break; }
                        } else {
                            // 普通目录依然可以忽略文件，以减少超大项目下的 IO 和 context 过载
                        }
                    }
                }
                return lines;
            } catch (e) {
                return [];
            }
        };

        const treeLines = await buildTree(workspaceRoot, 0);
        if (treeLines.length === 0) return " (Empty or access denied)";
        const joined = treeLines.join('\n');
        return truncated
            ? `${joined}\n... [目录树已截断：条目超过 ${maxItems}，请用 list_files 查看具体子目录]`
            : joined;
    }

    /** 记录/更新重复读取签名（超过上限时清理最旧条目）。 */
    private static rememberRead(signature: string, hash: string, rangeHash: string, count: number, at: number): void {
        if (FileTools.recentReads.size >= FileTools.REPEAT_READ_MAX_ENTRIES && !FileTools.recentReads.has(signature)) {
            const oldest = Array.from(FileTools.recentReads.entries())
                .sort((a, b) => a[1].at - b[1].at)[0];
            if (oldest) FileTools.recentReads.delete(oldest[0]);
        }
        FileTools.recentReads.set(signature, { hash, rangeHash, count, at });
    }

    /**
     * 按 UTF-8 字节预算截断，且不切断多字节字符。
     *
     * 旧实现把 `maxContentBytes`（字节）直接当成字符数比较：含中文时 200KB 预算实际会放到
     * 约 200K 字符 ≈ 600KB 字节，配置项名与真实行为不一致。
     */
    private static truncateToUtf8Budget(text: string, maxBytes: number): { text: string; truncated: boolean } {
        const buf = Buffer.from(text, 'utf8');
        if (buf.length <= maxBytes) return { text, truncated: false };
        let end = maxBytes;
        // 回退到多字节字符的起始字节（UTF-8 续字节形如 10xxxxxx）
        while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
        return { text: buf.toString('utf8', 0, end), truncated: true };
    }

    /**
     * Agent 受控文件读取 (按行读取，单次上限 1000 行)
     * 相关限制统一由 config.readFile 控制，避免工具描述与实际行为漂移。
     */
    static async readFile(
        workspaceRoot: string,
        unsafePath: string,
        startLine: number = 1,
        lineCount?: number,
        force: boolean = false,
        encodingOverride?: string,
        /** 读取者（会话）标识：重复读取去重只在同一会话内生效，避免跨会话吞掉别人的首次读取内容。 */
        readerKey?: string,
    ) {
        let fullPath: string;
        try {
            fullPath = resolveAgentReadPath(unsafePath, workspaceRoot);
        } catch (e: any) {
            return { status: 'error', error: 'PATH_SECURITY_VIOLATION',
                message: `路径 "${unsafePath}" 非法或无法解析。` };
        }

        try {
            const readFileConfig = globalConfig.readFile;

            if (isOfficeContainer(fullPath)) {
                return {
                    status: 'error',
                    error: 'OFFICE_DOCUMENT',
                    message: officeDocumentHint(unsafePath) + '（read_file 读 Office 二进制只会得到乱码）',
                };
            }

            // 整文件体积守卫：仅在用户未指定分段参数时生效
            // 当用户显式传入 startLine 或 lineCount 时，说明已在进行分段读取，
            // 跳过整体文件体积检查（后续仍有行数上限 + 内容大小上限作为安全兜底）
            const isSegmentedRead = startLine > 1 || lineCount !== undefined;
            const stats = await fs.stat(fullPath);
            const MAX_SIZE = readFileConfig.maxFileSizeBytes;
            const MAX_LINE_COUNT_BYTES = 10 * 1024 * 1024;
            if (!isSegmentedRead && stats.size > MAX_SIZE) {
                // 尝试获取总行数，方便 LLM 规划分段读取的 startLine/lineCount（大文件限 10MB 防止 OOM）
                let fileTotalLines: number | null = null;
                if (stats.size <= MAX_LINE_COUNT_BYTES) {
                    try {
                        const rawBuf = await fs.readFile(fullPath);
                        const { content: rawText } = FileIO.decodeBuffer(rawBuf, encodingOverride);
                        fileTotalLines = rawText.split(/\r?\n|\r|\u2028|\u2029/).length;
                    } catch {}
                }
                return {
                    status: 'error',
                    error: 'FILE_TOO_LARGE',
                    totalLines: fileTotalLines,
                    message: `文件大小为 ${(stats.size / 1024).toFixed(1)}KB，超过 ${(MAX_SIZE / 1024).toFixed(0)}KB 上限。请使用 read_file 配合 startLine 和 lineCount 参数分段读取（总行数：${fileTotalLines ?? '未知，文件过大'}）。`
                };
            }
            const MAX_SEGMENTED_READ_BYTES = 50 * 1024 * 1024;
            if (stats.size > MAX_SEGMENTED_READ_BYTES) {
                return {
                    status: 'error',
                    error: 'FILE_TOO_LARGE',
                    message: `文件大小为 ${(stats.size / 1024 / 1024).toFixed(1)}MB，超过分段读取物理上限 (50MB)，请改用 read_file_by_byte 按字节读取。`
                };
            }

            const rawBuffer = await fs.readFile(fullPath);
            FileIO.checkBinaryHeader(rawBuffer);

            const { content: rawContent, encoding: fileEncoding } = FileIO.decodeBuffer(rawBuffer, encodingOverride);

            // 兼容处理不同换行符，包含 Unicode 行分隔符 \u2028/\u2029
            const lines = rawContent.split(/\r?\n|\r|\u2028|\u2029/);
            const totalLines = lines.length;

            const startIdx = Math.max(0, startLine - 1);

            // startLine 超过文件末尾：明确报错，避免 LLM 收到空 content 产生歧义
            if (startIdx >= totalLines && totalLines > 0) {
                return {
                    status: 'error',
                    error: 'START_LINE_OUT_OF_RANGE',
                    totalLines,
                    message: `startLine(${startLine}) 超过文件总行数(${totalLines})，请检查参数后重试。`
                };
            }

            const maxAllowed = readFileConfig.maxLines;
            const requestedCount = lineCount !== undefined ? lineCount : (totalLines - startIdx);
            const actualCount = Math.min(requestedCount, maxAllowed);

            const MAX_BYTES = readFileConfig.maxContentBytes;

            const selectedLines = lines.slice(startIdx, startIdx + actualCount);
            // 每行前缀行号（右对齐到总行数宽度），格式：" 27: code..."
            // 方便 LLM 直接用行号定位，无需自行计数
            const lineNumWidth = String(totalLines).length;
            let content = selectedLines
                .map((l, i) => `${String(startIdx + i + 1).padStart(lineNumWidth)}: ${l}`)
                .join('\n');

            let truncated = false;
            const clipped = FileTools.truncateToUtf8Budget(content, MAX_BYTES);
            if (clipped.truncated) {
                const LONG_LINE_THRESHOLD = readFileConfig.longLineThreshold;
                const hasLongLine = selectedLines.some(l => l.length > LONG_LINE_THRESHOLD);
                // 截断到行边界，避免把行号前缀或一行代码劈成两半
                const lastNewline = clipped.text.lastIndexOf('\n');
                const truncMsg = hasLongLine
                    ? `\n--- [截断：存在单行超过 ${LONG_LINE_THRESHOLD} 字符的超长行，后续内容请改用 read_file_by_byte 按字节读取] ---`
                    : `\n--- [截断：内容超过 ${Math.round(MAX_BYTES / 1024)}KB 上限，请使用 read_file 配合 startLine 参数继续读取后续内容] ---`;
                content = (lastNewline > 0 ? clipped.text.substring(0, lastNewline) : clipped.text) + truncMsg;
                truncated = true;
            }

            const range = {
                startLine: startIdx + 1,
                endLine: startIdx + selectedLines.length,
                totalLines,
                truncated,
                hasMore: (startIdx + selectedLines.length) < totalLines,
            };
            const signature = `${readerKey ?? ''}\u0000${fullPath}\u0000${startLine}\u0000${lineCount ?? 'all'}\u0000${encodingOverride ?? ''}`;
            // hash = 整篇内容（判断「文件整体是否变化」），rangeHash = 本次返回区间（去重判定）
            const digest = crypto.createHash('sha256').update(rawContent).digest('hex').slice(0, 12);
            const rangeDigest = crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
            const previous = FileTools.recentReads.get(signature);
            const now = Date.now();
            if (!force && previous && previous.rangeHash === rangeDigest && now - previous.at < FileTools.REPEAT_READ_TTL_MS) {
                FileTools.rememberRead(signature, digest, rangeDigest, previous.count + 1, now);
                const unchanged = previous.hash === digest;
                return {
                    content: unchanged
                        ? `[重复读取已省略] 本会话第 ${previous.count + 1} 次以相同参数读取同一范围，内容未变化（sha256:${rangeDigest}，${range.startLine}-${range.endLine}/${range.totalLines} 行）。`
                            + `\n需要正文时再调用一次并传 force:true，或换用不同的 startLine/lineCount 只取需要的片段。`
                        : `[重复读取已省略] ${range.startLine}-${range.endLine} 行未变，但文件其他位置已更新（当前共 ${range.totalLines} 行）。`
                            + `\n只看这段不用重读；需要最新全文时传 startLine=1，或对改动段落单独读取（force:true 可强制返回正文）。`,
                    deduplicated: true,
                    encoding: fileEncoding,
                    ...range,
                };
            }
            FileTools.rememberRead(signature, digest, rangeDigest, 1, now);
            return {
                content,
                encoding: fileEncoding,
                ...range,
            };
        } catch (err: any) {
            if (err.code === 'ENOENT') {
                return { status: 'error', error: 'FILE_NOT_FOUND',
                    message: `文件不存在："${unsafePath}"，请先通过 list_files 确认路径后重试。` };
            }
            if (err.code === 'EACCES' || err.code === 'EPERM') {
                return { status: 'error', error: 'PERMISSION_DENIED',
                    message: `无法读取 "${unsafePath}"：权限不足。` };
            }
            if (err.message === 'Binary file detection.') {
                return { status: 'error', error: 'BINARY_FILE_DETECTED',
                    message: `文件 "${unsafePath}" 是二进制文件，请改用 read_file_by_byte 按字节读取。` };
            }
            return { status: 'error', error: 'READ_ERROR', message: err.message };
        }
    }

    /**
     * Agent 字节维度文件读取 - 用于应对单行超长或二进制结构探测。
     * 仅在 readFile 因为单行过长被截断时，或需要精确字节对齐时使用。
     */
    static async readFileByByte(workspaceRoot: string, unsafePath: string, offset: number = 0, length: number = 2500) {
        const normalizedOffset = Number.isFinite(offset) ? Math.floor(offset) : NaN;
        const normalizedLength = Number.isFinite(length) ? Math.floor(length) : NaN;
        if (!Number.isInteger(normalizedOffset) || normalizedOffset < 0) {
            return { status: 'error', error: 'RANGE_INVALID',
                message: `offset(${offset}) 必须是从 0 开始的非负整数。` };
        }
        if (!Number.isInteger(normalizedLength) || normalizedLength < 1) {
            return { status: 'error', error: 'RANGE_INVALID',
                message: `length(${length}) 必须是 >= 1 的整数（单次最多 2560 字节）。` };
        }

        let fullPath: string;
        try {
            fullPath = resolveAgentReadPath(unsafePath, workspaceRoot);
        } catch {
            return { status: 'error', error: 'PATH_SECURITY_VIOLATION',
                message: `路径 "${unsafePath}" 非法或无法解析。` };
        }

        let handle: import('fs/promises').FileHandle;
        try {
            handle = await fs.open(fullPath, 'r');
        } catch (err: any) {
            if (err?.code === 'ENOENT') {
                return { status: 'error', error: 'FILE_NOT_FOUND',
                    message: `文件不存在："${unsafePath}"，请先通过 list_files 确认路径后重试。` };
            }
            if (err?.code === 'EACCES' || err?.code === 'EPERM') {
                return { status: 'error', error: 'PERMISSION_DENIED',
                    message: `无法读取 "${unsafePath}"：权限不足。` };
            }
            return { status: 'error', error: 'READ_ERROR', message: err?.message ?? String(err) };
        }
        try {
            const { size } = await handle.stat();
            const rawBuf = Buffer.alloc(Math.min(normalizedLength, 2560)); // 最大允许一次读 2.5KB
            const { bytesRead } = await handle.read(rawBuf, 0, rawBuf.length, normalizedOffset);
            const sliced = rawBuf.slice(0, bytesRead);

            // 接入动态编解码，避免 GBK 等本地化编码超长行读取乱码
            const { content } = FileIO.decodeBuffer(sliced);
            // 检测字节边界截断导致的替换符，提示 Agent 调整 offset
            const hasBoundaryIssue = content.includes('\uFFFD');

            return {
                content,
                offset: normalizedOffset,
                bytesRead,
                totalSize: size,
                hasMore: (normalizedOffset + bytesRead) < size,
                boundaryWarning: hasBoundaryIssue
                    ? '首/末字节可能处于多字节字符边界，请调整 offset 以对齐字符边界后重试。'
                    : undefined
            };
        } finally {
            await handle.close();
        }
    }

    /**
    * Agent 全量文件写入 - 用于 write_file
     */
    static async writeFile(workspaceRoot: string, unsafePath: string, content: string, encodingOverride?: string) {
        let fullPath: string;
        try {
            fullPath = PathUtils.resolveWritePath(unsafePath, workspaceRoot);
        } catch (e: any) {
            return { status: 'error', error: 'PATH_SECURITY_VIOLATION',
                message: `路径 "${unsafePath}" 超出工作区边界，禁止写入。` };
        }

        FileTools.assertSystemStateWritable(fullPath, workspaceRoot, 'write_file');

        if (isOfficeContainer(fullPath)) {
            return {
                status: 'error',
                error: 'OFFICE_DOCUMENT_WRITE_REJECTED',
                message: officeDocumentHint(unsafePath) + '（write_file 写纯文本会生成损坏的 Office 文件）',
            };
        }
        // 孤立 UTF-16 代理码元无法编码成合法文本：先修复再落盘，
        // 避免文件与工具回显（contextSnapshot）不一致，或污染模型的后续请求。
        content = sanitizeLoneSurrogates(content);
        // 写入体积守卫：防止超大内容经 GBK roundtrip 校验产生 20 倍内存放大
        const MAX_WRITE_CHARS = 5 * 1024 * 1024; // 5M 字符，与读取侧 5MB 字节上限对齐
        if (content.length > MAX_WRITE_CHARS) {
            return { status: 'error', error: 'CONTENT_TOO_LARGE',
                message: `写入内容长度 ${(content.length / 1024 / 1024).toFixed(1)}M 字符超过 5M 上限，请拆分后分段写入。` };
        }

        // null 字节守卫：写入含 \u0000 的内容后读取会被 checkBinaryHeader 永久拦截
        if (content.includes('\u0000')) {
            return { status: 'error', error: 'NULL_BYTE_IN_CONTENT',
                message: '写入内容含 null 字节（\\u0000），写入后文件将无法通过二进制检测，操作已拒绝。' };
        }

        let finalContent = content;
        let targetEncoding = 'utf-8';
        let isCRLF = false;

        // 全量读取现有文件做编码检测，与 patchFileByLines 精度完全对齐
        // 文件 ≤5MB 时用 decodeBuffer 全量检测；>5MB 回退到 64KB 采样（精度有限但可接受）
        // 注意：读取现有文件真到写入之间存在竞态窗口，并发写入同一文件时可能用旧编码写回
        // 这是文件系统层面的固有局限，单用户单文件操作场景不受影响
        try {
            const existStats = await fs.stat(fullPath);
            const MAX_DETECT_SIZE = 5 * 1024 * 1024;
            if (existStats.size > 0 && existStats.size <= MAX_DETECT_SIZE) {
const rawBuffer = await fs.readFile(fullPath);
                const { encoding: detectedEncoding, content: rawContent } = FileIO.decodeBuffer(rawBuffer);
                targetEncoding = detectedEncoding;
                // 多数投票法：与 patchFileByLines 保持完全一致的 EOL 检测策略
                const crlfCount = (rawContent.match(/\r\n/g) || []).length;
                const lfOnlyCount = (rawContent.match(/(?<!\r)\n/g) || []).length;
                isCRLF = crlfCount > 0 && crlfCount >= lfOnlyCount;
            } else if (existStats.size > MAX_DETECT_SIZE) {
                // 超大现有文件无法全量读取，回退到 64KB 头部采样
                const profile = await FileIO.detectFileProfile(fullPath);
                targetEncoding = profile.encoding;
                isCRLF = profile.isCRLF;
            }
            // size === 0：空文件，保持默认 utf-8/LF
        } catch {
            // 文件不存在（新建）：使用调用方指定的编码，否则默认 utf-8/LF
            if (encodingOverride && FileIO.encodingExists(encodingOverride)) {
                targetEncoding = encodingOverride;
            }
        }

        if (isCRLF) {
            // 三步法：先折叠 \r\n→\n，再将裸 \r→\n，最后统一注入 \r\n
            // 避免裸 \r 被直接剥掉导致两段代码静默合并为一行
            finalContent = finalContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
        } else {
            // LF 文件：清洗 Agent 输入中可能混入的 \r（\r\n → \n，裸 \r → \n）
            // 先替换 \r\n 避免被拆成 \n\n，再替换残余裸 \r
            finalContent = finalContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        }

        // 使用 FileIO 进行原子级持久化写入，通过动态编解码打包
        try {
            const finalBuffer = FileIO.encodeString(finalContent, targetEncoding);
            await FileIO.writeFile(unsafePath, workspaceRoot, finalBuffer);
        } catch (err: any) {
            if (err.message?.startsWith('[ENCODING_LOSS]')) {
                return { status: 'error', error: 'ENCODING_LOSS', message: err.message };
            }
            if (err.code === 'ENOSPC') {
                return { status: 'error', error: 'DISK_FULL',
                    message: `磁盘空间不足，无法写入 "${unsafePath}"，请清理磁盘后重试。` };
            }
            if (err.code === 'EACCES' || err.code === 'EPERM') {
                return { status: 'error', error: 'PERMISSION_DENIED',
                    message: `无法写入 "${unsafePath}"：权限不足。` };
            }
            return { status: 'error', error: 'WRITE_ERROR', message: err.message };
        }
        return { status: 'success' };
    }

    /**
    * Agent 行级精修写入 - 底层引擎（供 insert_in_file 操作复用）
     * 支持在特定行插入、替换或删除代码的极高稳健性操作
     */
    static async patchFileByLines(workspaceRoot: string, unsafePath: string, content: string, startLine: number, lineCount: number = 0, encodingOverride?: string) {
        // 模型输出被截断时可能带孤立代理码元；先修复，保证写入内容与
        // contextSnapshot（回传给模型的工具结果）都是合法 Unicode。
        content = sanitizeLoneSurrogates(content);
        const fullPath = PathUtils.resolveWritePath(unsafePath, workspaceRoot);
        FileTools.assertSystemStateWritable(fullPath, workspaceRoot, 'file_patch');
        
        try {
            if (!Number.isInteger(startLine) || startLine < 1) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'START_LINE_INVALID',
                    message: `startLine(${startLine}) 必须是 >= 1 的整数。`
                };
            }
            if (!Number.isInteger(lineCount) || lineCount < 0) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'LINECOUNT_INVALID',
                    message: `lineCount(${lineCount}) 必须是 >= 0 的整数；0 表示纯插入。`
                };
            }

let wasNewFile = false;
            try {
                await fs.access(fullPath);
            } catch {
                wasNewFile = true;
            }

            // 先校验再落盘：新建文件不在校验前预创建，避免校验失败在磁盘上留下 0 字节半成品。
            const stats = wasNewFile ? { size: 0 } : await fs.stat(fullPath);
            const MAX_UI_READ_SIZE = 5 * 1024 * 1024; // 5MB
            if (stats.size > MAX_UI_READ_SIZE) {
                return { 
                    status: 'error', 
                    path: unsafePath, 
                    error: 'FILE_TOO_LARGE',
                    message: `文件大小超限 (${(stats.size / 1024 / 1024).toFixed(1)}MB > 5MB)，拒绝行级精修。` 
                };
            }

const rawBuffer = wasNewFile ? Buffer.alloc(0) : await fs.readFile(fullPath);

            try {
                FileIO.checkBinaryHeader(rawBuffer);
            } catch (e) {
                return { 
                    status: 'error', 
                    path: unsafePath, 
                    error: 'BINARY_FILE_DETECTED',
                    message: isOfficeContainer(fullPath)
                        ? officeDocumentHint(unsafePath) + '（文本编辑工具会破坏 Office 容器）'
                        : '拒绝执行：检测到目标文件可能是二进制文件，禁止精修操作。' 
                };
            }

            // null 字节守卫：写入含 \u0000 的内容后读取会被 checkBinaryHeader 永久拦截
            if (content.includes('\u0000')) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'NULL_BYTE_IN_CONTENT',
                    message: '写入内容含 null 字节（\\u0000），写入后文件将无法通过二进制检测，操作已拒绝。'
                };
            }

            // 写入体积守卫：防止超大 content 经 GBK roundtrip 校验产生内存放大（与 writeFile 对齐）
            const MAX_PATCH_CHARS = 5 * 1024 * 1024; // 5M 字符
            if (content.length > MAX_PATCH_CHARS) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'CONTENT_TOO_LARGE',
                    message: `写入内容长度 ${(content.length / 1024 / 1024).toFixed(1)}M 字符超过 5M 上限，请拆分后分段写入。`
                };
            }

            // 智能解码处理并捕获原文件的实际编码
            const { content: rawContent, encoding: detectedEncoding } = FileIO.decodeBuffer(rawBuffer);
            // 新建文件：空 Buffer 会被检测为 utf-8，若调用方指定了 encodingOverride 则优先使用
            const encoding = (wasNewFile && encodingOverride && FileIO.encodingExists(encodingOverride))
                ? encodingOverride
                : detectedEncoding;
            
            // 多数投票法：统计行尾 \r\n 与纯 \n 的数量，以多数决定 EOL 风格
            // 避免代码中字符串字面量含 \r\n 导致误判整个文件为 CRLF 风格
            const crlfCount = (rawContent.match(/\r\n/g) || []).length;
            const lfOnlyCount = (rawContent.match(/(?<!\r)\n/g) || []).length;
            const isCRLF = crlfCount > 0 && crlfCount >= lfOnlyCount;
            const eol = isCRLF ? '\r\n' : '\n';
            
            // 扩展行拆分正则，支持 Unicode 行分隔符 \u2028/\u2029
            let lines = rawContent.length > 0 ? rawContent.split(/\r?\n|\r|\u2028|\u2029/) : [];
            const totalLinesBeforeOp = lines.length;

            // startLine 合法性校验：必须 >= 1；允许等于 totalLines+1（在末尾追加）
            if (startLine < 1) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'START_LINE_INVALID',
                    message: `startLine(${startLine}) 必须 >= 1。当前文件共 ${totalLinesBeforeOp} 行。`
                };
            }
            if (startLine > totalLinesBeforeOp + 1) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'START_LINE_OUT_OF_RANGE',
                    totalLines: totalLinesBeforeOp,
                    message: `startLine(${startLine}) 超过文件末尾+1(${totalLinesBeforeOp + 1})。` +
                        `当前文件共 ${totalLinesBeforeOp} 行，startLine 最大为 ${totalLinesBeforeOp + 1}（末尾追加）。`
                };
            }

            const startIdx = startLine - 1;
            const delCount = lineCount;
            
            // 贪婪剥离尾部所有换行符（\r\n、\n、裸\r、\u2028、\u2029），与行拆分正则覆盖范围保持一致
            const safeContent = content.replace(/(\r?\n|\r|\u2028|\u2029)+$/, '');
            const newLines = safeContent.length > 0 ? safeContent.split(/\r?\n|\r|\u2028|\u2029/) : [];

            // 越界守卫：防止 lineCount 远大于实际剩余行数时静默截断文件后半段
            // 典型误用：LLM 把文件总行数当作 lineCount 传入，导致从 startLine 起的所有内容被删除
            const remainingLines = Math.max(0, lines.length - startIdx);
            if (delCount > remainingLines + 50) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'LINECOUNT_OUT_OF_RANGE',
                    message: `lineCount(${delCount}) 远大于从第 ${startLine} 行起的剩余行数(${remainingLines})。` +
                        `请检查：lineCount 是"要删除的行数"而非文件总行数。` +
                        `当前文件共 ${lines.length} 行，从第 ${startLine} 行起最多可删除 ${remainingLines} 行。`
                };
            }

            lines.splice(startIdx, delCount, ...newLines);
            const finalContent = lines.join(eol);

            // 复用底层原子化写出，按原解析的编码重新封入二进制形式
            const finalBuffer = FileIO.encodeString(finalContent, encoding);
            await FileIO.writeFile(unsafePath, workspaceRoot, finalBuffer);

            const { changedRange, preview } = buildCompactEditPreview(
                lines,
                startIdx,
                startIdx + newLines.length,
            );

            return {
                status: 'success',
                newTotalLines: lines.length,
                changedRange,
                preview,
            };
        } catch (err: any) {
            console.error(`[FileTools] Patch Error: ${err.message}`);
            if (err.message?.startsWith('[ENCODING_LOSS]')) {
                return { status: 'error', path: unsafePath, error: 'ENCODING_LOSS', message: err.message };
            }
            return { status: 'error', path: unsafePath, message: err.message };
        }
    }

    /**
     * Agent 文本级精准替换 - 用于 replace_in_file 操作
     *
     * 行业最佳实践：基于 oldText 全文精准匹配后替换，消除行号/行范围幻觉风险。
     * - oldText 必须与文件中的原文完全一致（含空白、缩进、换行）
     * - 若 oldText 在文件中出现多次，返回歧义错误并列出各次出现位置的行号
     * - newText 为空字符串时等价于删除 oldText
     */
    static async editFileByReplace(
        workspaceRoot: string,
        unsafePath: string,
        oldText: string,
        newText: string
    ) {
        oldText = sanitizeLoneSurrogates(oldText);
        newText = sanitizeLoneSurrogates(newText);
        const fullPath = PathUtils.resolveWritePath(unsafePath, workspaceRoot);
        FileTools.assertSystemStateWritable(fullPath, workspaceRoot, 'replace_in_file');

        try {
            // 文件必须存在
            try {
                await fs.access(fullPath);
            } catch {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'FILE_NOT_FOUND',
                    message: `文件不存在，无法执行替换操作。新建文件请使用 write_file。`
                };
            }

            const stats = await fs.stat(fullPath);
            const MAX_SIZE = 5 * 1024 * 1024; // 5MB
            if (stats.size > MAX_SIZE) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'FILE_TOO_LARGE',
                    message: `文件大小超限 (${(stats.size / 1024 / 1024).toFixed(1)}MB > 5MB)，拒绝编辑。`
                };
            }

            const rawBuffer = await fs.readFile(fullPath);

            try {
                FileIO.checkBinaryHeader(rawBuffer);
            } catch {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'BINARY_FILE_DETECTED',
                    message: isOfficeContainer(fullPath)
                        ? officeDocumentHint(unsafePath) + '（文本编辑工具会破坏 Office 容器）'
                        : '拒绝执行：检测到目标文件可能是二进制文件。'
                };
            }

            // null 字节守卫
            if (oldText.includes('\u0000') || newText.includes('\u0000')) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'NULL_BYTE_IN_CONTENT',
                    message: 'oldText 或 newText 含 null 字节（\\u0000），操作已拒绝。'
                };
            }

            // oldText 不能为空
            if (!oldText) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'OLD_TEXT_EMPTY',
                    message: 'oldText 不能为空。若要插入内容请使用 action: "insert"。若要删除内容请使用 replace 并传入要删除的原文和空 newText。'
                };
            }

            const { content: rawContent, encoding: detectedEncoding } = FileIO.decodeBuffer(rawBuffer);
            const encoding = detectedEncoding;

            // 写入体积守卫
            const MAX_PATCH_CHARS = 5 * 1024 * 1024;
            if (newText.length > MAX_PATCH_CHARS) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'CONTENT_TOO_LARGE',
                    message: `newText 长度 ${(newText.length / 1024 / 1024).toFixed(1)}M 字符超过 5M 上限。`
                };
            }

            // 归一化文本匹配：屏蔽换行符（CRLF vs LF）差异，使 LLM 对底层换行符透明
            const { normContent, normToRawMap } = FileIO.normalizeWithMapping(rawContent);
            const normOldText = oldText.replace(/\r\n/g, '\n');

            // 统计 normOldText 出现次数，记录各次出现的位移（基于 normContent）
            let searchFrom = 0;
            const normOccurrences: number[] = [];
            while (true) {
                const idx = normContent.indexOf(normOldText, searchFrom);
                if (idx === -1) break;
                normOccurrences.push(idx);
                searchFrom = idx + 1;
            }

            if (normOccurrences.length === 0) {
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'OLD_TEXT_NOT_FOUND',
                    message: `未在文件中找到 oldText。${buildNearestMatchHint(normContent, normOldText)}`
                };
            }

            // 【性能优化】预计算每行起始偏移量（在 normContent 上计算），O(L) 一次构建。二分查找 O(log L)
            const normLineStarts: number[] = [0];
            for (let i = 0; i < normContent.length; i++) {
                if (normContent[i] === '\n') {
                    normLineStarts.push(i + 1);
                }
            }
            const normOffsetToLine = (offset: number): number => {
                let lo = 0, hi = normLineStarts.length - 1;
                while (lo < hi) {
                    const mid = (lo + hi + 1) >>> 1;
                    if (normLineStarts[mid] <= offset) lo = mid;
                    else hi = mid - 1;
                }
                return lo + 1; // 1-indexed
            };

            if (normOccurrences.length > 1) {
                const linePositions = normOccurrences.map(normOffsetToLine);
                return {
                    status: 'error',
                    path: unsafePath,
                    error: 'OLD_TEXT_AMBIGUOUS',
                    occurrences: normOccurrences.length,
                    message: `oldText 在文件中出现了 ${normOccurrences.length} 次（行 ${linePositions.join(', ')}），请提供更多上下文使 oldText 唯一。` +
                        `建议：在 oldText 中包含目标位置前后各 1~2 行的原文以消除歧义。`
                };
            }

            // 精准映射回 rawContent 的物理字符区间
            const normStart = normOccurrences[0];
            const normEnd = normStart + normOldText.length;
            const { rawStart, rawEnd } = FileIO.getRawRange(rawContent, normToRawMap, normStart, normEnd);

            // 智能适配 EOL 换行风格：优先匹配原目标片段/原文件的换行符类型
            const crlfCount = (rawContent.match(/\r\n/g) || []).length;
            const lfOnlyCount = (rawContent.match(/(?<!\r)\n/g) || []).length;
            const fileIsCRLF = crlfCount > 0 && crlfCount >= lfOnlyCount;

            const matchedRaw = rawContent.slice(rawStart, rawEnd);
            const targetIsCRLF = matchedRaw.includes('\r\n') || (matchedRaw.indexOf('\n') === -1 && fileIsCRLF);

            const formattedNewText = targetIsCRLF
                ? newText.replace(/\r?\n/g, '\r\n')
                : newText.replace(/\r\n/g, '\n');

            // 执行替换（在物理原文上拼接）
            const newContent = rawContent.slice(0, rawStart) + formattedNewText + rawContent.slice(rawEnd);

            // 编码并写入（复用底层原子化写出）
            const finalBuffer = FileIO.encodeString(newContent, encoding);
            await FileIO.writeFile(unsafePath, workspaceRoot, finalBuffer);

            const newLines = newContent.split(/\r?\n|\r|\u2028|\u2029/);
            const replacementLine = normOffsetToLine(normOccurrences[0]);
            const insertedLines = newText.split('\n').length;
            const { changedRange, preview } = buildCompactEditPreview(
                newLines,
                replacementLine - 1,
                replacementLine - 1 + (newText ? insertedLines : 0),
            );

            return {
                status: 'success',
                newTotalLines: newLines.length,
                changedRange,
                preview,
            };
        } catch (err: any) {
            console.error(`[FileTools] editFileByReplace Error: ${err.message}`);
            if (err.message?.startsWith('[ENCODING_LOSS]')) {
                return { status: 'error', path: unsafePath, error: 'ENCODING_LOSS', message: err.message };
            }
            return { status: 'error', path: unsafePath, message: err.message };
        }
    }

    /**
     * Agent 行级精准插入 - 用于 insert_in_file 操作
     * 在指定行号 startLine 前插入 newText。
     * 复用 patchFileByLines 的编码检测、EOL 风格保持、越界守卫等底层逻辑，lineCount 固定为 0。
     */
    static async editFileByInsert(
        workspaceRoot: string,
        unsafePath: string,
        startLine: number,
        newText: string
    ) {
        // 委托给 patchFileByLines：lineCount=0 表示纯插入
        return await FileTools.patchFileByLines(workspaceRoot, unsafePath, newText, startLine, 0);
    }

    /**
     * Agent 全局关键词替换 — 将文件中所有出现的 oldText 替换为 newText。
     * 与 editFileByReplace（仅替换首次出现）不同，本方法替换全部匹配项。
     * 用于文档批量关键词替换场景（如重命名变量、修正术语、统一格式）。
     */
    static async replaceAllInFile(
        workspaceRoot: string,
        unsafePath: string,
        oldText: string,
        newText: string
    ) {
        oldText = sanitizeLoneSurrogates(oldText);
        newText = sanitizeLoneSurrogates(newText);
        const fullPath = PathUtils.resolveWritePath(unsafePath, workspaceRoot);
        FileTools.assertSystemStateWritable(fullPath, workspaceRoot, 'replace_in_file');

        try {
            // 文件必须存在
            try {
                await fs.access(fullPath);
            } catch {
                return {
                    status: 'error',
                    path: fullPath,
                    error: 'FILE_NOT_FOUND',
                    message: `文件不存在，无法执行全局替换。新建文件请使用 write_file。`
                };
            }

            const stats = await fs.stat(fullPath);
            const MAX_SIZE = 5 * 1024 * 1024; // 5MB
            if (stats.size > MAX_SIZE) {
                return {
                    status: 'error',
                    path: fullPath,
                    error: 'FILE_TOO_LARGE',
                    message: `文件大小超限 (${(stats.size / 1024 / 1024).toFixed(1)}MB > 5MB)，拒绝编辑。`
                };
            }

            const rawBuffer = await fs.readFile(fullPath);

            try {
                FileIO.checkBinaryHeader(rawBuffer);
            } catch {
                return {
                    status: 'error',
                    path: fullPath,
                    error: 'BINARY_FILE_DETECTED',
                    message: isOfficeContainer(fullPath)
                        ? officeDocumentHint(unsafePath) + '（文本编辑工具会破坏 Office 容器）'
                        : '拒绝执行：检测到目标文件可能是二进制文件。'
                };
            }

            // null 字节守卫
            if (oldText.includes('\u0000') || newText.includes('\u0000')) {
                return {
                    status: 'error',
                    path: fullPath,
                    error: 'NULL_BYTE_IN_CONTENT',
                    message: 'oldText 或 newText 含 null 字节（\\u0000），操作已拒绝。'
                };
            }

            // oldText 不能为空
            if (!oldText) {
                return {
                    status: 'error',
                    path: fullPath,
                    error: 'OLD_TEXT_EMPTY',
                    message: 'oldText 不能为空。若要插入内容请使用 insert_in_file 工具。'
                };
            }

            const { content: rawContent, encoding: detectedEncoding } = FileIO.decodeBuffer(rawBuffer);
            const encoding = detectedEncoding;

            // 写入体积守卫
            const MAX_PATCH_CHARS = 5 * 1024 * 1024;
            if (newText.length > MAX_PATCH_CHARS) {
                return {
                    status: 'error',
                    path: fullPath,
                    error: 'CONTENT_TOO_LARGE',
                    message: `newText 长度 ${(newText.length / 1024 / 1024).toFixed(1)}M 字符超过 5M 上限。`
                };
            }

            // 归一化文本匹配：屏蔽换行符（CRLF vs LF）差异
            const { normContent, normToRawMap } = FileIO.normalizeWithMapping(rawContent);
            const normOldText = oldText.replace(/\r\n/g, '\n');

            // 统计 normOldText 出现位置
            let searchFrom = 0;
            const normOccurrences: number[] = [];
            while (true) {
                const idx = normContent.indexOf(normOldText, searchFrom);
                if (idx === -1) break;
                normOccurrences.push(idx);
                searchFrom = idx + 1;
            }

            if (normOccurrences.length === 0) {
                return {
                    status: 'error',
                    path: fullPath,
                    error: 'OLD_TEXT_NOT_FOUND',
                    message: `未在文件中找到 oldText。请使用 read_file 确认文件当前内容，确保 oldText 与原文完全一致（含空白、缩进、换行）。`
                };
            }

            // 预计算每行起始偏移量 + 二分查找，O(L + occurrences * log L)
            const normLineStarts: number[] = [0];
            for (let i = 0; i < normContent.length; i++) {
                if (normContent[i] === '\n') {
                    normLineStarts.push(i + 1);
                }
            }
            const replacementLineNumbers: number[] = normOccurrences.map(offset => {
                let lo = 0, hi = normLineStarts.length - 1;
                while (lo < hi) {
                    const mid = (lo + hi + 1) >>> 1;
                    if (normLineStarts[mid] <= offset) lo = mid;
                    else hi = mid - 1;
                }
                return lo + 1;
            });

            const crlfCount = (rawContent.match(/\r\n/g) || []).length;
            const lfOnlyCount = (rawContent.match(/(?<!\r)\n/g) || []).length;
            const fileIsCRLF = crlfCount > 0 && crlfCount >= lfOnlyCount;

            // 执行全局替换（从后往前替换，保证前面物理偏移不影响）
            let newContent = rawContent;
            for (let i = normOccurrences.length - 1; i >= 0; i--) {
                const normStart = normOccurrences[i];
                const normEnd = normStart + normOldText.length;
                const { rawStart, rawEnd } = FileIO.getRawRange(rawContent, normToRawMap, normStart, normEnd);

                const matchedRaw = rawContent.slice(rawStart, rawEnd);
                const targetIsCRLF = matchedRaw.includes('\r\n') || (matchedRaw.indexOf('\n') === -1 && fileIsCRLF);

                const formattedNewText = targetIsCRLF
                    ? newText.replace(/\r?\n/g, '\r\n')
                    : newText.replace(/\r\n/g, '\n');

                newContent = newContent.slice(0, rawStart) + formattedNewText + newContent.slice(rawEnd);
            }

            // 编码并写入（复用底层原子化写出）
            const finalBuffer = FileIO.encodeString(newContent, encoding);
            await FileIO.writeFile(unsafePath, workspaceRoot, finalBuffer);

            const newLines = newContent.split(/\r?\n|\r|\u2028|\u2029/);
            const firstReplacementLine = replacementLineNumbers[0];
            const insertedLines = newText.split('\n').length;
            const { changedRange, preview } = buildCompactEditPreview(
                newLines,
                firstReplacementLine - 1,
                firstReplacementLine - 1 + (newText ? insertedLines : 0),
            );

            // 【Token 优化】replacedLines 截断到前 20 项，剩余用描述代替。
            // 全局替换 50+ 处时，完整行号列表纯属 token 噪音——LLM 只需知道前几处位置做抽查。
            const MAX_REPLACED_LINES = 20;
            const truncatedLines = replacementLineNumbers.slice(0, MAX_REPLACED_LINES);
            const linesNote = replacementLineNumbers.length > MAX_REPLACED_LINES
                ? `...及其他 ${replacementLineNumbers.length - MAX_REPLACED_LINES} 处`
                : undefined;

            return {
                status: 'success',
                occurrences: normOccurrences.length,
                replacedLines: truncatedLines,
                ...(linesNote ? { replacedLinesNote: linesNote } : {}),
                newTotalLines: newLines.length,
                changedRange,
                preview,
            };
        } catch (err: any) {
            console.error(`[FileTools] replaceAllInFile Error: ${err.message}`);
            if (err.message?.startsWith('[ENCODING_LOSS]')) {
                return { status: 'error', error: 'ENCODING_LOSS', message: err.message };
            }
            return { status: 'error', message: err.message };
        }
    }

    /**
    * Agent 文件删除
     */
static async deletePath(workspaceRoot: string, unsafePath: string, recursive: boolean = false) {
        const fullPath = PathUtils.resolveWritePath(unsafePath, workspaceRoot);
        FileTools.assertSystemStateWritable(fullPath, workspaceRoot, 'delete_path');
        // 一次删除整个工作区或版本库/状态目录属于高危操作（也可能被注入指令触发），直接拒绝。
        const rootResolved = path.resolve(workspaceRoot);
        const targetResolved = path.resolve(fullPath);
        if (targetResolved === rootResolved) {
            return { status: 'error', error: 'PROTECTED_PATH', message: '不允许删除工作区根目录。' };
        }
        const [topLevelEntry] = path.relative(rootResolved, targetResolved).split(path.sep);
        if (topLevelEntry === '.git' || topLevelEntry === '.workflow' || topLevelEntry === '.evaluate' || topLevelEntry === '.memory') {
            return { status: 'error', error: 'PROTECTED_PATH', message: `不允许删除受保护目录 "${topLevelEntry}"。` };
        }
        try {
            await fs.rm(fullPath, { recursive, force: true });
            return { status: 'success' };
        } catch (error: any) {
            // 与其它文件工具保持一致：失败返回结构化错误，而不是把异常抛给调用方。
            return {
                status: 'error',
                path: unsafePath,
                error: error?.code || 'DELETE_FAILED',
                message: error?.message || String(error),
            };
        }
    }

/**
     * 全工作区内容搜索（替代 Select-String / Get-Content 管道）。
     *
     * 底层优先交给 ripgrep 引擎（见 `utils/RipgrepSearch.ts`）：文件发现、忽略规则、
     * 编码通道由 rg 完成，命中文件再按原有语义逐行复核。rg 不可用（或参数不被接受）时
     * 回退 `searchInFilesViaJs`，对外返回结构与错误码保持不变。
     */
    static async searchInFiles(workspaceRoot: string, options: {
        query: string;
        path?: string;
        glob?: string;
        regex?: boolean;
        caseSensitive?: boolean;
        maxResults?: number;
        contextLines?: number;
    }) {
        const query = String(options?.query ?? '');
        if (!query) {
            return { status: 'error', error: 'EMPTY_QUERY', message: 'query 不能为空：传要搜索的文本（regex:true 时为正则）。' };
        }

        let fullPath: string;
        try {
            fullPath = resolveAgentReadPath(options.path && options.path.trim() ? options.path : '.', workspaceRoot);
        } catch {
            return { status: 'error', error: 'PATH_SECURITY_VIOLATION', message: `路径 "${options.path}" 非法或无法解析。` };
        }

        let needStat: import('fs').Stats;
        try {
            needStat = await fs.stat(fullPath);
        } catch (e: any) {
            return { status: 'error', error: 'PATH_NOT_FOUND', message: `路径不存在："${options.path ?? '.'}"（${e.code ?? e.message}）。` };
        }

        let test: (line: string) => boolean;
        if (options.regex) {
            let re: RegExp;
            try {
                re = new RegExp(query, options.caseSensitive ? '' : 'i');
            } catch (e: any) {
                return { status: 'error', error: 'INVALID_REGEX', message: `正则无效：${e.message}。可改用 regex:false 做字面搜索。` };
            }
            test = (line) => re.test(line);
        } else {
            const needle = options.caseSensitive ? query : query.toLowerCase();
            test = (line) => (options.caseSensitive ? line : line.toLowerCase()).includes(needle);
        }

        const globRe = options.glob && options.glob.trim() ? globToRegExp(options.glob) : null;
        if (options.glob && options.glob.trim() && !globRe) {
            return { status: 'error', error: 'INVALID_GLOB', message: `glob 无效："${options.glob}"，示例：*.md / **/*.ts。` };
        }

        const maxResults = Math.max(1, Math.min(options.maxResults ?? 100, 400));
        const contextLines = Math.max(0, Math.min(options.contextLines ?? 0, 5));

        const viaRipgrep = await FileTools.searchInFilesWithRipgrep({
            workspaceRoot,
            query,
            fullPath,
            needStat,
            test,
            globRe,
            regex: options.regex === true,
            caseSensitive: options.caseSensitive === true,
            maxResults,
            contextLines,
        });
        if (viaRipgrep) return viaRipgrep;

        return FileTools.searchInFilesViaJs(workspaceRoot, options);
    }

    /**
     * ripgrep 通道：rg 负责文件级预筛，命中文件再按原语义逐行复核。
     * 返回 null 表示 rg 不可用，需要回退 JS 通道。
     */
    private static async searchInFilesWithRipgrep(ctx: {
        workspaceRoot: string;
        query: string;
        fullPath: string;
        needStat: import('fs').Stats;
        test: (line: string) => boolean;
        globRe: RegExp | null;
        regex: boolean;
        caseSensitive: boolean;
        maxResults: number;
        contextLines: number;
    }) {
        const { workspaceRoot, query, fullPath, needStat, test, globRe, maxResults, contextLines } = ctx;
        const isSingleFile = needStat.isFile();
        const emptyResult = { status: 'success' as const, query, matchedFiles: 0, scannedFiles: 0, truncated: false, matches: [] };

        if (isSingleFile) {
            const relativeTarget = resolveAgentReadRelativePath(fullPath, workspaceRoot);
            if (FileTools.isAgentSystemDirPath(relativeTarget)) return emptyResult;
            if (BINARY_EXTENSIONS.has(path.extname(fullPath).toLowerCase())) return emptyResult;
            if (needStat.size > FileTools.SEARCH_MAX_FILE_BYTES) return emptyResult;
            if (globRe && !globRe.test(relativeTarget)) return emptyResult;
        }

        const outcome = await searchContentsWithRipgrep({
            root: fullPath,
            query,
            regex: ctx.regex,
            caseSensitive: ctx.caseSensitive,
            negativeGlobs: isSingleFile ? [] : buildSkipGlobs(SEARCH_SKIP_DIRS, BINARY_EXTENSIONS),
            maxFileBytes: isSingleFile ? undefined : FileTools.SEARCH_MAX_FILE_BYTES,
            maxDepth: isSingleFile ? undefined : 12,
            maxScannedFiles: FileTools.SEARCH_MAX_SCAN_FILES,
            maxMatchedFiles: Math.max(64, maxResults * 8),
            deadlineMs: 25_000,
        });
        if (!outcome) return null;

        const candidates: Array<{ absolutePath: string; relativePath: string }> = [];
        for (const absolutePath of outcome.files.keys()) {
            const relativePath = resolveAgentReadRelativePath(absolutePath, workspaceRoot);
            if (FileTools.isAgentSystemDirPath(relativePath)) continue;
            if (BINARY_EXTENSIONS.has(path.extname(absolutePath).toLowerCase())) continue;
            if (globRe && !globRe.test(relativePath)) continue;
            candidates.push({ absolutePath, relativePath });
        }
        candidates.sort((left, right) => compareSearchPaths(left.relativePath, right.relativePath));

        const hits: { path: string; line: number; text: string; isMatch: boolean }[] = [];
        let scannedFiles = 0;
        let matchedFiles = 0;
        let truncated = outcome.truncated || outcome.timedOut;

        for (const candidate of candidates) {
            if (hits.length >= maxResults) {
                truncated = true;
                break;
            }
            let stat: import('fs').Stats;
            try {
                stat = await fs.stat(candidate.absolutePath);
            } catch {
                continue;
            }
            if (!stat.isFile() || stat.size > FileTools.SEARCH_MAX_FILE_BYTES) continue;
            scannedFiles += 1;
            if (scannedFiles > FileTools.SEARCH_MAX_SCAN_FILES) {
                truncated = true;
                break;
            }
            let content: string;
            try {
                const raw = await fs.readFile(candidate.absolutePath);
                if (raw.includes(0)) continue; // 二进制哨兵：含 NUL 直接跳过（与旧实现一致）
                content = FileIO.decodeBuffer(raw).content;
            } catch {
                continue;
            }
            const lines = content.split(/\r?\n/);
            const matchedIndexes: number[] = [];
            for (let i = 0; i < lines.length; i += 1) {
                if (test(lines[i])) matchedIndexes.push(i);
            }
            if (!matchedIndexes.length) continue;
            matchedFiles += 1;
            const printed = new Set<number>();
            for (const index of matchedIndexes) {
                const from = Math.max(0, index - contextLines);
                const to = Math.min(lines.length - 1, index + contextLines);
                for (let i = from; i <= to; i += 1) {
                    if (printed.has(i)) continue;
                    printed.add(i);
                    hits.push({
                        path: candidate.relativePath,
                        line: i + 1,
                        text: lines[i].length > 400 ? `${lines[i].slice(0, 400)}…` : lines[i],
                        isMatch: i === index,
                    });
                    if (hits.length >= maxResults) {
                        truncated = true;
                        break;
                    }
                }
                if (hits.length >= maxResults) break;
            }
        }

        return {
            status: 'success' as const,
            query,
            matchedFiles,
            // 与旧实现口径对齐：以 rg 实际检索过的文件数为主（含未命中文件），
            // 复核阶段读过的候选文件数作为下界。
            scannedFiles: Math.max(scannedFiles, outcome.scannedFiles),
            truncated,
            matches: hits,
        };
    }

    /** 纯 JS 回退通道（rg 不可用时使用），语义与历史实现完全一致。 */
    private static async searchInFilesViaJs(workspaceRoot: string, options: {
        query: string;
        path?: string;
        glob?: string;
        regex?: boolean;
        caseSensitive?: boolean;
        maxResults?: number;
        contextLines?: number;
    }) {
        const query = String(options?.query ?? '');
        if (!query) {
            return { status: 'error', error: 'EMPTY_QUERY', message: 'query 不能为空：传要搜索的文本（regex:true 时为正则）。' };
        }

        let fullPath: string;
        try {
            fullPath = resolveAgentReadPath(options.path && options.path.trim() ? options.path : '.', workspaceRoot);
        } catch {
            return { status: 'error', error: 'PATH_SECURITY_VIOLATION', message: `路径 "${options.path}" 非法或无法解析。` };
        }

        let needStat: import('fs').Stats;
        try {
            needStat = await fs.stat(fullPath);
        } catch (e: any) {
            return { status: 'error', error: 'PATH_NOT_FOUND', message: `路径不存在："${options.path ?? '.'}"（${e.code ?? e.message}）。` };
        }

        let test: (line: string) => boolean;
        if (options.regex) {
            let re: RegExp;
            try {
                re = new RegExp(query, options.caseSensitive ? '' : 'i');
            } catch (e: any) {
                return { status: 'error', error: 'INVALID_REGEX', message: `正则无效：${e.message}。可改用 regex:false 做字面搜索。` };
            }
            test = (line) => re.test(line);
        } else {
            const needle = options.caseSensitive ? query : query.toLowerCase();
            test = (line) => (options.caseSensitive ? line : line.toLowerCase()).includes(needle);
        }

        const globRe = options.glob && options.glob.trim() ? globToRegExp(options.glob) : null;
        if (options.glob && options.glob.trim() && !globRe) {
            return { status: 'error', error: 'INVALID_GLOB', message: `glob 无效："${options.glob}"，示例：*.md / **/*.ts。` };
        }

        const maxResults = Math.max(1, Math.min(options.maxResults ?? 100, 400));
        const contextLines = Math.max(0, Math.min(options.contextLines ?? 0, 5));
        const hits: { path: string; line: number; text: string; isMatch: boolean }[] = [];
        let scannedFiles = 0;
        let matchedFiles = 0;
        let truncated = false;

        const considerFile = async (filePath: string, relativePath: string): Promise<void> => {
            if (truncated) return;
            if (FileTools.isAgentSystemDirPath(relativePath)) return;
            const ext = path.extname(filePath).toLowerCase();
            if (BINARY_EXTENSIONS.has(ext)) return;
            let stat: import('fs').Stats;
            try {
                stat = await fs.stat(filePath);
            } catch {
                return;
            }
            if (!stat.isFile() || stat.size > FileTools.SEARCH_MAX_FILE_BYTES) return;
            scannedFiles += 1;
            if (scannedFiles > FileTools.SEARCH_MAX_SCAN_FILES) {
                truncated = true;
                return;
            }
            let content: string;
            try {
                const raw = await fs.readFile(filePath);
                if (raw.includes(0)) return; // 二进制哨兵：含 NUL 直接跳过
                content = FileIO.decodeBuffer(raw).content;
            } catch {
                return;
            }
            const lines = content.split(/\r?\n/);
            const matchedIndexes: number[] = [];
            for (let i = 0; i < lines.length; i += 1) {
                if (test(lines[i])) matchedIndexes.push(i);
            }
            if (!matchedIndexes.length) return;
            matchedFiles += 1;
            const printed = new Set<number>();
            for (const index of matchedIndexes) {
                const from = Math.max(0, index - contextLines);
                const to = Math.min(lines.length - 1, index + contextLines);
                for (let i = from; i <= to; i += 1) {
                    if (printed.has(i)) continue;
                    printed.add(i);
                    hits.push({
                        path: relativePath,
                        line: i + 1,
                        text: lines[i].length > 400 ? `${lines[i].slice(0, 400)}…` : lines[i],
                        isMatch: i === index,
                    });
                    if (hits.length >= maxResults) {
                        truncated = true;
                        return;
                    }
                }
            }
        };

        const walk = async (dirPath: string, depth: number): Promise<void> => {
            if (truncated || depth > 12) return;
            let entries: import('fs').Dirent[];
            try {
                entries = await fs.readdir(dirPath, { withFileTypes: true }) as import('fs').Dirent[];
            } catch {
                return;
            }
            entries.sort((left, right) => compareFileSystemEntries(left.name, left.isDirectory(), right.name, right.isDirectory()));
            for (const entry of entries) {
                if (truncated) return;
                const entryPath = path.join(dirPath, entry.name);
                const relativePath = resolveAgentReadRelativePath(entryPath, workspaceRoot);
                if (entry.isDirectory()) {
                    if (SEARCH_SKIP_DIRS.has(entry.name) || FileTools.isAgentSystemDirPath(relativePath)) continue;
                    await walk(entryPath, depth + 1);
                    continue;
                }
                if (!entry.isFile()) continue;
                if (globRe && !globRe.test(relativePath)) continue;
                await considerFile(entryPath, relativePath);
            }
        };

        if (needStat.isFile()) {
            const relativePath = resolveAgentReadRelativePath(fullPath, workspaceRoot);
            if (!globRe || globRe.test(relativePath)) await considerFile(fullPath, relativePath);
        } else {
            await walk(fullPath, 0);
        }

        return {
            status: 'success',
            query,
            matchedFiles,
            scannedFiles,
            truncated,
            matches: hits,
        };
    }
}

/**
 * `replace_in_file` 未命中时给出最相近的行，减少「重新读全文再猜一遍」的往返。
 *
 * 用 oldText 首行的高频词做行级打分，只扫描前 20000 行、最多返回 3 行提示。
 * 纯启发式：只用于提示，不改变替换语义。
 */
export function buildNearestMatchHint(normContent: string, normOldText: string): string {
    const fallback = '请使用 read_file 确认文件当前内容，确保 oldText 与原文完全一致（含空白、缩进、换行）。';
    const firstLine = normOldText.split('\n').find((line) => line.trim()) || '';
    const tokens = Array.from(new Set(
        firstLine.toLowerCase()
            .split(/[^a-z0-9_$\u4e00-\u9fff]+/i)
            .filter((token) => token.length >= 3),
    )).slice(0, 8);
    if (!tokens.length) return fallback;

    const lines = normContent.split('\n');
    const limit = Math.min(lines.length, 20000);
    const scored: { line: number; score: number; text: string }[] = [];
    for (let index = 0; index < limit; index += 1) {
        const text = lines[index];
        if (!text || text.length > 4000) continue;
        const lower = text.toLowerCase();
        let score = 0;
        for (const token of tokens) {
            if (lower.includes(token)) score += 1;
        }
        if (score > 0) scored.push({ line: index + 1, score, text: text.trim() });
    }
    if (!scored.length) return fallback;
    scored.sort((left, right) => right.score - left.score || left.line - right.line);
    const best = scored.slice(0, 3)
        .filter((entry) => entry.text)
        .map((entry) => `${entry.line}: ${entry.text.length > 120 ? `${entry.text.slice(0, 120)}…` : entry.text}`);
    if (!best.length) return fallback;
    return `最相近的行：${best.join(' | ')}。可用 read_file 的 startLine/lineCount 精确查看后再重试。`;
}
