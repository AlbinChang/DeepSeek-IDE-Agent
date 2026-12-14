import { sortFileEntries } from '../utils/FileOrdering.js';
import type {
    FileTreeComputeOperation,
    FileTreeComputeResult,
    FileTreeMutationResult,
    FileTreeNewItem,
    FileTreeNode,
    FileTreeRefreshUpdate,
    FileTreeRow,
} from './fileTreeWorkerProtocol.js';

const AUTO_REFRESH_SKIP_SEGMENTS = new Set([
    'node_modules', '.git', 'dist', 'build', '.ide-agent',
    '.llm-request', '.llm_response',
]);

const isArchiveFile = (name: string): boolean => {
    const lower = name.toLowerCase();
    return lower.endsWith('.jar') || lower.endsWith('.war') || lower.endsWith('.ear') || lower.endsWith('.zip');
};

const shouldSkipAutoRefreshPath = (targetPath: string): boolean => {
    const segments = targetPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return segments.some(segment => AUTO_REFRESH_SKIP_SEGMENTS.has(segment));
};

const sortFileNodes = (nodes: FileTreeNode[]): FileTreeNode[] => sortFileEntries(nodes);

const normalizePathForCompare = (value: string): string =>
    value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function areNodeListsEqual(left: FileTreeNode[], right: FileTreeNode[]): boolean {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
        if (left[index].path !== right[index].path
            || left[index].name !== right[index].name
            || left[index].isDirectory !== right[index].isDirectory) return false;
    }
    return true;
}

function mergeNodes(oldNodes: FileTreeNode[], newNodes: FileTreeNode[]): { nodes: FileTreeNode[]; changed: boolean } {
    const oldByPath = new Map(oldNodes.map(node => [node.path, node]));
    let changed = oldNodes.length !== newNodes.length;
    const merged = newNodes.map((newNode, index) => {
        const oldNode = oldByPath.get(newNode.path);
        if (!oldNode) {
            changed = true;
            return newNode;
        }
        if (oldNode.name !== newNode.name || oldNode.isDirectory !== newNode.isDirectory
            || oldNodes[index]?.path !== newNode.path) changed = true;
        const sameStructure = oldNode.name === newNode.name && oldNode.isDirectory === newNode.isDirectory;
        const next = sameStructure ? oldNode : { ...oldNode, ...newNode };
        if (next.isOpen && oldNode.children) next.children = oldNode.children;
        return next;
    });
    if (!changed) return { nodes: oldNodes, changed: false };
    return { nodes: sortFileNodes(merged), changed: true };
}

function updateNodeAtPath(
    nodes: FileTreeNode[],
    targetPath: string,
    update: (node: FileTreeNode) => { node: FileTreeNode; changed: boolean },
): { nodes: FileTreeNode[]; changed: boolean } {
    let changed = false;
    const next = nodes.map(node => {
        if (node.path === targetPath) {
            const updated = update(node);
            if (updated.changed) changed = true;
            return updated.node;
        }
        if (!node.children) return node;
        const childResult = updateNodeAtPath(node.children, targetPath, update);
        if (!childResult.changed) return node;
        changed = true;
        return { ...node, children: childResult.nodes };
    });
    return changed ? { nodes: next, changed: true } : { nodes, changed: false };
}

function refreshDirectory(nodes: FileTreeNode[], parentPath: string, children: FileTreeNode[]): FileTreeMutationResult {
    if (parentPath === '.') return mergeNodes(nodes, children);
    const result = updateNodeAtPath(nodes, parentPath, node => {
        const merged = mergeNodes(node.children || [], children);
        return merged.changed
            ? { node: { ...node, children: merged.nodes }, changed: true }
            : { node, changed: false };
    });
    return { nodes: result.nodes, changed: result.changed };
}

/**
 * 判断多个目录能否在同一遍遍历中合并。
 *
 * 第 74 轮：原实现是两两 `startsWith` 比较（O(n²)，2000 个目录约 200 万次前缀比较）。
 * 改为「路径集合 + 祖先链查找」：每个目录只检查自己的祖先前缀是否也在集合里，
 * 复杂度 O(n·depth)，判定语义完全不变（任一对存在父子关系即退回逐条刷新）。
 */
export function canRefreshManyInOnePass(updates: FileTreeRefreshUpdate[]): boolean {
    const paths = Array.from(new Set(updates.map(update => normalizePathForCompare(update.path))));
    if (paths.includes('.')) return false;
    const pathSet = new Set(paths);
    for (const current of paths) {
        const segments = current.split('/').filter(Boolean);
        // 父子目录的合并结果依赖先后顺序，退回逐条刷新。
        for (let index = 1; index < segments.length; index++) {
            if (pathSet.has(segments.slice(0, index).join('/'))) return false;
        }
    }
    return true;
}

