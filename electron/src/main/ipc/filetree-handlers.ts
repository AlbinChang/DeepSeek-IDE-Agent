/** 文件树 IPC：只做协议校验与转发，所有树计算留在 utilityProcess。 */
import type { IpcMain } from 'electron';
import { isFileTreeComputeRequest, type FileTreeComputeRequest } from '@/filetree/fileTreeWorkerProtocol.js';
import { getFileTreeWorkerClient } from '../filetree/filetree-runtime.js';

export function registerFileTreeIpc(ipcMain: IpcMain): void {
    ipcMain.handle('filetree:compute', async (_event, params: FileTreeComputeRequest) => {
        if (!isFileTreeComputeRequest(params)) {
            return { success: false, error: 'Invalid file tree compute request' };
        }
        try {
            const result = await getFileTreeWorkerClient().compute(params);
            return { success: true, result };
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
}
