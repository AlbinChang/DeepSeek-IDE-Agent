import fs from 'fs';
import path from 'path';
import { formatBeijingFileStamp, formatBeijingIso } from '@/utils/TimeUtils.js';

export class ToolLogger {
    private static logDir: string;
    private static logFile: string;
    private static maxSizeBytes = 1024 * 1024; // 1MB
    /** 保留的滚动日志份数（每份 1MB）；真实使用中约 20 分钟滚一份，不设上限会堆到上百份 */
    private static maxRotatedFiles = 100;
    /** 单条日志里 args/result 各自的最大字符数，避免一次 5MB write_file 撑爆整份日志 */
    private static maxFieldChars = 64 * 1024;

    private static init(workspaceRoot: string) {
        this.logDir = path.join(workspaceRoot, '.tools');
        this.logFile = path.join(this.logDir, 'tools.log');
        
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }
    }

    private static rotate() {
        if (!fs.existsSync(this.logFile)) return;

        const stats = fs.statSync(this.logFile);
        if (stats.size >= this.maxSizeBytes) {
            const timestamp = formatBeijingFileStamp();
            const rotatedPath = path.join(this.logDir, `tools.${timestamp}.log`);
            fs.renameSync(this.logFile, rotatedPath);
            this.pruneRotatedFiles();
        }
    }

    /** 只删除本项目滚出的 tools.<时间戳>.log，保留最新 maxRotatedFiles 份。 */
    private static pruneRotatedFiles() {
        try {
            const rotated = fs.readdirSync(this.logDir)
                .filter((name) => /^tools\..+\.log$/.test(name))
                .map((name) => ({
                    name,
                    mtime: fs.statSync(path.join(this.logDir, name)).mtimeMs,
                }))
                .sort((a, b) => b.mtime - a.mtime);
            for (const file of rotated.slice(this.maxRotatedFiles)) {
                fs.unlinkSync(path.join(this.logDir, file.name));
            }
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

    public static log(workspaceRoot: string, data: { 
        userId: string, 
        toolName: string, 
        args: any, 
        result?: any, 
        error?: string,
        traceId: string,
        /** 工具执行耗时（毫秒）；用于把「哪类调用慢/白跑」做成可统计指标 */
        durationMs?: number
    }) {
        try {
            this.init(workspaceRoot);
            this.rotate();

            const entry = {
                timestamp: formatBeijingIso(),
                ...data,
                args: this.clampField(data.args),
                result: this.clampField(data.result),
            };

            fs.appendFileSync(this.logFile, JSON.stringify(entry) + '\n');
        } catch (err) {
            console.error('[ToolLogger] Failed to write log:', err);
        }
    }
}