/** 无父子关系的多个目录可在同一遍遍历中合并，避免每个目录都全树扫描。 */
function refreshIndependentDirectories(
    nodes: FileTreeNode[],
    updates: FileTreeRefreshUpdate[],
): FileTreeMutationResult {
    const updatesByPath = new Map<string, FileTreeRefreshUpdate[]>();
    for (const update of updates) {
        const bucket = updatesByPath.get(update.path);
        if (bucket) bucket.push(update);
        else updatesByPath.set(update.path, [update]);
    }

    const visit = (currentNodes: FileTreeNode[]): FileTreeMutationResult => {
        let changed = false;
        const next = currentNodes.map(node => {
            let nextNode = node;
            let nodeChanged = false;
            const ownUpdates = updatesByPath.get(node.path);
            if (ownUpdates) {
                for (const update of ownUpdates) {
                    const merged = mergeNodes(nextNode.children || [], update.children);
                    if (!merged.changed) continue;
                    nextNode = { ...nextNode, children: merged.nodes };
                    nodeChanged = true;
                }
            }
            if (nextNode.children?.length) {
                const childResult = visit(nextNode.children);
                if (childResult.changed) {
                    nextNode = { ...nextNode, children: childResult.nodes };
                    nodeChanged = true;
                }
            }
            if (nodeChanged) changed = true;
            return nextNode;
        });
        return changed ? { nodes: next, changed: true } : { nodes: currentNodes, changed: false };
    };

    return visit(nodes);
}

function toggleNode(nodes: FileTreeNode[], nodePath: string, isOpen: boolean): FileTreeMutationResult {
    return updateNodeAtPath(nodes, nodePath, node => node.isOpen === isOpen
        ? { node, changed: false }
        : { node: { ...node, isOpen }, changed: true });
}

function setChildren(nodes: FileTreeNode[], nodePath: string, children: FileTreeNode[]): FileTreeMutationResult {
    const sorted = sortFileNodes(children);
    return updateNodeAtPath(nodes, nodePath, node => areNodeListsEqual(node.children || [], sorted)
        ? { node, changed: false }
        : { node: { ...node, children: sorted }, changed: true });
}

function flattenVisibleRows(nodes: FileTreeNode[], newItem?: FileTreeNewItem | null): FileTreeRow[] {
    const rows: FileTreeRow[] = [];
    type Frame = { kind: 'nodes'; nodes: FileTreeNode[]; index: number; depth: number }
        | { kind: 'new-item'; depth: number };
    const stack: Frame[] = [{ kind: 'nodes', nodes, index: 0, depth: 0 }];
    while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.kind === 'new-item') {
            rows.push({ kind: 'new-item', depth: frame.depth });
            stack.pop();
            continue;
        }
        if (frame.index >= frame.nodes.length) {
            stack.pop();
            continue;
        }
        const node = frame.nodes[frame.index++];
        rows.push({ kind: 'node', node, depth: frame.depth });
        if (!(node.isDirectory || isArchiveFile(node.name)) || !node.isOpen) continue;
        if (newItem && newItem.parentPath === node.path && !node.jarBase) {
            stack.push({ kind: 'new-item', depth: frame.depth + 1 });
        }
        if (node.children?.length) {
            stack.push({ kind: 'nodes', nodes: node.children, index: 0, depth: frame.depth + 1 });
        }
    }
    if (newItem?.parentPath === '.') rows.push({ kind: 'new-item', depth: 0 });
    return rows;
}

function collectOpenPaths(nodes: FileTreeNode[], maxPaths: number): string[] {
    const result: string[] = [];
    const stack = [...nodes].reverse();
    while (stack.length > 0 && result.length < maxPaths) {
        const node = stack.pop()!;
        if (node.jarBase) continue;
        if (node.isDirectory && node.isOpen && !shouldSkipAutoRefreshPath(node.path)) result.push(node.path);
        if (node.children?.length) {
            for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]);
        }
    }
    return result;
}

function findNode(nodes: FileTreeNode[], targetPath: string, normalized: boolean): FileTreeNode | null {
    const target = normalized ? normalizePathForCompare(targetPath) : targetPath;
    const stack = [...nodes].reverse();
    while (stack.length > 0) {
        const node = stack.pop()!;
        if ((normalized ? normalizePathForCompare(node.path) : node.path) === target) return node;
        if (node.children?.length) {
            for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]);
        }
    }
    return null;
}

export function computeFileTree(operation: FileTreeComputeOperation): FileTreeComputeResult {
    switch (operation.type) {
        case 'refresh':
            return refreshDirectory(operation.nodes, operation.parentPath, operation.children);
        case 'refresh-many': {
            const updates = operation.updates as FileTreeRefreshUpdate[];
            if (canRefreshManyInOnePass(updates)) {
                return refreshIndependentDirectories(operation.nodes, updates);
            }
            // 含根目录或父子目录时保持原有顺序语义，避免合并顺序影响展开节点结构。
            let nodes = operation.nodes;
            let changed = false;
            for (const update of updates) {
                const result = refreshDirectory(nodes, update.path, update.children);
                nodes = result.nodes;
                changed = changed || result.changed;
            }
            return { nodes, changed };
        }
        case 'toggle':
            return toggleNode(operation.nodes, operation.nodePath, operation.isOpen);
        case 'set-children':
            return setChildren(operation.nodes, operation.nodePath, operation.children);
        case 'flatten':
            return flattenVisibleRows(operation.nodes, operation.newItem);
        case 'collect-open':
            return collectOpenPaths(operation.nodes, operation.maxPaths);
        case 'find':
            return findNode(operation.nodes, operation.path, operation.normalized === true);
        default: {
            const exhaustive: never = operation;
            throw new Error(`Unsupported file tree operation: ${JSON.stringify(exhaustive)}`);
        }
    }
}
