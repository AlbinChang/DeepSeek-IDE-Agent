import { GitService } from '@/services/GitService.js';
import type { AnalyzedGitDiffResult, GitDiffAnalysis, GitDiffConflict, GitDiffFileReview, GitDiffHunk, GitDiffWorkerOperation, } from './gitDiffWorkerProtocol.js';
export class GitDiffStaleError extends Error {
    readonly code = 'GIT_DIFF_STALE';
    constructor(message = 'The diff no longer matches the current content') { super(message); this.name = 'GitDiffStaleError'; }
}
function splitLines(content: string): string[] { return content.split(/\r\n|\n|\r/); }
function hunkId(filePath: string, index: number): string { return `${filePath}:hunk:${index}`; }
function parseConflicts(content: string): GitDiffConflict[] { if (!content.includes('<<<<<<<'))
        return [];
    const lines = splitLines(content);
    const conflicts: GitDiffConflict[] = [];
    let start = -1;
    let separator = -1;
    for (let index = 0; index < lines.length; index++) { if (lines[index].startsWith('<<<<<<<')) { start = index;
            separator = -1;
            continue;
        }
        if (start >= 0 && separator < 0 && lines[index].startsWith('=======')) { separator = index;
            continue;
        }
        if (start >= 0 && separator >= 0 && lines[index].startsWith('>>>>>>>')) { conflicts.push({
                id: `conflict:${conflicts.length}`,
                startLine: start + 1, endLine: index + 1, ours: lines.slice(start + 1, separator),
                theirs: lines.slice(separator + 1, index), });
            start = -1;
            separator = -1;
        }
    }
    return conflicts;
}
function makeHunk(filePath: string, index: number, originalStart: number, originalLines: string[], modifiedStart: number, modifiedLines: string[], header?: string): GitDiffHunk {
    return { id: hunkId(filePath, index), filePath,
        originalStart, originalEnd: originalLines.length ? originalStart + originalLines.length - 1 : Math.max(0, originalStart - 1),
        modifiedStart, modifiedEnd: modifiedLines.length ? modifiedStart + modifiedLines.length - 1 : Math.max(0, modifiedStart - 1),
        originalLines, modifiedLines,
        header: header || `@@ -${originalStart},${originalLines.length} +${modifiedStart},${modifiedLines.length} @@`,
    };
}
const MYERS_MAX_EDITS = 1024;
type LineEdit = 'equal' | 'delete' | 'insert';
/** Cheap frequency lower bound: if even unordered matches require more edits, Myers cannot succeed. */
function exceedsEditBudget(a: string[], b: string[], budget: number): boolean {
    const counts = new Map<string, number>();
    for (const line of a)
        counts.set(line, (counts.get(line) || 0) + 1);
    let matched = 0;
    for (const line of b) { const remaining = counts.get(line);
        if (remaining && remaining > 0) { counts.set(line, remaining - 1);
            matched++;
        }
    }
    return (a.length - matched) + (b.length - matched) > budget;
}
/** Myers O(ND) edit script; returns undefined once the edit distance exceeds maxEdits. */
function myersEditScript(a: string[], b: string[], maxEdits: number): LineEdit[] | undefined {
    const n = a.length;
    const m = b.length;
    const max = Math.min(n + m, maxEdits);
    const offset = max;
    const frontier = new Int32Array(2 * max + 1);
    const trace: Int32Array[] = [];
    let finalD = -1;
    for (let d = 0; d <= max; d++) {
        trace.push(frontier.slice());
        for (let k = -d; k <= d; k += 2) {
            const index = offset + k;
            let x: number;
            if (k === -d || (k !== d && frontier[index - 1] < frontier[index + 1]))
                x = frontier[index + 1];
            else
                x = frontier[index - 1] + 1;
            let y = x - k;
            while (x < n && y < m && a[x] === b[y]) { x++;
                y++;
            }
            frontier[index] = x;
            if (x >= n && y >= m) { finalD = d;
                break;
            }
        }
        if (finalD >= 0)
            break;
    }
    if (finalD < 0)
        return undefined;
    const ops: LineEdit[] = [];
    let x = n;
    let y = m;
    for (let d = finalD; d > 0; d--) {
        const previous = trace[d];
        const k = x - y;
        const previousK = k === -d || (k !== d && previous[offset + k - 1] < previous[offset + k + 1]) ? k + 1 : k - 1;
        const previousX = previous[offset + previousK];
        const previousY = previousX - previousK;
        while (x > previousX && y > previousY) { ops.push('equal');
            x--;
            y--;
        }
        if (x === previousX) { ops.push('insert');
            y--;
        } else { ops.push('delete');
            x--;
        }
    }
    while (x > 0 && y > 0) { ops.push('equal');
        x--;
        y--;
    }
    ops.reverse();
    return ops;
}
function hunksFromEditScript(filePath: string, prefix: number, middleA: string[], middleB: string[], ops: readonly LineEdit[]): GitDiffHunk[] {
    const hunks: GitDiffHunk[] = [];
    let oldLine = prefix + 1;
    let newLine = prefix + 1;
    let ai = 0;
    let bi = 0;
    let open = false;
    let oldStart = 0;
    let newStart = 0;
    let oldLines: string[] = [];
    let newLines: string[] = [];
    const flush = () => { if (!open)
            return;
        hunks.push(makeHunk(filePath, hunks.length, oldStart, oldLines, newStart, newLines));
        oldLines = [];
        newLines = [];
        open = false;
    };
    for (const op of ops) {
        if (op === 'equal') { flush();
            ai++;
            bi++;
            oldLine++;
            newLine++;
            continue;
        }
        if (!open) { open = true;
            oldStart = oldLine;
            newStart = newLine;
        }
        if (op === 'delete') { oldLines.push(middleA[ai++]);
            oldLine++;
        } else { newLines.push(middleB[bi++]);
            newLine++;
        }
    }
    flush();
    return hunks;
}
/**
 * Myers O(ND) handles the usual scattered edits without an N*M matrix and keeps
 * every unchanged line as a hunk boundary. Above the edit cap it falls back to
 * the bounded LCS matrix, and dense regions degrade to one exact replacement.
 */
