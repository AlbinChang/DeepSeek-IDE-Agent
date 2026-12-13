/**
 * File Operations IPC Handler
 * 
 * 替换 REST /api/files/* 路由，直接使用 FileIO + PathUtils 操作文件系统。
 * 在 Electron Main Process 中运行，享有完整文件系统访问权限。
 */
import { IpcMain } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as zlib from 'node:zlib';
import { compareFileSystemEntries, sortFileEntries } from '@/utils/FileOrdering.js';
import { FileIO } from '@/utils/FileIO.js';
import {
    FILE_TREE_SKIP_RECURSION,
    SEARCH_SKIP_DIRS,
    shouldHideInFileTree,
    shouldSkipSearchDir,
} from '@/utils/IgnorePaths.js';
import {
    buildSkipGlobs,
    compareSearchPaths,
    isRipgrepDisabled,
    listFilesWithRipgrep,
    searchContentsWithRipgrep,
} from '@/utils/RipgrepSearch.js';
import { PROJECT_ROOT } from '../index.js';

// ═══════════════════════════════════════════════════════════════
// ZIP/JAR 文件解析工具（纯 Node.js 内置模块，零外部依赖）
// ═══════════════════════════════════════════════════════════════

/** ZIP 中央目录条目 */
interface ZipEntry {
    name: string;
    isDirectory: boolean;
    compressedSize: number;
    uncompressedSize: number;
    compressionMethod: number;
    localHeaderOffset: number;
}

/** 解析 ZIP 文件的中央目录，返回所有条目列表 */
function parseZipEntries(zipBuffer: Buffer): ZipEntry[] {
    const entries: ZipEntry[] = [];

    // 查找 EOCD 签名 (0x06054b50) 从文件末尾向前搜索
    let eocdOffset = -1;
    const minEocdSize = 22;
    const maxEocdCommentSize = 65535;
    const searchStart = Math.max(0, zipBuffer.length - minEocdSize - maxEocdCommentSize);

    for (let i = zipBuffer.length - minEocdSize; i >= searchStart; i--) {
        if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }

    if (eocdOffset === -1) {
        throw new Error('Invalid ZIP file: EOCD signature not found');
    }

    const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
    const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

    let offset = centralDirOffset;
    for (let i = 0; i < totalEntries; i++) {
        if (offset + 46 > zipBuffer.length) break;

        const signature = zipBuffer.readUInt32LE(offset);
        if (signature !== 0x02014b50) break;

        const compressionMethod = zipBuffer.readUInt16LE(offset + 10);
        const compressedSize = zipBuffer.readUInt32LE(offset + 20);
        const uncompressedSize = zipBuffer.readUInt32LE(offset + 24);
        const fileNameLength = zipBuffer.readUInt16LE(offset + 28);
        const extraFieldLength = zipBuffer.readUInt16LE(offset + 30);
        const fileCommentLength = zipBuffer.readUInt16LE(offset + 32);
        const localHeaderOffset = zipBuffer.readUInt32LE(offset + 42);

        const fileNameStart = offset + 46;
        if (fileNameStart + fileNameLength > zipBuffer.length) break;
        const fileName = zipBuffer.toString('utf-8', fileNameStart, fileNameStart + fileNameLength);
        const normalizedName = fileName.replace(/\\/g, '/');

        entries.push({
            name: normalizedName,
            isDirectory: normalizedName.endsWith('/'),
            compressedSize,
            uncompressedSize,
            compressionMethod,
            localHeaderOffset,
        });

        offset = fileNameStart + fileNameLength + extraFieldLength + fileCommentLength;
    }

    return entries;
}

const MAX_UI_READ_SIZE = 2.5 * 1024 * 1024;
const MAX_BINARY_SIZE = 50 * 1024 * 1024;
const MAX_JAR_ENTRY_SIZE = MAX_BINARY_SIZE;

function formatMiB(bytes: number): string {
    return (bytes / 1024 / 1024).toFixed(1);
}

function jarEntrySizeError(entryName: string, size: number, limit: number, kind = 'binary'): Error {
    return new Error(
        `JAR entry too large: ${entryName} (${formatMiB(size)}MB ${kind} content > ${formatMiB(limit)}MB limit)`,
    );
}

// 所有 IPC 调用共享一个许可，避免多个 50MiB 解压结果同时驻留内存。
let activeJarEntryReads = 0;
const jarEntryReadWaiters: Array<() => void> = [];

async function acquireJarEntryRead(): Promise<void> {
    if (activeJarEntryReads >= 1) {
        await new Promise<void>(resolve => jarEntryReadWaiters.push(resolve));
    } else {
        activeJarEntryReads++;
    }
}

function releaseJarEntryRead(): void {
    const next = jarEntryReadWaiters.shift();
    if (next) {
        // 许可直接移交给队首，防止新请求越过已排队请求。
        next();
    } else {
        activeJarEntryReads--;
    }
}

async function readZipEntryContent(zipBuffer: Buffer, entry: ZipEntry): Promise<Buffer> {
    await acquireJarEntryRead();
    try {
        return await readZipEntryContentUnbounded(zipBuffer, entry);
    } finally {
        releaseJarEntryRead();
    }
}

