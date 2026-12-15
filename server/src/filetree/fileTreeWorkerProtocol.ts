export const FILE_TREE_WORKER_PROTOCOL_VERSION = 1;
export interface FileTreeNode {
    name: string;
    path: string;
    isDirectory: boolean;
    children?: FileTreeNode[];
    isOpen?: boolean;
    lockedBy?: string | null;
    jarBase?: string;
}
export interface FileTreeNewItem {
    type: 'file' | 'folder';
    parentPath: string;
}
export type FileTreeRow = {
    kind: 'node';
    node: FileTreeNode;
    depth: number;
} | { kind: 'new-item';
    depth: number;
};
export interface FileTreeRefreshUpdate {
    path: string;
    children: FileTreeNode[];
}
export type FileTreeComputeOperation = {
    type: 'refresh';
    nodes: FileTreeNode[];
    parentPath: string;
    children: FileTreeNode[];
} | { type: 'refresh-many';
    nodes: FileTreeNode[];
    updates: FileTreeRefreshUpdate[];
} | { type: 'toggle';
    nodes: FileTreeNode[];
    nodePath: string;
    isOpen: boolean;
} | { type: 'set-children';
    nodes: FileTreeNode[];
    nodePath: string;
    children: FileTreeNode[];
} | { type: 'flatten';
    nodes: FileTreeNode[];
    newItem?: FileTreeNewItem | null;
} | { type: 'collect-open';
    nodes: FileTreeNode[];
    maxPaths: number;
} | { type: 'find';
    nodes: FileTreeNode[];
    path: string;
    normalized?: boolean;
};
export interface FileTreeMutationResult {
    nodes: FileTreeNode[];
    changed: boolean;
}
export interface FileTreeComputeRequest {
    workspaceRoot: string;
    operation: FileTreeComputeOperation;
}
export type FileTreeComputeResult = FileTreeMutationResult | FileTreeRow[] | string[] | FileTreeNode | null;
export type MainToFileTreeWorkerMessage = {
    type: 'filetree.compute';
    requestId: string;
    params: FileTreeComputeRequest;
} | { type: 'filetree.shutdown';
};
export type FileTreeWorkerToMainMessage = {
    type: 'worker.ready';
    protocolVersion: number;
    pid: number;
} | { type: 'filetree.compute.result';
    requestId: string;
    result: FileTreeComputeResult;
} | { type: 'worker.error';
    requestId?: string;
    message: string;
};
export function isFileTreeNode(value: unknown): value is FileTreeNode { if (!value || typeof value !== 'object')
        return false;
    const node = value as FileTreeNode;
    return typeof node.name === 'string' && typeof node.path === 'string'
        && typeof node.isDirectory === 'boolean'
        && (node.children === undefined || (Array.isArray(node.children) && node.children.every(isFileTreeNode)));
}
export function isFileTreeComputeRequest(value: unknown): value is FileTreeComputeRequest {
    if (!value || typeof value !== 'object')
        return false;
    const request = value as FileTreeComputeRequest;
    if (typeof request.workspaceRoot !== 'string' || !request.workspaceRoot.trim())
        return false;
    const operation = request.operation;
    if (!operation || typeof operation !== 'object' || !Array.isArray(operation.nodes)
        || !operation.nodes.every(isFileTreeNode))
        return false;
    switch (operation.type) { case 'refresh':
            return typeof operation.parentPath === 'string' && Array.isArray(operation.children)
                && operation.children.every(isFileTreeNode);
        case 'refresh-many':
            return Array.isArray(operation.updates) && operation.updates.every(update => typeof update.path === 'string' && Array.isArray(update.children)
                && update.children.every(isFileTreeNode));
        case 'toggle': return typeof operation.nodePath === 'string' && typeof operation.isOpen === 'boolean';
        case 'set-children': return typeof operation.nodePath === 'string' && Array.isArray(operation.children)
            && operation.children.every(isFileTreeNode);
        case 'flatten': return operation.newItem == null || (typeof operation.newItem.parentPath === 'string'
            && (operation.newItem.type === 'file' || operation.newItem.type === 'folder'));
        case 'collect-open': return Number.isInteger(operation.maxPaths) && operation.maxPaths > 0;
        case 'find': return typeof operation.path === 'string';
        default: return false;
    }
}
export function isMainToFileTreeWorkerMessage(value: unknown): value is MainToFileTreeWorkerMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as MainToFileTreeWorkerMessage;
    if (message.type === 'filetree.shutdown')
        return true;
    return message.type === 'filetree.compute'
        && typeof message.requestId === 'string' && message.requestId.length > 0
        && isFileTreeComputeRequest(message.params);
}
export function isFileTreeWorkerToMainMessage(value: unknown): value is FileTreeWorkerToMainMessage {
    if (!value || typeof value !== 'object')
        return false;
    const message = value as FileTreeWorkerToMainMessage;
    if (message.type === 'worker.ready') {
        return message.protocolVersion === FILE_TREE_WORKER_PROTOCOL_VERSION && Number.isInteger(message.pid);
    }
    if (message.type === 'worker.error')
        return typeof message.message === 'string';
    return message.type === 'filetree.compute.result' && typeof message.requestId === 'string'
        && Object.prototype.hasOwnProperty.call(message, 'result');
}