function diffWithoutPatch(filePath: string, original: string, modified: string): GitDiffHunk[] {
    const a = splitLines(original);
    const b = splitLines(modified);
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix])
        prefix++;
    let suffix = 0;
    while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix])
        suffix++;
    const middleA = a.slice(prefix, a.length - suffix);
    const middleB = b.slice(prefix, b.length - suffix);
    if (!middleA.length && !middleB.length)
        return [];
    if (!middleA.length || !middleB.length)
        return [makeHunk(filePath, 0, prefix + 1, middleA, prefix + 1, middleB)];
    if (!exceedsEditBudget(middleA, middleB, MYERS_MAX_EDITS)) { const script = myersEditScript(middleA, middleB, MYERS_MAX_EDITS);
        if (script)
            return hunksFromEditScript(filePath, prefix, middleA, middleB, script);
    }
    const cells = (middleA.length + 1) * (middleB.length + 1);
    if (cells > 4000000)
        return [makeHunk(filePath, 0, prefix + 1, middleA, prefix + 1, middleB)];
    const width = middleB.length + 1;
    const table = new Uint32Array(cells);
    for (let i = middleA.length - 1; i >= 0; i--) { for (let j = middleB.length - 1; j >= 0; j--) {
            table[i * width + j] = middleA[i] === middleB[j]
                ? table[(i + 1) * width + j + 1] + 1
                : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
        }
    }
    const hunks: GitDiffHunk[] = [];
    let i = 0, j = 0, oldLine = prefix + 1, newLine = prefix + 1;
    const flush = (oldLines: string[], newLines: string[], oldStart: number, newStart: number) => {
        if (oldLines.length || newLines.length)
            hunks.push(makeHunk(filePath, hunks.length, oldStart, oldLines, newStart, newLines));
    };
    while (i < middleA.length || j < middleB.length) {
        if (i < middleA.length && j < middleB.length && middleA[i] === middleB[j]) { i++;
            j++;
            oldLine++;
            newLine++;
            continue;
        }
        const oldStart = oldLine, newStart = newLine;
        const oldLines: string[] = [], newLines: string[] = [];
        while (i < middleA.length || j < middleB.length) {
            if (i < middleA.length && j < middleB.length && middleA[i] === middleB[j])
                break;
            if (j < middleB.length && (i === middleA.length || table[i * width + j + 1] >= table[(i + 1) * width + j])) {
                newLines.push(middleB[j++]);
                newLine++;
            } else if (i < middleA.length) { oldLines.push(middleA[i++]);
                oldLine++;
            }
        }
        flush(oldLines, newLines, oldStart, newStart);
    }
    return hunks;
}
function cleanPatchPath(value: string): string { const path = value.trim().replace(/^"|"$/g, '');
    return path.replace(/^[ab]\//, '').replace(/\\"/g, '"');
}
function parsePatch(patch: string, fallbackPath: string): GitDiffFileReview[] { const lines = splitLines(patch);
    const files: GitDiffFileReview[] = [];
    const patchLines = new Map<GitDiffFileReview, string[]>();
    const createFile = (filePath: string): GitDiffFileReview => {
        const next: GitDiffFileReview = { path: filePath, patch: '', hunks: [], additions: 0, deletions: 0 };
        patchLines.set(next, []);
        files.push(next);
        return next;
    };
    let file: GitDiffFileReview | undefined;
    let hunk: GitDiffHunk | undefined;
    let oldCursor = 0, newCursor = 0;
    const finishHunk = () => { hunk = undefined; };
    for (const line of lines) {
        if (line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
            finishHunk();
            const match = line.match(/^diff --git (.*?) (.*)$/);
            file = createFile(match ? cleanPatchPath(match[2]) : fallbackPath);
            continue;
        }
        if (!file) { if (!line.startsWith('@@'))
                continue;
            file = createFile(fallbackPath);
        }
        // 用数组收集再 join：避免大 patch 逐行 += 生成深层 rope 字符串并在 IPC 序列化时反复展平。
        const linesForFile = patchLines.get(file)!;
        linesForFile.push(line);
        if (line.startsWith('rename from ')) { file.oldPath = cleanPatchPath(line.slice(12));
            continue;
        }
        if (line.startsWith('rename to ')) { file.path = cleanPatchPath(line.slice(10));
            continue;
        }
        if (line.startsWith('--- ')) { if (file.hunks.length === 0 && !line.startsWith('--- /dev/null'))
                file.oldPath = cleanPatchPath(line.slice(4).split('\t')[0]);
            continue;
        }
        if (line.startsWith('+++ ')) { if (!line.startsWith('+++ /dev/null'))
                file.path = cleanPatchPath(line.slice(4).split('\t')[0]);
            continue;
        }
        if (line.charCodeAt(0) === 64) {
            const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
            if (match) { const oldRaw = Number(match[1]), oldCount = match[2] === undefined ? 1 : Number(match[2]);
                const newRaw = Number(match[3]), newCount = match[4] === undefined ? 1 : Number(match[4]);
                oldCursor = oldCount ? oldRaw : oldRaw + 1;
                newCursor = newCount ? newRaw : newRaw + 1;
                hunk = { id: hunkId(file.path, file.hunks.length), filePath: file.path,
                    originalStart: oldCursor, originalEnd: oldCount ? oldRaw + oldCount - 1 : oldRaw,
                    modifiedStart: newCursor, modifiedEnd: newCount ? newRaw + newCount - 1 : newRaw,
                    originalLines: [], modifiedLines: [], header: line };
                file.hunks.push(hunk);
                continue;
            }
            // Combined diff markers (diff --cc) are retained as patch text but not treated as normal +/- lines.
            if (line.startsWith('@@@')) { finishHunk();
                continue;
            }
        }
        if (!hunk || line.startsWith('\\ No newline'))
            continue;
        if (line.startsWith(' ')) { hunk.originalLines.push(line.slice(1));
            hunk.modifiedLines.push(line.slice(1));
            oldCursor++;
            newCursor++;
        } else if (line.startsWith('-')) { hunk.originalLines.push(line.slice(1));
            file.deletions++;
            oldCursor++;
        } else if (line.startsWith('+')) { hunk.modifiedLines.push(line.slice(1));
            file.additions++;
            newCursor++;
        } else
            finishHunk();
    }
    for (const fileReview of files) { fileReview.patch = (patchLines.get(fileReview) || []).join('\n');
    }
    return files;
}
export function analyzeGitDiff(params: { path: string;
    original: string;
    modified: string;
    patch?: string;
    truncated?: boolean;
}): GitDiffAnalysis { const files = params.patch !== undefined && params.patch.length > 0
        ? parsePatch(params.patch, params.path)
        : [{ path: params.path, patch: '', hunks: diffWithoutPatch(params.path, params.original, params.modified), additions: 0, deletions: 0 }];
    if (!params.patch) { for (const file of files) {
            file.deletions = file.hunks.reduce((sum, hunk) => sum + hunk.originalLines.length, 0);
            file.additions = file.hunks.reduce((sum, hunk) => sum + hunk.modifiedLines.length, 0);
        }
    }
    return { files, hunks: files.flatMap(file => file.hunks), conflicts: parseConflicts(params.modified),
        additions: files.reduce((sum, file) => sum + file.additions, 0),
        deletions: files.reduce((sum, file) => sum + file.deletions, 0), truncated: params.truncated === true, };
}
interface LineSegment {
    text: string;
    eol: string;
}
/** 拆成「行文本 + 该行原行尾」：混合行尾的文件整体按一种 EOL 重排会改写无关行。 */
function splitLineSegments(content: string): LineSegment[] { const parts = content.split(/(\r\n|\n|\r)/);
    const segments: LineSegment[] = [];
    for (let index = 0; index < parts.length; index += 2) {
        segments.push({ text: parts[index], eol: parts[index + 1] ?? '' });
    }
    return segments;
}
function mutateLines(content: string, startLine: number, expected: string[], replacement: string[]): string {
    const segments = splitLineSegments(content);
    const start = startLine - 1;
    if (start < 0 || start > segments.length)
        throw new GitDiffStaleError();
    const replaced = segments.slice(start, start + expected.length);
    const actual = replaced.map((segment) => segment.text);
    if (actual.length !== expected.length || actual.join('\n') !== expected.join('\n'))
        throw new GitDiffStaleError();
    const fallbackEol = content.includes('\r\n') ? '\r\n' : content.includes('\r') ? '\r' : '\n';
    let anchorEol = replaced[0]?.eol || segments[start - 1]?.eol || fallbackEol;
    let lastEol = replaced.length ? replaced[replaced.length - 1].eol : anchorEol;
    if (!replaced.length && start > 0 && segments[start - 1]?.eol === '') {
        // 在「末尾没有换行」的行之后插入：先给该行补上行尾，新插入的末行保持无行尾（与原 join 语义一致）
        segments[start - 1] = { ...segments[start - 1], eol: fallbackEol };
        anchorEol = fallbackEol;
        lastEol = '';
    }
    const next: LineSegment[] = replacement.map((text, index) => ({ text,
        // 每行沿用被替换行的行尾；末行沿用原末行（可能为空串，表示文件末尾没有换行）
        eol: index < replacement.length - 1 ? (replaced[index]?.eol || anchorEol) : lastEol, }));
    if (!replacement.length && replaced.length && lastEol === '' && start > 0) {
        // 删掉文件末行（原本没有行尾）时，前一行也不该凭空多出换行
        segments[start - 1] = { ...segments[start - 1], eol: '' };
    }
    segments.splice(start, replaced.length, ...next);
    return segments.map((segment) => segment.text + segment.eol).join('');
}
export function applyGitDiffHunk(params: { original: string;
    content: string;
    hunk: GitDiffHunk;
}): string {
    return mutateLines(params.content, params.hunk.modifiedStart, params.hunk.modifiedLines, params.hunk.originalLines);
}
export function resolveGitDiffConflict(params: { content: string;
    conflict: GitDiffConflict;
    choice: 'ours' | 'theirs' | 'both';
}): string { const conflict = params.conflict;
    const lines = splitLines(params.content);
    const start = conflict.startLine - 1;
    const end = conflict.endLine;
    if (start < 0 || end > lines.length || !lines[start]?.startsWith('<<<<<<<') || !lines[end - 1]?.startsWith('>>>>>>>'))
        throw new GitDiffStaleError();
    const block = lines.slice(start, end);
    const separator = block.findIndex(line => line.startsWith('======='));
    if (separator < 0 || block.slice(1, separator).join('\n') !== conflict.ours.join('\n')
        || block.slice(separator + 1, -1).join('\n') !== conflict.theirs.join('\n'))
        throw new GitDiffStaleError();
    const replacement = params.choice === 'ours' ? conflict.ours : params.choice === 'theirs' ? conflict.theirs : [...conflict.ours, ...conflict.theirs];
    return mutateLines(params.content, conflict.startLine, block, replacement);
}
export type GitDiffLoader = typeof GitService.getDiff;
export class GitDiffWorkerCore {
    constructor(private readonly loadDiff: GitDiffLoader = params => GitService.getDiff(params)) { }
    async execute(workspaceRoot: string, operation: GitDiffWorkerOperation): Promise<AnalyzedGitDiffResult | GitDiffAnalysis | {
        content: string;
        analysis: GitDiffAnalysis;
    }> { if (operation.type === 'load') {
            const result = await this.loadDiff({ root: workspaceRoot, path: operation.path, scope: operation.scope,
                commitHash: operation.commitHash, revision: operation.revision });
            const analysis = analyzeGitDiff({ path: result.path, original: result.original.content, modified: result.modified.content,
                patch: result.patch, truncated: result.original.truncated || result.modified.truncated });
            return { ...result, analysis };
        }
        if (operation.type === 'analyze')
            return analyzeGitDiff(operation);
        const content = operation.type === 'apply-hunk' ? applyGitDiffHunk(operation) : resolveGitDiffConflict(operation);
        const analysis = analyzeGitDiff({ path: operation.path, original: operation.original, modified: content });
        return { content, analysis };
    }
}
