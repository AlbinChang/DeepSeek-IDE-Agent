import { describe, expect, it } from 'vitest';

import {
    FILE_TREE_SKIP_DIRS,
    SEARCH_SKIP_DIRS,
    shouldHideInFileTree,
} from '@/utils/IgnorePaths.js';

/**
 * `.llm-request` / `.llm_response` 是 Agent 自身的 LLM 请求/响应日志：
 * 每次模型调用都会新增一个几百 KB 的 JSON，既不是用户资产，也不该出现在
 * 左侧文件树里或被内容检索命中。
 */
const LLM_LOG_DIRS = ['.llm-request', '.llm_response'];

describe('IgnorePaths · LLM 请求/响应日志目录', () => {
    it.each(LLM_LOG_DIRS)('%s 不在文件树中显示', (name) => {
        expect(shouldHideInFileTree(name)).toBe(true);
        expect(FILE_TREE_SKIP_DIRS.has(name)).toBe(true);
    });

    it.each(LLM_LOG_DIRS)('%s 不会被内容检索', (name) => {
        expect(SEARCH_SKIP_DIRS.has(name)).toBe(true);
    });

    it('不会误伤用户目录与可见的点目录', () => {
        for (const name of ['src', 'docs', 'dist', '.workflow', '.rules', '.temp']) {
            expect(shouldHideInFileTree(name), name).toBe(false);
        }
        // 非点目录本就只作为条目展示，不该被塞进隐藏集合
        expect(FILE_TREE_SKIP_DIRS.has('docs')).toBe(false);
    });
});
