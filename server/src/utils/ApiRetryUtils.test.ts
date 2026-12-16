import { describe, expect, it, vi } from "vitest";
import { classifyRetryableError, computeRetryDelayMs, withApiRetry, describeHttpStatusHint, getRetryAfterMs, SERVICE_BUSY_HTTP_STATUS, } from "./ApiRetryUtils.js";
describe("classifyRetryableError", () => {
    it("treats HTTP 503 (DeepSeek Service is too busy) as retryable service_busy", () => {
        const verdict = classifyRetryableError({ status: 503, message: "Service is too busy" });
        expect(verdict.retryable).toBe(true);
        expect(verdict.category).toBe("service_busy");
        expect(verdict.status).toBe(503);
    });
    it("treats HTTP 429 as retryable rate_limited (distinct retry budget)", () => {
        const verdict = classifyRetryableError({ status: 429, message: "429 rate limited" });
        expect(verdict.retryable).toBe(true);
        expect(verdict.category).toBe("rate_limited");
        expect(verdict.status).toBe(429);
    });
    it("treats HTTP 524 (gateway timeout, no body) as retryable service_busy", () => {
        const verdict = classifyRetryableError({ status: 524, message: "524 status code (no body)" });
        expect(verdict.retryable).toBe(true);
        expect(verdict.category).toBe("service_busy");
        expect(verdict.status).toBe(524);
    });
    it("infers 524 from the message text when the status field is missing", () => {
        const verdict = classifyRetryableError({ message: "524 status code (no body)" });
        expect(verdict.retryable).toBe(true);
        expect(verdict.category).toBe("service_busy");
        expect(verdict.status).toBe(524);
    });
    it("treats 500/502/504 as retryable service_busy", () => { for (const status of [500, 502, 504]) {
            const verdict = classifyRetryableError({ status });
            expect(verdict.retryable).toBe(true);
            expect(verdict.category).toBe("service_busy");
        }
    });
    it("infers the HTTP status from the error message when no status field exists", () => {
        const verdict = classifyRetryableError({ message: "429 请求格式不正确" });
        expect(verdict.retryable).toBe(true);
        expect(verdict.category).toBe("rate_limited");
        expect(verdict.status).toBe(429);
    });
    it("infers the HTTP status from a numeric error.code when no status field exists", () => {
        const verdict = classifyRetryableError({ code: 503, message: "Service is too busy" });
        expect(verdict.retryable).toBe(true);
        expect(verdict.category).toBe("service_busy");
        expect(verdict.status).toBe(503);
    });
    it("does NOT retry 4xx client errors like 400/401/403/404", () => { for (const status of [400, 401, 403, 404]) {
            const verdict = classifyRetryableError({ status });
            expect(verdict.retryable).toBe(false);
            expect(verdict.category).toBe("non_retryable");
        }
    });
    it("treats network-layer errors (no HTTP status) as retryable network", () => { const cases = [
            { code: "ENOTFOUND" }, { code: "ECONNREFUSED" }, { code: "ETIMEDOUT" }, { code: "UND_ERR_BODY_TIMEOUT" },
            { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }, { message: "fetch failed" }, { message: "terminated" }, ];
        for (const err of cases) { const verdict = classifyRetryableError(err);
            expect(verdict.retryable).toBe(true);
            expect(verdict.category).toBe("network");
        }
    });
    it("supports error.response?.status shape (raw fetch style)", () => {
        const verdict = classifyRetryableError({ response: { status: 503 }, message: "overloaded" });
        expect(verdict.retryable).toBe(true);
        expect(verdict.category).toBe("service_busy");
    });
    it("treats aborted requests (user cancel / deadline) as non-retryable", () => { const cases = [
            Object.assign(new Error("Request was aborted."), { name: "AbortError" }),
            Object.assign(new Error("The operation was aborted."), { name: "AbortError" }),
            { code: "ABORT_ERR", message: "The operation was aborted" },
            { cause: { name: "AbortError" }, message: "fetch failed" }, ];
        for (const err of cases) { const verdict = classifyRetryableError(err);
            expect(verdict.retryable).toBe(false);
            expect(verdict.category).toBe("non_retryable");
            expect(verdict.reason).toBe("aborted");
        }
    });
});
describe("computeRetryDelayMs", () => { it("returns exponential backoff with jitter bounded by maxDelayMs", () => {
        vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter = 1.0
        try {
            expect(computeRetryDelayMs(0, "network")).toBe(1000); // 1000 * 2^0
            expect(computeRetryDelayMs(1, "network")).toBe(2000); // 1000 * 2^1
            expect(computeRetryDelayMs(2, "network")).toBe(4000); // 1000 * 2^2
            expect(computeRetryDelayMs(0, "service_busy")).toBe(2000); // 2000 * 2^0
            expect(computeRetryDelayMs(0, "rate_limited")).toBe(2000); // 2000 * 2^0
            // 超过上限被钳制
            expect(computeRetryDelayMs(20, "network", 30000)).toBe(30000);
        } finally { vi.restoreAllMocks();
        }
    });
});
describe("withApiRetry", () => {
    // 退避逻辑已在 computeRetryDelayMs 单测中验证；这里让 setTimeout 即时触发，
    // 避免真实指数退避把测试拖到超时。
    const mockInstantTimers = () => { vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void) => {
            handler();
            return 0 as any;
        }) as any);
    };
    const restoreTimers = () => { vi.restoreAllMocks();
    };
    it("succeeds immediately when no error", async () => { const fn = vi.fn().mockResolvedValue("ok");
        await expect(withApiRetry(fn)).resolves.toBe("ok");
        expect(fn).toHaveBeenCalledTimes(1);
    });
    it("retries up to serviceBusyRetries for 503 then succeeds", async () => { mockInstantTimers();
        try { let calls = 0;
            const fn = vi.fn().mockImplementation(async () => { calls++;
                if (calls < 4)
                    throw { status: 503, message: "Service is too busy" };
                return "done";
            });
            const onRetry = vi.fn();
            await expect(withApiRetry(fn, { serviceBusyRetries: 10, onRetry })).resolves.toBe("done");
            expect(calls).toBe(4);
            expect(onRetry).toHaveBeenCalledTimes(3);
        } finally { restoreTimers();
        }
    });
    it("throws original error after exhausting service-busy retries", async () => { mockInstantTimers();
        try { const err = { status: 503, message: "Service is too busy" };
            const fn = vi.fn().mockRejectedValue(err);
            await expect(withApiRetry(fn, { serviceBusyRetries: 3 })).rejects.toBe(err);
            expect(fn).toHaveBeenCalledTimes(4); // 1 次原始 + 3 次重试
        } finally { restoreTimers();
        }
    });
    it("does not retry non-retryable errors (e.g. 401)", async () => {
        const err = { status: 401, message: "Invalid API key" };
        const fn = vi.fn().mockRejectedValue(err);
        await expect(withApiRetry(fn, { serviceBusyRetries: 10 })).rejects.toBe(err);
        expect(fn).toHaveBeenCalledTimes(1);
    });
    it("does not retry an aborted request (cancel must take effect immediately)", async () => {
        const err = Object.assign(new Error("Request was aborted."), { name: "AbortError" });
        const fn = vi.fn().mockRejectedValue(err);
        await expect(withApiRetry(fn, { retries: 3, serviceBusyRetries: 10 })).rejects.toBe(err);
        expect(fn).toHaveBeenCalledTimes(1);
    });
    it("uses retries limit for network-layer errors", async () => { mockInstantTimers();
        try { const err = { code: "ENOTFOUND" };
            const fn = vi.fn().mockRejectedValue(err);
            await expect(withApiRetry(fn, { retries: 2, serviceBusyRetries: 10 })).rejects.toBe(err);
            expect(fn).toHaveBeenCalledTimes(3); // 1 次原始 + 2 次重试
        } finally { restoreTimers();
        }
    });
    it("uses rateLimitedRetries for 429 without consuming the service-busy budget", async () => { mockInstantTimers();
        try { const err = { status: 429, message: "rate limited" };
            const fn = vi.fn().mockRejectedValue(err);
            await expect(withApiRetry(fn, { retries: 2, serviceBusyRetries: 10, rateLimitedRetries: 4,
            })).rejects.toBe(err);
            expect(fn).toHaveBeenCalledTimes(5); // 1 次原始 + 4 次限流重试
        } finally { restoreTimers();
        }
    });
});
describe("SERVICE_BUSY_HTTP_STATUS", () => { it("includes the transient overload status codes", () => {
        expect([...SERVICE_BUSY_HTTP_STATUS].sort((a, b) => a - b)).toEqual([408, 409, 425, 429, 500, 502, 503, 504, 524, 554]);
    });
});
describe("554 上游超时（空响应体）", () => {
    it("归类为可重试的 service_busy 并给出提示", () => {
        const verdict = classifyRetryableError(Object.assign(new Error("554 status code (no body)"), { status: 554 }));
        expect(verdict).toMatchObject({ retryable: true, category: "service_busy", status: 554 });
        expect(classifyRetryableError({ message: "554 status code (no body)" })).toMatchObject({
            retryable: true, category: "service_busy", status: 554 });
        expect(describeHttpStatusHint(554)).toContain("554");
        expect(describeHttpStatusHint(554)).toContain("重试");
    });
    it("重试一次 554 后成功返回", async () => {
        vi.useFakeTimers();
        try { let calls = 0;
            const fn = vi.fn(async () => { calls += 1;
                if (calls === 1) { throw Object.assign(new Error("554 status code (no body)"), { status: 554 });
                }
                return "ok";
            });
            const promise = withApiRetry(fn, { serviceBusyRetries: 2 });
            await vi.advanceTimersByTimeAsync(5000);
            await expect(promise).resolves.toBe("ok");
            expect(fn).toHaveBeenCalledTimes(2);
        } finally { vi.useRealTimers();
        }
    });
});
describe("Retry-After 解析", () => {
    it("支持数字秒数、Headers.get 与 HTTP 日期，并限制上限", () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date("2026-12-16T08:00:00.000Z"));
            expect(getRetryAfterMs({ headers: { "retry-after": "45" } })).toBe(45000);
            expect(getRetryAfterMs({ response: { headers: { "Retry-After": "12" } } })).toBe(12000);
            expect(getRetryAfterMs({ headers: new Headers({ "retry-after": "7" }) })).toBe(7000);
            expect(getRetryAfterMs({ headers: { "retry-after": "Wed, 16 Dec 2026 08:01:30 GMT" } })).toBe(90000);
            expect(getRetryAfterMs({ headers: { "retry-after": "999" } })).toBe(120000);
            expect(getRetryAfterMs({ message: "no headers" })).toBeUndefined();
            const err = { status: 429, headers: { "retry-after": "60" } };
            vi.spyOn(Math, "random").mockReturnValue(0.5);
            expect(computeRetryDelayMs(0, "rate_limited", undefined, err)).toBe(60000);
        } finally { vi.restoreAllMocks();
            vi.useRealTimers();
        }
    });
});
describe("withApiRetry（524 网关超时）", () => { it("重试一次 524 后成功返回", async () => { vi.useFakeTimers();
        try { let calls = 0;
            const fn = vi.fn(async () => { calls += 1;
                if (calls === 1) { throw Object.assign(new Error("524 status code (no body)"), { status: 524 });
                }
                return "ok";
            });
            const promise = withApiRetry(fn, { serviceBusyRetries: 2 });
            await vi.advanceTimersByTimeAsync(5000);
            await expect(promise).resolves.toBe("ok");
            expect(fn).toHaveBeenCalledTimes(2);
        } finally { vi.useRealTimers();
        }
    });
    it("耗尽 service_busy 次数后原样抛出 524 错误", async () => { vi.useFakeTimers();
        try { const err = Object.assign(new Error("524 status code (no body)"), { status: 524 });
            const fn = vi.fn(async () => { throw err; });
            const run = withApiRetry(fn, { serviceBusyRetries: 1 }).catch((e: any) => e);
            const tick = vi.advanceTimersByTimeAsync(10000);
            const result = await run;
            await tick;
            expect(result).toBe(err);
            expect(fn).toHaveBeenCalledTimes(2); // 1 次原始 + 1 次重试
        } finally { vi.useRealTimers();
        }
    });
});
describe("describeHttpStatusHint", () => { it("524 给出可操作的解释", () => { const hint = describeHttpStatusHint(524);
        expect(hint).toContain("120 秒");
        expect(hint).toContain("重试");
    });
    it("无解释的状态码返回 null（不臆测）", () => { expect(describeHttpStatusHint(400)).toBeNull();
        expect(describeHttpStatusHint(0)).toBeNull();
        expect(describeHttpStatusHint(Number.NaN)).toBeNull();
    });
});
