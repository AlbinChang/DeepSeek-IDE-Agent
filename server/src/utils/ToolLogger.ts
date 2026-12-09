import fs from 'fs';
import path from 'path';
import { formatBeijingFileStamp, formatBeijingIso } from '@/utils/TimeUtils.js';

export class ToolLogger {
    private static maxSizeBytes = 1024 * 1024; // 1MB
    /** 保留的滚动日志份数（每份 1MB）；真实使用中约 20 分钟滚一份，不设上限会堆到上百份 */
    private static maxRotatedFiles = 100;
    /** 单条日志里 args/result 各自的最大字符数，避免一次 5MB write_file 撑爆整份日志 */
    private static maxFieldChars = 64 * 1024;
    /** 同一工作区严格 FIFO，避免异步 append 交叉；不同工作区互不阻塞。 */
    private static writeQueues = new Map<string, Promise<void>>();

    private static async rotate(logDir: string, logFile: string) {
        let stats: fs.Stats;
        try {
            stats = await fs.promises.stat(logFile);
        } catch (err: any) {
            if (err?.code === 'ENOENT') return;
            throw err;
        }
        if (stats.size < this.maxSizeBytes) return;

        const timestamp = formatBeijingFileStamp();
        const rotatedPath = path.join(logDir, `tools.${timestamp}.log`);
        await fs.promises.rename(logFile, rotatedPath);
        await this.pruneRotatedFiles(logDir);
    }

    /** 只删除本项目滚出的 tools.<时间戳>.log，保留最新 maxRotatedFiles 份。 */
    private static async pruneRotatedFiles(logDir: string) {
        try {
            const names = await fs.promises.readdir(logDir);
            const rotated = await Promise.all(names
                .filter((name) => /^tools\..+\.log$/.test(name))
                .map(async (name) => ({
                    name,
                    mtime: (await fs.promises.stat(path.join(logDir, name))).mtimeMs,
                })));
            rotated.sort((a, b) => b.mtime - a.mtime);
            await Promise.all(rotated.slice(this.maxRotatedFiles)
                .map(file => fs.promises.unlink(path.join(logDir, file.name))));
        } catch (err) {
            console.error('[ToolLogger] Failed to prune rotated logs:', err);
        }
    }

    private static clampField(value: any): any {
        if (value === undefined || value === null) return value;
        let text: string;
        try {
            text = typeof value === 'string' ? value : JSON.stringify(value);
        } catch {
            return '[unserializable]';
        }
        if (text.length <= this.maxFieldChars) return value;
        return `${text.slice(0, this.maxFieldChars)}…[日志省略 ${text.length - this.maxFieldChars} 字符]`;
    }

    private static async writeEntry(workspaceRoot: string, entry: Record<string, any>): Promise<void> {
        const logDir = path.join(workspaceRoot, '.tools');
        const logFile = path.join(logDir, 'tools.log');
        await fs.promises.mkdir(logDir, { recursive: true });
        await this.rotate(logDir, logFile);
        await fs.promises.appendFile(logFile, JSON.stringify(entry) + '\n', 'utf8');
    }

    public static log(workspaceRoot: string, data: {
        userId: string,
        toolName: string,
        args: any,
        result?: any,
        error?: string,
        traceId: string,
        /** 工具执行耗时（毫秒）；用于把「哪类调用慢/白跑」做成可统计指标 */
        durationMs?: number
    }): void {
        let entry: Record<string, any>;
        try {
            entry = {
                timestamp: formatBeijingIso(),
                ...data,
                args: this.clampField(data.args),
                result: this.clampField(data.result),
            };
        } catch (err) {
            console.error('[ToolLogger] Failed to prepare log:', err);
            return;
        }

        const previous = this.writeQueues.get(workspaceRoot) || Promise.resolve();
        // 捕获写入错误，保持旧版 log() 不向工具热路径抛异常的语义。
        const queued = previous
            .then(() => this.writeEntry(workspaceRoot, entry))
            .catch(err => { console.error('[ToolLogger] Failed to write log:', err); });
        this.writeQueues.set(workspaceRoot, queued);
        void queued.then(() => {
            if (this.writeQueues.get(workspaceRoot) === queued) this.writeQueues.delete(workspaceRoot);
        });
    }

    /** 等待指定工作区（或全部工作区）已排队日志落盘，供测试与 worker shutdown 使用。 */
    public static async flush(workspaceRoot?: string): Promise<void> {
        if (workspaceRoot !== undefined) {
            await this.writeQueues.get(workspaceRoot);
            return;
        }
        await Promise.all(Array.from(this.writeQueues.values()));
    }
}
