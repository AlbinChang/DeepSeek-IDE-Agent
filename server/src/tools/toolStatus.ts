/**
 * 工具结果的统一「成败」信号。
 *
 * 背景：本项目存在两套状态词表 ——
 *   - shell 类工具：`success | error`（run_powershell_command，全量日志里约 1.9 万次）
 *   - 工作流域：`queued | running | waiting_approval | succeeded | failed | cancelled | interrupted`
 *     （引擎/IPC/UI 与 docs/workflow-research-report.md 的既有契约，不能改）
 *
 * 模型同时面对两套词表时，光看 `status` 无法用同一个判断决定要不要重试。因此所有工具结果统一
 * 附带布尔 `ok`：明确成功才是 true，明确失败是 false，`running/queued/waiting_approval` 这类
 * 未定态返回 undefined（由 `status` 自己表达，避免把「还在跑」误判成失败）。
 */

/** 明确表示成功的状态值（两套词表的并集） */
const OK_STATUSES = new Set(['success', 'succeeded', 'ok', 'passed', 'completed', 'done']);

/** 明确表示失败的状态值（两套词表的并集） */
const ERROR_STATUSES = new Set([
    'error',
    'failed',
    'failure',
    'cancelled',
    'canceled',
    'interrupted',
    'timeout',
    'timed_out',
    'aborted',
]);

/**
 * 归一化成功信号：
 *   - `true`  —— 明确成功
 *   - `false` —— 明确失败
 *   - `undefined` —— 未定态 / 无法判断（queued、running、waiting_approval、空值）
 */
export function toolOkFromStatus(status: unknown): boolean | undefined {
    if (typeof status === 'boolean') return status;
    const normalized = String(status ?? '').toLowerCase().trim();
    if (!normalized) return undefined;
    if (OK_STATUSES.has(normalized)) return true;
    if (ERROR_STATUSES.has(normalized)) return false;
    return undefined;
}

/**
 * 写进工具描述的一句话词表说明，让模型不必猜。
 */
export const TOOL_STATUS_VOCAB =
    '`ok` 是所有工具统一的成败布尔（true=成功 / false=失败 / 省略=未完成）；`status` 是各工具自己的状态串'
    + '（shell 用 success|error，workflow 用 queued|running|waiting_approval|succeeded|failed|cancelled|interrupted）。';
