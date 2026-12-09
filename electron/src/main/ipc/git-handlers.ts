/**
 * Git IPC 薄适配层。
 * 真实仓库操作统一由 server/GitService 执行，避免 Electron 与 Server 两套状态语义漂移。
 */
import { IpcMain } from 'electron';
import * as path from 'node:path';
import { PROJECT_ROOT } from '../index.js';
import type { GitStatusPageParams } from '@/types/git.js';

function resolveRepoPath(root?: string): string {
    const resolved = path.resolve(root || PROJECT_ROOT);
    if (!path.isAbsolute(resolved)) throw new Error('Git 工作区必须使用绝对路径');
    return resolved;
}

async function getGitService(): Promise<any> {
    const { GitService } = await import('@/services/GitService.js');
    return GitService;
}

async function getCommitMessageService(): Promise<any> {
    const module = await import('@/services/GitCommitMessageService.js');
    return module.GitCommitMessageService;
}

async function getGitDiffWorker() {
    const module = await import('../git/git-diff-runtime.js');
    return module.getGitDiffWorkerClient();
}

function success(data: unknown) {
    return { success: true, data };
}

function failure(error: any) {
    return {
        success: false,
        error: error?.message || String(error),
        code: error?.code || 'GIT_OPERATION_FAILED',
    };
}

export function registerGitIpc(ipcMain: IpcMain) {
    ipcMain.handle('git:status', async (_event, params: { root?: string; summaryOnly?: boolean } = {}) => {
        try {
            return success(await (await getGitService()).getStatus(
                resolveRepoPath(params?.root),
                params?.summaryOnly ? { summaryOnly: true } : undefined,
            ));
        } catch (error) { return failure(error); }
    });

    ipcMain.handle('git:statusPage', async (
        _event,
        params: Omit<GitStatusPageParams, 'root'> & { root?: string },
    ) => {
        try {
            return success(await (await getGitService()).getStatusPage({
                ...params,
                root: resolveRepoPath(params?.root),
            }));
        } catch (error) { return failure(error); }
    });

    ipcMain.handle('git:diff', async (_event, params: any = {}) => {
        try {
            const root = resolveRepoPath(params.root);
            const result = await (await getGitDiffWorker()).load(root, {
                type: 'load',
                path: params.path || params.file,
                scope: params.scope || (params.commitHash ? 'commit' : 'worktree'),
                ...(params.commitHash ? { commitHash: params.commitHash } : {}),
                ...(params.revision ? { revision: params.revision } : {}),
            }, params.sessionId);
            return success(result);
        } catch (error) { return failure(error); }
    });

    ipcMain.handle('git:diffCompute', async (_event, params: any = {}) => {
        try {
            const root = resolveRepoPath(params.workspaceRoot || params.root);
            return success(await (await getGitDiffWorker()).request(root, params.operation, params.sessionId));
        } catch (error) { return failure(error); }
    });

    ipcMain.handle('git:stage', async (_event, params: any) => {
        try { return success(await (await getGitService()).stage({ ...params, root: resolveRepoPath(params.root) })); }
        catch (error) { return failure(error); }
    });
    ipcMain.handle('git:unstage', async (_event, params: any) => {
        try { return success(await (await getGitService()).unstage({ ...params, root: resolveRepoPath(params.root) })); }
        catch (error) { return failure(error); }
    });
    ipcMain.handle('git:discard', async (_event, params: any) => {
        try { return success(await (await getGitService()).discard({ ...params, root: resolveRepoPath(params.root) })); }
        catch (error) { return failure(error); }
    });
    ipcMain.handle('git:commit', async (_event, params: any) => {
        try {
            const status = await (await getGitService()).commit({ ...params, root: resolveRepoPath(params.root) });
            return success({ commit: status.headHash, status });
        } catch (error) { return failure(error); }
    });
    ipcMain.handle('git:resolveConflict', async (_event, params: any) => {
        try { return success(await (await getGitService()).resolveConflict({ ...params, root: resolveRepoPath(params.root) })); }
        catch (error) { return failure(error); }
    });
    ipcMain.handle('git:merge', async (_event, params: any) => {
        try { return success(await (await getGitService()).merge({ ...params, root: resolveRepoPath(params.root) })); }
        catch (error) { return failure(error); }
    });
    ipcMain.handle('git:abortMerge', async (_event, params: any = {}) => {
        try { return success(await (await getGitService()).abortMerge(resolveRepoPath(params.root))); }
        catch (error) { return failure(error); }
    });
    ipcMain.handle('git:generateCommitMessage', async (_event, params: any) => {
        try {
            const Service = await getCommitMessageService();
            const input = { ...params, root: resolveRepoPath(params.root) };
            const result = typeof Service.generate === 'function'
                ? await Service.generate(input)
                : await new Service().generate(input);
            return success(result);
        } catch (error) { return failure(error); }
    });

    // 历史与初始化仍使用 simple-git，但收敛输出结构与参数上限。
    ipcMain.handle('git:log', async (_event, params: { root?: string; maxCount?: number } = {}) => {
        try {
            const { simpleGit } = await import('simple-git');
            const log = await simpleGit(resolveRepoPath(params.root)).log({ maxCount: Math.min(Math.max(params.maxCount || 50, 1), 200) });
            return success({
                all: (log.all || []).map((commit: any) => ({
                    hash: commit.hash,
                    shortHash: commit.hash?.slice(0, 7) || '',
                    author: commit.author_name || '',
                    date: commit.date || '',
                    message: commit.message || '',
                })),
                total: log.total || 0,
            });
        } catch (error) { return failure(error); }
    });

    ipcMain.handle('git:fileHistory', async (_event, params: { root?: string; filePath: string }) => {
        try {
            const { simpleGit } = await import('simple-git');
            const log = await simpleGit(resolveRepoPath(params.root)).log({ file: params.filePath, maxCount: 30 });
            return success({
                all: (log.all || []).map((commit: any) => ({
                    hash: commit.hash,
                    shortHash: commit.hash?.slice(0, 7) || '',
                    author: commit.author_name || '',
                    date: commit.date || '',
                    message: commit.message || '',
                })),
                total: log.total || 0,
            });
        } catch (error) { return failure(error); }
    });

    ipcMain.handle('git:init', async (_event, params: { root?: string } = {}) => {
        try {
            const root = resolveRepoPath(params.root);
            const { simpleGit } = await import('simple-git');
            await simpleGit(root).init();
            return success({ root });
        } catch (error) { return failure(error); }
    });

    ipcMain.handle('git:branches', async (_event, params: { root?: string } = {}) => {
        try {
            const branches = await (await getGitService()).getBranches(resolveRepoPath(params.root));
            const all = Array.isArray(branches) ? branches.map((branch: any) => branch.name) : branches.all;
            const current = Array.isArray(branches)
                ? branches.find((branch: any) => branch.current)?.name || null
                : branches.current;
            return success({ all, current });
        } catch (error) { return failure(error); }
    });

    console.log('[GitIPC] Git IPC handlers registered');
}
