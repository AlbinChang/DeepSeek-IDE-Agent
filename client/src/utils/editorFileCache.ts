import { normalizeFilePath } from './path';
interface MonacoUriLike {
    scheme: string;
    path: string;
    fsPath: string;
}
/**
 * Stable identity shared by content, saved-content and saved-version caches.
 * Paths inside a workspace become relative; Windows paths are case-insensitive.
 */
export function normalizeEditorCacheKey(filePath: string, workspaceRoot?: string | null): string {
    const normalized = normalizeFilePath(filePath, workspaceRoot);
    const windowsPath = /^[a-zA-Z]:/.test(String(workspaceRoot || filePath).replace(/\\/g, '/'));
    return windowsPath ? normalized.toLowerCase() : normalized;
}
/** Use fsPath for file models: uri.path is URL-style and is not a Windows file path. */
export function getMonacoModelFilePath(uri: MonacoUriLike): string { if (uri.scheme !== 'file')
        return '';
    return uri.fsPath || decodeURIComponent(uri.path).replace(/^\/+/, '');
}