/** 从 ZIP buffer 中读取并解压单个条目的内容 */
async function readZipEntryContentUnbounded(zipBuffer: Buffer, entry: ZipEntry): Promise<Buffer> {
    // 先拒绝中央目录已声明超限的条目，避免不必要的解压。
    if (entry.uncompressedSize > MAX_JAR_ENTRY_SIZE) {
        throw jarEntrySizeError(entry.name, entry.uncompressedSize, MAX_JAR_ENTRY_SIZE);
    }

    const localOffset = entry.localHeaderOffset;

    if (localOffset + 30 > zipBuffer.length) {
        throw new Error('Local file header out of bounds');
    }

    const signature = zipBuffer.readUInt32LE(localOffset);
    if (signature !== 0x04034b50) {
        throw new Error('Invalid local file header signature');
    }

    const fileNameLength = zipBuffer.readUInt16LE(localOffset + 26);
    const extraFieldLength = zipBuffer.readUInt16LE(localOffset + 28);

    const dataOffset = localOffset + 30 + fileNameLength + extraFieldLength;
    const compressedData = zipBuffer.subarray(dataOffset, dataOffset + entry.compressedSize);

    let content: Buffer;
    if (entry.compressionMethod === 0) {
        // STORE（无压缩）
        content = Buffer.from(compressedData);
    } else if (entry.compressionMethod === 8) {
        // DEFLATE 压缩。限制输出缓冲区，防止伪造 uncompressedSize 的 ZIP bomb。
        try {
            content = await new Promise<Buffer>((resolve, reject) => {
                zlib.inflateRaw(
                    compressedData,
                    { maxOutputLength: MAX_JAR_ENTRY_SIZE + 1 },
                    (error, result) => error ? reject(error) : resolve(result),
                );
            });
        } catch (error: any) {
            if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
                throw jarEntrySizeError(entry.name, MAX_JAR_ENTRY_SIZE + 1, MAX_JAR_ENTRY_SIZE);
            }
            throw error;
        }
    } else {
        throw new Error(`Unsupported compression method: ${entry.compressionMethod}`);
    }

    // 中央目录大小可能被篡改，必须校验真实解压结果。
    if (content.length > MAX_JAR_ENTRY_SIZE) {
        throw jarEntrySizeError(entry.name, content.length, MAX_JAR_ENTRY_SIZE);
    }
    return content;
}

// 简单路径校验（对齐 PathUtils 的沙箱逻辑）
/**
 * 判断 child 是否位于 parent 目录之内。
 * 用 path.relative 而非字符串前缀比较，避免 `/ws` 误判 `/ws-evil` 这类同名前缀兄弟目录。
 */
