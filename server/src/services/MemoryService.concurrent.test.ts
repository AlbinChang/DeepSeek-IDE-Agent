import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MemoryService } from './MemoryService.js';

/**
 * 第 76 轮回归：MemoryService 的写入同样是「读 → 改 → 原子写回」且未串行化。
 * 并发对话（用户连发、双面板/双会话同工作区）会拿到同一个 dialogIndex，
 * 破坏「指令 ↔ 回复 dialogIndex 一一对应」这条文档化不变式，并互相覆盖记录。
 * 修复前以下用例应当失败。
 */
describe('MemoryService 并发写入串行化', () => {
    const originalSessionDir = process.env.AGENT_SESSION_DIR;
    const roots: string[] = [];
    let seq = 0;

    const makeRoot = (label: string): string => {
        seq += 1;
        const root = path.join(os.tmpdir(), `memory-concurrent-${label}-${process.pid}-${Date.now()}-${seq}`);
        roots.push(root);
        return root;
    };

    beforeAll(() => {
        delete process.env.AGENT_SESSION_DIR;
    });

    afterAll(async () => {
        if (originalSessionDir !== undefined) process.env.AGENT_SESSION_DIR = originalSessionDir;
        await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true }).catch(() => undefined)));
    });

    it('并发 recordUserInstruction 不产生重复 dialogIndex', async () => {
        const root = makeRoot('instructions');
        const indices = await Promise.all(
            Array.from({ length: 10 }, (_, index) => MemoryService.recordUserInstruction(root, `指令-${index}`)),
        );
        expect(new Set(indices).size).toBe(indices.length);
        expect(indices.slice().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

        const records = await MemoryService.getInstructions(root);
        expect(records).toHaveLength(10);
        expect(new Set(records.map((record) => record.dialogIndex)).size).toBe(10);
        expect(await MemoryService.getCurrentDialogIndex(root)).toBe(10);
    });

    it('并发 recordMainAgentReply 不丢同一对话的回复', async () => {
        const root = makeRoot('replies');
        const dialogIndex = await MemoryService.recordUserInstruction(root, '请生成方案');
        await Promise.all(
            Array.from({ length: 5 }, (_, index) => MemoryService.recordMainAgentReply(root, dialogIndex, `回复-${index}`)),
        );
        const replies = await MemoryService.getMainAgentReplies(root, { dialogIndex });
        expect(replies).toHaveLength(5);
        expect(new Set(replies.map((reply) => reply.id)).size).toBe(5);
        expect(replies.map((reply) => reply.replyIndex).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    });

    it('并发 appendNeverMistakeRules 不丢规则', async () => {
        const root = makeRoot('never-mistake');
        await Promise.all(
            Array.from({ length: 6 }, (_, index) => MemoryService.appendNeverMistakeRules(root, [{
                shouldNot: `错误 ${index}`,
                shouldDo: `改正 ${index}`,
            }])),
        );
        const rules = await MemoryService.getNeverMistakeRules(root);
        expect(rules).toHaveLength(6);
    });
});