function isInsideDirectory(parent: string, child: string): boolean {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveSafePath(userPath: string, root?: string): string {
    const base = root || PROJECT_ROOT;

    // 处理相对路径
    let resolved: string;
    if (path.isAbsolute(userPath)) {
        resolved = path.resolve(userPath);
    } else {
        resolved = path.resolve(base, userPath);
    }

    // 桌面应用授予完整文件系统权限（支持打开工作区外的文件），越界仅记录以便排查；
    // 工作区隔离约束由 Agent 工具层强制执行，这里不做拦截。
    if (root && !isInsideDirectory(path.resolve(root), resolved)) {
        console.warn(`[FileIPC] Path outside workspace root: ${resolved}`);
    }

    return resolved;
}

// ═══════════════════════════════════════════════════════════════
// 全局文件搜索优化配置与工具函数
// ═══════════════════════════════════════════════════════════════

/** 搜索文件内容时应跳过的二进制/巨型文件后缀 */
const BINARY_EXTENSIONS = new Set([
    // 图片
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.tif', '.svg', '.psd', '.ai', '.raw', '.heic', '.avif',
    // 音视频
    '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.wma', '.avi', '.mov', '.mkv', '.webm', '.flv', '.wmv',
    // 压缩与归档
    '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war', '.ear', '.iso', '.dmg',
    // 二进制可执行与动态库
    '.exe', '.dll', '.so', '.dylib', '.bin', '.node', '.wasm', '.obj', '.o', '.a', '.lib',
    // 3D 模型（gltf/obj 为文本，仍可搜索）
    '.glb', '.stl', '.fbx', '.blend',
    // 编译字节码
    '.pyc', '.pyo', '.pyd', '.class', '.dex',
    // 数据库与数据文件
    '.db', '.sqlite', '.sqlite3', '.db3', '.parquet', '.arrow', '.feather', '.pkl', '.pickle', '.dat',
    // 字体与大型文档
    '.woff', '.woff2', '.ttf', '.otf', '.eot', '.pdf', '.docx', '.xlsx', '.pptx',
    // Source Map 与压缩打包（单行超大，内容搜索会导致主进程卡顿）
    '.map', '.min.js', '.min.css',
]);

/** 搜索内容时应跳过的巨型 lock 文件 */
const LOCK_FILES = new Set([
    'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'cargo.lock', 'composer.lock', 'poetry.lock', 'gemfile.lock'
]);

/** 搜索面板单次检索总预算（与旧实现的 2.5s 保持一致）。 */
const SEARCH_RG_BUDGET_MS = 2500;
/** 内容全文扫描的单文件大小上限（与旧实现的 256KB 保持一致）。 */
const SEARCH_RG_MAX_FILE_BYTES = 256 * 1024;

/**
 * rg 结果侧的点目录复核：复刻旧实现 `shouldSkipSearchDir` 语义
 *（未知点目录跳过、`.workflow` 等白名单目录放行），避免 rg `--hidden` 扩大检索面。
 */
function isSearchableByPanel(absolutePath: string, root: string): boolean {
    const relative = path.relative(root, absolutePath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
    const segments = relative.split(/[\\/]+/).filter(Boolean);
    for (const segment of segments.slice(0, -1)) {
        if (shouldSkipSearchDir(segment)) return false;
    }
    return true;
}

// 维护全局当前的搜索请求序列，用于取消过期搜索任务
let globalActiveSearchSeq = 0;

// 简单 MIME 类型推断（按文件扩展名）
function getMimeType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap: Record<string, string> = {
        '.pdf': 'application/pdf',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.bmp': 'image/bmp',
        '.ico': 'image/x-icon',
        '.tiff': 'image/tiff',
        '.tif': 'image/tiff',
        '.glb': 'model/gltf-binary',
        '.gltf': 'model/gltf+json',
        '.obj': 'text/plain; charset=utf-8',
        '.stl': 'model/stl',
        '.bin': 'application/octet-stream',
    };
    return mimeMap[ext] || 'application/octet-stream';
}

// 文件编码检测统一走 FileIO（jschardet + iconv，支持 GBK/UTF-16/BOM），
// 保证编辑器打开的内容与 Agent 读取的内容一致。

// ── 目录列表增量缓存 ──────────────────────────────────────────────
// 文件树轮询/刷新调用非常频繁。原实现使用 fs.readdirSync 在 Electron 主进程
// 同步遍历目录；大仓库或网络盘上会阻塞主进程，进而卡住 Agent 事件 IPC 与 UI。
// 这里改为异步 readdir + 目录版本缓存：客户端携带 knownVersion 时，未变化目录
// 只返回 unchanged，不重新传整份文件列表。

interface DirectoryListEntry {
    name: string;
    path: string;
    type: 'file' | 'directory';
    isDirectory: boolean;
    isFile: boolean;
}

interface DirectoryListSnapshot {
    version: string;
    files: DirectoryListEntry[];
    totalCount: number;
    cachedAt: number;
}

// 仅用于合并同一刷新批次内的重复请求；超过该窗口仍会 stat 目录确认版本。
const DIRECTORY_LIST_CACHE_TTL_MS = 250;
const DIRECTORY_LIST_CACHE_MAX_ENTRIES = 100;
const DIRECTORY_LIST_CACHE_STALE_MS = 5 * 60 * 1000;
const DIRECTORY_LIST_MAX_CACHED_FILES = 5000;

const directoryListCache = new Map<string, DirectoryListSnapshot>();
const directoryListPending = new Map<string, Promise<DirectoryListSnapshot>>();

function buildDirectoryListResponse(snapshot: DirectoryListSnapshot, knownVersion?: string) {
    if (knownVersion && knownVersion === snapshot.version) {
        return {
            success: true as const,
            unchanged: true as const,
            version: snapshot.version,
            totalCount: snapshot.totalCount,
            files: [] as DirectoryListEntry[],
        };
    }
    return {
        success: true as const,
        unchanged: false as const,
        version: snapshot.version,
        files: snapshot.files,
        totalCount: snapshot.totalCount,
    };
}

async function readDirectorySnapshot(dir: string): Promise<DirectoryListSnapshot> {
    const before = await fs.promises.stat(dir);
    if (!before.isDirectory()) {
        throw Object.assign(new Error(`Not a directory: ${dir}`), { code: 'ENOTDIR' });
    }

    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    entries.sort((left, right) =>
        compareFileSystemEntries(
            left.name,
            left.isDirectory(),
            right.name,
            right.isDirectory(),
        ),
    );

    const files: DirectoryListEntry[] = [];
    for (const entry of entries) {
        if (shouldHideInFileTree(entry.name)) continue;
        const isDir = entry.isDirectory();
        files.push({
            name: entry.name,
            path: path.join(dir, entry.name),
            type: isDir ? 'directory' : 'file',
            isDirectory: isDir,
            isFile: entry.isFile(),
        });
    }

    // 版本取 readdir 之前的目录 stat：若 readdir 期间目录恰好变化，下一轮 stat
    // 会得到不同的 mtime 并触发重新读取，避免“版本已更新但列表缺新文件”的漏更新。
    // Windows/NTFS 下目录 mtime 会在子项增删/重命名时变化；对文件树结构而言足够。
    return {
        version: `${before.mtimeMs}:${before.ctimeMs}:${files.length}`,
        files,
        totalCount: files.length,
        cachedAt: Date.now(),
    };
}

function pruneDirectoryListCache() {
    const now = Date.now();
    for (const [key, snapshot] of directoryListCache) {
        if (now - snapshot.cachedAt > DIRECTORY_LIST_CACHE_STALE_MS) {
            directoryListCache.delete(key);
        }
    }
    if (directoryListCache.size <= DIRECTORY_LIST_CACHE_MAX_ENTRIES) return;
    const overflow = directoryListCache.size - DIRECTORY_LIST_CACHE_MAX_ENTRIES;
    let removed = 0;
    for (const key of directoryListCache.keys()) {
        directoryListCache.delete(key);
        if (++removed >= overflow) break;
    }
}

async function walkDirectoryAsync(
    dir: string,
    currentDepth: number,
    maxDepth: number,
): Promise<DirectoryListEntry[]> {
    if (currentDepth > maxDepth) return [];

    let entries: import('fs').Dirent[];
    try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
        return []; // 权限不足等，跳过
    }

    entries.sort((left, right) =>
        compareFileSystemEntries(
            left.name,
            left.isDirectory(),
            right.name,
            right.isDirectory(),
        ),
    );

    const results: DirectoryListEntry[] = [];
    let visitedDirs = 0;
    for (const entry of entries) {
        if (shouldHideInFileTree(entry.name)) continue;

        const fullPath = path.join(dir, entry.name);
        const isDir = entry.isDirectory();
        results.push({
            name: entry.name,
            path: fullPath,
            type: isDir ? 'directory' : 'file',
            isDirectory: isDir,
            isFile: entry.isFile(),
        });

if (isDir && currentDepth < maxDepth && !FILE_TREE_SKIP_RECURSION.has(entry.name)) {
            // 逐项合并子目录结果：`results.push(...children)` 在超大目录（数万项）下
            // 会把整个数组展开成实参，存在 RangeError/参数上限风险，也额外复制一次数组。
            const children = await walkDirectoryAsync(fullPath, currentDepth + 1, maxDepth);
            for (const child of children) results.push(child);
            // 每遍历若干目录主动让出事件循环，保证 IPC/UI 事件不被长时间饿死。
            if (++visitedDirs % 10 === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
        }
    }
    return results;
}

export function registerFileIpc(ipcMain: IpcMain) {
    
    // ── 读取文件 ──
    ipcMain.handle('file:read', async (_event, params: {
        filePath: string;
        startLine?: number;
        endLine?: number;
        encoding?: string;
        root?: string;
    }) => {
        try {
            const resolvedPath = resolveSafePath(params.filePath, params.root);
            
            let stat: fs.Stats;
            try {
                stat = await fs.promises.stat(resolvedPath);
            } catch (err: any) {
                if (err?.code === 'ENOENT') {
                    return { success: false, error: `File not found: ${params.filePath}` };
                }
                throw err;
            }
            if (stat.isDirectory()) {
                return { success: false, error: `Path is a directory: ${params.filePath}` };
            }

            // 与 FileIO.readFile 的 2.5MB 上限保持一致，避免解码大文件阻塞主进程。
            if (stat.size > MAX_UI_READ_SIZE) {
                return {
                    success: false,
                    error: `File is too large for system processing (${(stat.size / 1024 / 1024).toFixed(1)}MB). Limit is 2.5MB.`,
                };
            }

            const buffer = await fs.promises.readFile(resolvedPath);
            const decoded = FileIO.decodeBuffer(buffer, params.encoding);
            const detectedEncoding = decoded.encoding;
            let content = decoded.content;
            let lineCount: number;

            // 行号裁剪：仅在范围读取时分行，完整读取只线性计数换行符。
            if (params.startLine !== undefined || params.endLine !== undefined) {
                const lines = content.split('\n');
                lineCount = lines.length;
                const start = Math.max(1, params.startLine || 1) - 1;
                const end = Math.min(lines.length, params.endLine || lines.length);
                content = lines.slice(start, end).join('\n');
            } else {
                lineCount = 1;
                for (let i = 0; i < content.length; i++) {
                    if (content.charCodeAt(i) === 10) lineCount++;
                }
            }

            return {
                success: true,
                content,
                encoding: detectedEncoding,
                lineCount,
                filePath: resolvedPath,
            };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 写入文件 ──
    ipcMain.handle('file:write', async (_event, params: {
        filePath: string;
        content: string;
        encoding?: string;
        root?: string;
    }) => {
        try {
            const resolvedPath = resolveSafePath(params.filePath, params.root);
            
            // 确保目录存在
            const dir = path.dirname(resolvedPath);
            await fs.promises.mkdir(dir, { recursive: true });

            const encoding = params.encoding || 'utf-8';
            await fs.promises.writeFile(resolvedPath, FileIO.encodeString(params.content, encoding));

            return {
                success: true,
                filePath: resolvedPath,
            };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 新建文件/目录 (2026.08 新建文本文件功能) ──
    ipcMain.handle('file:create', async (_event, params: {
        filePath: string;
        type?: 'file' | 'directory' | 'folder';
        root?: string;
    }) => {
        try {
            const resolvedPath = resolveSafePath(params.filePath, params.root);
            const name = path.basename(resolvedPath);
            if (!name || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name)) {
                return { success: false, error: `Invalid file name: ${name}` };
            }

            try {
                await fs.promises.access(resolvedPath);
                return { success: false, error: `Path already exists: ${params.filePath}` };
            } catch (error: any) {
                if (error?.code !== 'ENOENT') throw error;
            }

            const isDirectory = params.type === 'directory' || params.type === 'folder';
            const dir = path.dirname(resolvedPath);
            await fs.promises.mkdir(dir, { recursive: true });

            if (isDirectory) {
                await fs.promises.mkdir(resolvedPath, { recursive: true });
            } else {
                await fs.promises.writeFile(resolvedPath, '', { flag: 'wx' });
            }

            return { success: true, filePath: resolvedPath, type: isDirectory ? 'directory' : 'file' };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 列出目录 ──
    ipcMain.handle('file:list', async (_event, params: {
        dirPath: string;
        depth?: number;
        root?: string;
        /** 客户端已知的目录版本；命中时返回 unchanged，不重复传输文件列表 */
        knownVersion?: string;
    }) => {
        try {
            const resolvedPath = resolveSafePath(params.dirPath, params.root);
            const maxDepth = Math.min(params.depth || 3, 10); // 最大深度限制

            // 目录树 99% 的调用都是 depth=1（懒加载/轮询）。该路径必须保持异步，
            // 且带版本缓存：大仓库轮询时只 stat 目录，不重新 readdir/IPC 传输整棵列表。
            if (maxDepth === 1) {
                const cacheKey = `${resolvedPath}::1`;
                const knownVersion = typeof params.knownVersion === 'string' ? params.knownVersion : undefined;

                let cached = directoryListCache.get(cacheKey);
                if (cached && Date.now() - cached.cachedAt <= DIRECTORY_LIST_CACHE_TTL_MS) {
                    return buildDirectoryListResponse(cached, knownVersion);
                }

                // 缓存过期后先 stat 目录：大目录避免 readdir，未变化直接复用缓存列表。
                if (cached) {
                    try {
                        const stat = await fs.promises.stat(resolvedPath);
                        const version = `${stat.mtimeMs}:${stat.ctimeMs}:${cached.totalCount}`;
                        if (version === cached.version) {
                            cached = { ...cached, cachedAt: Date.now() };
                            directoryListCache.set(cacheKey, cached);
                            return buildDirectoryListResponse(cached, knownVersion);
                        }
                    } catch {
                        // stat 失败则走完整读取，由外层 catch 统一返回错误
                    }
                }

                let pending = directoryListPending.get(cacheKey);
                if (!pending) {
                    pending = readDirectorySnapshot(resolvedPath);
                    directoryListPending.set(cacheKey, pending);
                }

                try {
                    const snapshot = await pending;
                    if (snapshot.files.length <= DIRECTORY_LIST_MAX_CACHED_FILES) {
                        directoryListCache.set(cacheKey, snapshot);
                        pruneDirectoryListCache();
                    } else {
                        // 超大目录不缓存，避免主进程内存被多个大目录快照占满。
                        directoryListCache.delete(cacheKey);
                    }
                    return buildDirectoryListResponse(snapshot, knownVersion);
                } finally {
                    if (directoryListPending.get(cacheKey) === pending) {
                        directoryListPending.delete(cacheKey);
                    }
                }
            }

            // depth>1：兼容旧调用。使用异步 readdir + 定期让出事件循环，
            // 避免在 Electron 主进程中同步遍历大仓库造成 UI/Agent 事件流卡死。
            const files = await walkDirectoryAsync(resolvedPath, 1, maxDepth);
            return {
                success: true,
                files,
                totalCount: files.length,
            };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

// ── 搜索文件 ──
    /**
     * 搜索面板的 ripgrep 通道：文件名快速通道 + 内容首行命中。
     *
     * 返回 null 表示 rg 不可用（未随包分发或被禁用），由调用方回退下方原有 JS 遍历实现。
     * 响应结构与旧实现一致：`{ success, results: [{ path, line, content }] }`，
     * 文件名命中 line=0 且 content 为 `[文件名匹配] <name>`。
     */
    async function searchFilesWithRipgrep(
        params: { pattern: string; root?: string; maxResults?: number },
        searchSeq: number,
    ): Promise<{ success: boolean; results?: Array<{ path: string; line: number; content: string }>; error?: string } | null> {
        if (isRipgrepDisabled()) return null;

        const searchPattern = (params.pattern || '').trim().toLowerCase();
        if (!searchPattern) return { success: true, results: [] };

        const resolvedPath = resolveSafePath(params.root || '.', params.root);
        const maxResults = Math.min(Math.max(params.maxResults || 50, 1), 200);
        const aborted = () => searchSeq !== globalActiveSearchSeq;
        const deadlineAt = Date.now() + SEARCH_RG_BUDGET_MS;
        const remaining = () => Math.max(300, deadlineAt - Date.now());
        const negativeGlobs = [
            ...buildSkipGlobs(SEARCH_SKIP_DIRS, BINARY_EXTENSIONS),
            ...[...LOCK_FILES].map((name) => `!${name}`),
        ];

        const results: Array<{ path: string; line: number; content: string }> = [];
        const seenPaths = new Set<string>();

        const listed = await listFilesWithRipgrep({
            root: resolvedPath,
            negativeGlobs,
            maxDepth: 15,
            deadlineMs: remaining(),
            abort: aborted,
            maxFiles: 20_000,
        });
        if (!listed) return null;
        if (aborted()) return { success: false, error: 'SEARCH_ABORTED' };

        const nameMatches = listed.files
            .filter((absolutePath) => isSearchableByPanel(absolutePath, resolvedPath))
            .filter((absolutePath) => path.basename(absolutePath).toLowerCase().includes(searchPattern))
            .sort(compareSearchPaths);
        for (const absolutePath of nameMatches) {
            if (results.length >= maxResults) break;
            if (seenPaths.has(absolutePath)) continue;
            seenPaths.add(absolutePath);
            results.push({ path: absolutePath, line: 0, content: `[文件名匹配] ${path.basename(absolutePath)}` });
        }

        // 单字符查询不做全盘内容扫描（与旧实现一致，避免噪音与耗时）
        if (results.length < maxResults && searchPattern.length >= 2) {
            const contentOutcome = await searchContentsWithRipgrep({
                root: resolvedPath,
                query: searchPattern,
                regex: false,
                caseSensitive: false,
                negativeGlobs,
                maxFileBytes: SEARCH_RG_MAX_FILE_BYTES,
                maxDepth: 15,
                perFileLimit: 1,
                deadlineMs: remaining(),
                abort: aborted,
            });
            if (!contentOutcome) return null;
            if (aborted()) return { success: false, error: 'SEARCH_ABORTED' };

            const matchedFiles = [...contentOutcome.files.keys()]
                .filter((absolutePath) => isSearchableByPanel(absolutePath, resolvedPath))
                .sort(compareSearchPaths);
            for (const absolutePath of matchedFiles) {
                if (results.length >= maxResults) break;
                if (seenPaths.has(absolutePath)) continue;
                const firstLine = (contentOutcome.files.get(absolutePath) ?? [])[0];
                if (!firstLine) continue;
                let decoded: string;
                try {
                    const stat = await fs.promises.stat(absolutePath);
                    if (!stat.isFile() || stat.size === 0 || stat.size > SEARCH_RG_MAX_FILE_BYTES) continue;
                    decoded = await fs.promises.readFile(absolutePath, 'utf-8');
                } catch {
                    continue;
                }
                // 二进制哨兵：前 512 字符含 NUL 直接跳过（与旧实现一致）
                if (decoded.substring(0, 512).includes('\0')) continue;
                const lines = decoded.split('\n');
                const line = lines[firstLine - 1];
                if (typeof line !== 'string' || !line.toLowerCase().includes(searchPattern)) continue;
                seenPaths.add(absolutePath);
                results.push({ path: absolutePath, line: firstLine, content: line.trim().substring(0, 200) });
            }
        }

        return { success: true, results };
    }

    ipcMain.handle('file:search', async (_event, params: {
        pattern: string;
        root?: string;
        maxResults?: number;
    }) => {
const searchSeq = ++globalActiveSearchSeq;
        try {
            // 优先 ripgrep 通道（底层引擎）；返回 null 表示 rg 不可用，继续走下方 JS 回退实现。
            const viaRipgrep = await searchFilesWithRipgrep(params, searchSeq);
            if (viaRipgrep) return viaRipgrep;

            const resolvedPath = resolveSafePath(params.root || '.', params.root);
            const maxResults = Math.min(Math.max(params.maxResults || 50, 1), 200);
            const searchPattern = (params.pattern || '').trim().toLowerCase();
            
            if (!searchPattern) {
                return { success: true, results: [] };
            }

            const results: Array<{ path: string; line: number; content: string }> = [];
            const seenPaths = new Set<string>();
            const contentCandidates: string[] = [];

            // 1. 广度优先异步扫描目录（非阻塞主线程）
            const dirQueue: Array<{ dir: string; depth: number }> = [{ dir: resolvedPath, depth: 0 }];
            const visitedDirs = new Set<string>();
            const maxDepth = 15;
            const maxScannedFiles = 5000; // 最多扫描 5000 个文件，防止超大项目耗时过长
            let scannedFileCount = 0;
            let loopCounter = 0;

            const startTime = Date.now();
            const MAX_SEARCH_TIME_MS = 2500; // 单次搜索最大允许耗时 2.5s

            while (dirQueue.length > 0 && results.length < maxResults) {
                // 如果已有新的搜索请求发起，立即中止当前过期的搜索
                if (searchSeq !== globalActiveSearchSeq) {
                    return { success: false, error: 'SEARCH_ABORTED' };
                }

                // 超时保护
                if (Date.now() - startTime > MAX_SEARCH_TIME_MS) {
                    break;
                }

                const current = dirQueue.shift()!;
                if (visitedDirs.has(current.dir) || current.depth > maxDepth) continue;
                visitedDirs.add(current.dir);

                let entries: fs.Dirent[];
                try {
                    entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
                } catch {
                    continue; // 忽略无权限等目录
                }

                for (const entry of entries) {
                    const fullPath = path.join(current.dir, entry.name);

                    if (entry.isDirectory()) {
                        // 过滤依赖/缓存目录；点目录只跳过未列入工作区白名单的部分，
                        // 保证 .workflow/.rules/.command/.evaluate/.skills/.temp 可被检索
                        if (!shouldSkipSearchDir(entry.name)) {
                            dirQueue.push({ dir: fullPath, depth: current.depth + 1 });
                        }
                    } else if (entry.isFile()) {
                        scannedFileCount++;
                        if (seenPaths.has(fullPath)) continue;

                        const lowerName = entry.name.toLowerCase();
                        // 优先按文件名匹配（快速路径，无需磁盘读内容）
                        if (lowerName.includes(searchPattern)) {
                            seenPaths.add(fullPath);
                            results.push({
                                path: fullPath,
                                line: 0,
                                content: `[文件名匹配] ${entry.name}`,
                            });
                            if (results.length >= maxResults) break;
                        } else {
                            // 收集可能需要进行内容搜索的文本文件候选列表
                            const ext = path.extname(lowerName);
                            if (!BINARY_EXTENSIONS.has(ext) && !LOCK_FILES.has(lowerName)) {
                                contentCandidates.push(fullPath);
                            }
                        }

                        if (scannedFileCount >= maxScannedFiles) break;
                    }
                }

                // 协程让出：每遍历 10 个目录主动让出事件循环，确保 Electron 主线程处理 UI 与 IPC 事件
                loopCounter++;
                if (loopCounter % 10 === 0) {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                }

                if (scannedFileCount >= maxScannedFiles) break;
            }

            // 2. 如果文件名匹配未填满 maxResults，且搜索词长度 >= 2，对候选文件进行内容匹配
            // （单个字符不做全盘内容扫描，避免匹配量过大）
            if (results.length < maxResults && searchPattern.length >= 2 && contentCandidates.length > 0) {
                let contentCheckedCount = 0;
                const MAX_CONTENT_CANDIDATES = 300; // 最多检查 300 个候选文本文件
                const MAX_FILE_SIZE = 256 * 1024; // 大于 256KB 的文件不进行内容全文扫描

                for (const candidatePath of contentCandidates) {
                    if (results.length >= maxResults) break;
                    if (searchSeq !== globalActiveSearchSeq) {
                        return { success: false, error: 'SEARCH_ABORTED' };
                    }
                    if (Date.now() - startTime > MAX_SEARCH_TIME_MS) break;

                    contentCheckedCount++;
                    try {
                        const stat = await fs.promises.stat(candidatePath);
                        if (stat.size > MAX_FILE_SIZE || stat.size === 0) continue;

                        const content = await fs.promises.readFile(candidatePath, 'utf-8');
                        
                        // 快速二进制特征检测（前 512 字节含 NULL 字符则跳过）
                        const sample = content.substring(0, 512);
                        if (sample.includes('\0')) continue;

                        const lines = content.split('\n');
                        for (let i = 0; i < lines.length && results.length < maxResults; i++) {
                            const line = lines[i];
                            if (line.toLowerCase().includes(searchPattern)) {
                                seenPaths.add(candidatePath);
                                results.push({
                                    path: candidatePath,
                                    line: i + 1,
                                    content: line.trim().substring(0, 200),
                                });
                                break; // 每个文件只记录首个命中行
                            }
                        }
                    } catch {
                        // 忽略读取错误
                    }

                    // 每检查 15 个文件让出一次事件循环
                    if (contentCheckedCount % 15 === 0) {
                        await new Promise<void>((resolve) => setImmediate(resolve));
                    }

                    if (contentCheckedCount >= MAX_CONTENT_CANDIDATES) break;
                }
            }

            return { success: true, results };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 获取文件 MD5 ──
    ipcMain.handle('file:md5', async (_event, params: { filePath: string }) => {
        try {
            const resolvedPath = resolveSafePath(params.filePath);
            const crypto = await import('node:crypto');
            const hash = crypto.createHash('md5');
            for await (const chunk of fs.createReadStream(resolvedPath)) {
                hash.update(chunk);
            }
            return { success: true, md5: hash.digest('hex') };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 检查文件/目录是否存在（轻量校验，供 Markdown 链接候选路径解析等场景使用） ──
    ipcMain.handle('file:exists', async (_event, params: {
        filePath: string;
        root?: string;
    }) => {
        try {
            const resolvedPath = resolveSafePath(params.filePath, params.root);
            try {
                await fs.promises.access(resolvedPath);
                return { success: true, exists: true, resolvedPath };
            } catch {
                // 与原 existsSync 契约一致：权限等任何访问失败都视为不存在。
                return { success: true, exists: false, resolvedPath };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 读取二进制文件（base64 编码返回，用于 PDF/图片等非文本预览） ──
    ipcMain.handle('file:readBinary', async (_event, params: {
        filePath: string;
        root?: string;
    }) => {
        try {
            const resolvedPath = resolveSafePath(params.filePath, params.root);

            let stat: fs.Stats;
            try {
                stat = await fs.promises.stat(resolvedPath);
            } catch (error: any) {
                if (error?.code === 'ENOENT') {
                    return { success: false, error: `File not found: ${params.filePath}` };
                }
                throw error;
            }
            if (stat.isDirectory()) {
                return { success: false, error: `Path is a directory: ${params.filePath}` };
            }

            // 50MB 上限，防止主进程 OOM
            if (stat.size > MAX_BINARY_SIZE) {
                return { success: false, error: `File too large (${formatMiB(stat.size)}MB > 50MB)` };
            }

            const buffer = await fs.promises.readFile(resolvedPath);
            const base64 = buffer.toString('base64');

            return {
                success: true,
                base64,
                size: stat.size,
                mimeType: getMimeType(resolvedPath),
            };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 删除文件/目录 ──
    ipcMain.handle('file:delete', async (_event, params: {
        filePath: string;
        root?: string;
    }) => {
        try {
            const resolvedPath = resolveSafePath(params.filePath, params.root);
            try {
                await fs.promises.access(resolvedPath);
            } catch {
                return { success: false, error: 'File not found' };
            }
            const stat = await fs.promises.stat(resolvedPath);
            if (stat.isDirectory()) {
                await fs.promises.rm(resolvedPath, { recursive: true, force: true });
            } else {
                await fs.promises.unlink(resolvedPath);
            }
            return { success: true };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 重命名/移动文件 ──
    ipcMain.handle('file:rename', async (_event, params: {
        oldPath: string;
        newPath: string;
        root?: string;
    }) => {
        try {
            const resolvedOld = resolveSafePath(params.oldPath, params.root);
            const resolvedNew = resolveSafePath(params.newPath, params.root);
            try {
                await fs.promises.access(resolvedOld);
            } catch {
                return { success: false, error: 'Source file not found' };
            }
            // 确保目标目录存在
            const newDir = path.dirname(resolvedNew);
            await fs.promises.mkdir(newDir, { recursive: true });
            await fs.promises.rename(resolvedOld, resolvedNew);
            return { success: true, newPath: resolvedNew };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 列出 JAR/ZIP 内部文件目录 ──
    ipcMain.handle('file:listJar', async (_event, params: {
        jarPath: string;
        innerPath?: string;
        root?: string;
    }) => {
        try {
            const resolvedJarPath = resolveSafePath(params.jarPath, params.root);

            let stat: fs.Stats;
            try {
                stat = await fs.promises.stat(resolvedJarPath);
            } catch (error: any) {
                if (error?.code === 'ENOENT') {
                    return { success: false, error: `JAR file not found: ${params.jarPath}` };
                }
                throw error;
            }
            // 50MB 上限保护主进程内存
            if (stat.size > MAX_BINARY_SIZE) {
                return { success: false, error: `JAR file too large (${formatMiB(stat.size)}MB > 50MB)` };
            }

            const jarBuffer = await fs.promises.readFile(resolvedJarPath);
            const allEntries = parseZipEntries(jarBuffer);

            const innerPath = params.innerPath || '';
            const prefix = innerPath ? (innerPath.endsWith('/') ? innerPath : innerPath + '/') : '';

            const seenDirs = new Set<string>();
            const resultEntries: any[] = [];

            for (const entry of allEntries) {
                if (!entry.name.startsWith(prefix)) continue;
                if (entry.name === prefix) continue;

                const relativePath = entry.name.substring(prefix.length);
                const slashIdx = relativePath.indexOf('/');

                let displayName: string;
                let isDir: boolean;

                if (slashIdx === -1) {
                    displayName = relativePath;
                    isDir = false;
                } else {
                    displayName = relativePath.substring(0, slashIdx);
                    isDir = true;
                }

                if (!displayName) continue;

                const key = `${isDir ? 'D' : 'F'}:${displayName}`;
                if (seenDirs.has(key)) continue;
                seenDirs.add(key);

                resultEntries.push({
                    name: displayName,
                    path: `${params.jarPath}::${prefix}${displayName}${isDir ? '/' : ''}`,
                    type: isDir ? 'directory' : 'file',
                    isDirectory: isDir,
                    isFile: !isDir,
                });
            }

            const files = sortFileEntries(resultEntries);
            return { success: true, files, totalCount: files.length };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    // ── 读取 JAR/ZIP 内部文件内容 ──
    ipcMain.handle('file:readJarEntry', async (_event, params: {
        jarPath: string;
        entryPath: string;
        root?: string;
    }) => {
        try {
            const resolvedJarPath = resolveSafePath(params.jarPath, params.root);

            let stat: fs.Stats;
            try {
                stat = await fs.promises.stat(resolvedJarPath);
            } catch (error: any) {
                if (error?.code === 'ENOENT') {
                    return { success: false, error: `JAR file not found: ${params.jarPath}` };
                }
                throw error;
            }
            if (stat.size > MAX_BINARY_SIZE) {
                return { success: false, error: 'JAR file too large (>50MB)' };
            }

            const jarBuffer = await fs.promises.readFile(resolvedJarPath);
            const allEntries = parseZipEntries(jarBuffer);

            const targetName = params.entryPath.replace(/\\/g, '/');
            const entry = allEntries.find(e => e.name === targetName);

            if (!entry) {
                return { success: false, error: `Entry not found in JAR: ${targetName}` };
            }

            if (entry.isDirectory) {
                return { success: false, error: `Entry is a directory: ${targetName}` };
            }

            const contentBuffer = await readZipEntryContent(jarBuffer, entry);

            // 检测是否为文本内容（简单启发式：前 512 字节不含 NULL 字节）
            const sample = contentBuffer.subarray(0, Math.min(512, contentBuffer.length));
            const isBinary = sample.includes(0);

            // 文本与普通文件读取一致限 2.5MB；二进制沿用 50MB 上限。
            if (!isBinary && contentBuffer.length > MAX_UI_READ_SIZE) {
                throw jarEntrySizeError(targetName, contentBuffer.length, MAX_UI_READ_SIZE, 'text');
            }

            if (isBinary) {
                const base64 = contentBuffer.toString('base64');
                return {
                    success: true,
                    content: `[BINARY] 此文件为二进制内容（${entry.uncompressedSize} bytes），无法以文本形式显示。\n` +
                             `Base64 编码（前 2000 字符）:\n${base64.substring(0, 2000)}`,
                    encoding: 'base64',
                    lineCount: 1,
                    isBinary: true,
                    entryPath: targetName,
                };
            }

            const textContent = contentBuffer.toString('utf-8');
            return {
                success: true,
                content: textContent,
                encoding: 'utf-8',
                lineCount: textContent.split('\n').length,
                isBinary: false,
                entryPath: targetName,
            };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    });

    console.log('[FileIPC] File IPC handlers registered');
}
