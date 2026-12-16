import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calculateCrc32, LLMRequestJournal } from "./LLMRequestJournal.js";
const REQUEST_FILE = /^request-\d+\.json$/;
describe("LLMRequestJournal", () => { let root: string;
    let journal: LLMRequestJournal;
    beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "llm-request-journal-"));
        journal = new LLMRequestJournal();
    });
    afterEach(async () => { await fs.rm(root, { recursive: true, force: true });
    });
    const recordOptions = (overrides: Record<string, unknown> = {}) => ({ root, userId: "test-user",
        modelId: "test-model", providerId: "test-provider", agentStage: "主Agent" as const, traceId: "trace-1",
        recoveryContext: { userInstruction: "Continue the task" }, payload: { model: "test-model",
            messages: [{ role: "user", content: "Continue the task" }], stream: true, }, ...overrides, });
    it("calculates the standard CRC-32 checksum", () => { expect(calculateCrc32("123456789")).toBe("cbf43926");
        expect(calculateCrc32("请求上下文😀")).toBe(calculateCrc32(Buffer.from("请求上下文😀", "utf8")));
        const boundaryText = `${"a".repeat(64 * 1024 - 1)}😀`;
        expect(calculateCrc32(boundaryText)).toBe(calculateCrc32(Buffer.from(boundaryText, "utf8")));
    });
    it("numbers requests from zero, stores CRC metadata, and keeps only the latest 100", async () => {
        const records = await Promise.all(Array.from({ length: 102 }, (_, index) => journal.recordRequest(recordOptions({
            traceId: `trace-${index}`,
            timestamp: index, }))));
        expect(records.map((record) => record.requestIndex)).toEqual(Array.from({ length: 102 }, (_, index) => index));
        const directory = path.join(root, ".llm-request");
        const requestFiles = (await fs.readdir(directory))
            .filter((file) => /^request-\d+\.json$/.test(file))
            .sort((left, right) => Number(left.match(/\d+/)?.[0]) - Number(right.match(/\d+/)?.[0]));
        expect(requestFiles).toHaveLength(100);
        expect(requestFiles[0]).toBe("request-2.json");
        expect(requestFiles[99]).toBe("request-101.json");
        const content = await fs.readFile(path.join(directory, "request-101.json"), "utf8");
        const separator = content.indexOf("\n");
        const metadata = JSON.parse(content.slice(0, separator));
        const rawPayload = content.slice(separator + 1);
        expect(metadata).toMatchObject({ requestIndex: 101, userId: "test-user", modelId: "test-model",
            agentStage: "主Agent", timestamp: 101, });
        expect(metadata.crc32).toBe(calculateCrc32(rawPayload));
        expect(JSON.parse(rawPayload)).toEqual(recordOptions().payload);
    });
    it("writes large Unicode request bodies without breaking UTF-8 chunk boundaries", async () => {
        const chunkSize = 64 * 1024;
        const emptyPayload = { model: "test-model", messages: [{ role: "user", content: "" }], stream: true, };
        const contentStart = JSON.stringify(emptyPayload).indexOf('""') + 1;
        const payload = { ...emptyPayload, messages: [{ role: "user",
                    content: `${"a".repeat(chunkSize - 1 - contentStart)}😀`,
                }], };
        const rawPayload = JSON.stringify(payload);
        expect(rawPayload.indexOf("😀")).toBe(chunkSize - 1);
        const metadata = await journal.recordRequest(recordOptions({ payload }));
        const contents = await fs.readFile(path.join(root, ".llm-request", `request-${metadata.requestIndex}.json`), "utf8");
        const separator = contents.indexOf("\n");
        const savedRawPayload = contents.slice(separator + 1);
        expect(JSON.parse(savedRawPayload)).toEqual(payload);
        expect(calculateCrc32(savedRawPayload)).toBe(JSON.parse(contents.slice(0, separator)).crc32);
    });
    it("falls back to the newest older request whose CRC is valid", async () => {
        await journal.recordRequest(recordOptions({ timestamp: 1 }));
        await journal.recordRequest(recordOptions({ timestamp: 2 }));
        const latestPath = path.join(root, ".llm-request", "request-1.json");
        const latest = await fs.readFile(latestPath, "utf8");
        const separator = latest.indexOf("\n");
        await fs.writeFile(latestPath, `${latest.slice(0, separator + 1)}{"broken":true}`, "utf8");
        const recovered = await journal.getPendingRecovery(root, "test-user");
        expect(recovered?.requestIndex).toBe(0);
    });
    it("restores the next index from request filenames after a crash restart", async () => {
        await journal.recordRequest(recordOptions({ traceId: "previous-trace" }));
        const restartedJournal = new LLMRequestJournal();
        expect((await restartedJournal.getPendingRecovery(root, "test-user"))?.requestIndex).toBe(0);
        expect((await restartedJournal.recordRequest(recordOptions({ traceId: "next-trace" }))).requestIndex).toBe(1);
    });
    it("does not restore requests after a normal shutdown and prevents stale recovery", async () => {
        await journal.recordRequest(recordOptions());
        await journal.markNormalShutdown();
        const restartedJournal = new LLMRequestJournal();
        expect(await restartedJournal.getPendingRecovery(root, "test-user")).toBeNull();
        await expect(fs.access(path.join(root, ".llm-request", "stop-normal.flag"))).rejects.toMatchObject({
            code: "ENOENT", });
        await expect(restartedJournal.readPendingRequest(root, "test-user", 0)).rejects.toThrow("no longer recoverable");
        expect((await restartedJournal.recordRequest(recordOptions({ traceId: "new-trace" }))).requestIndex).toBe(1);
    });
    it("does not recover user-cancelled requests but still recovers abnormal interruption", async () => {
        await journal.recordRequest(recordOptions({ traceId: "cancelled-trace" }));
        await journal.cancelTrace(root, "test-user", "cancelled-trace");
        expect(await journal.getPendingRecovery(root, "test-user")).toBeNull();
        await journal.recordRequest(recordOptions({ traceId: "crashed-trace" }));
        expect((await journal.getPendingRecovery(root, "test-user"))?.metadata.traceId).toBe("crashed-trace");
    });
    it("discards every pending request belonging to the interrupted trace", async () => {
        await journal.recordRequest(recordOptions({ timestamp: 1 }));
        await journal.recordRequest(recordOptions({ timestamp: 2 }));
        await journal.recordRequest(recordOptions({ traceId: "other-trace", timestamp: 3 }));
        await journal.discardRecovery(root, "test-user", 1);
        expect((await journal.getPendingRecovery(root, "test-user"))?.requestIndex).toBe(2);
        await expect(journal.readPendingRequest(root, "test-user", 0)).rejects.toThrow("no longer recoverable");
        await expect(journal.readPendingRequest(root, "test-user", 1)).rejects.toThrow("no longer recoverable");
    });
    it("does not resurrect an older interrupted trace after a newer trace completes", async () => {
        await journal.recordRequest(recordOptions({ traceId: "older-trace", timestamp: 1 }));
        await journal.recordRequest(recordOptions({ traceId: "newer-trace", timestamp: 2 }));
        await journal.completeTrace(root, "test-user", "newer-trace");
        expect(await journal.getPendingRecovery(root, "test-user")).toBeNull();
    });
    it("keeps an explicitly obtained crash recovery readable after a newer chat completes", async () => {
        await journal.recordRequest(recordOptions({ traceId: "crashed-trace", timestamp: 1 }));
        const restarted = new LLMRequestJournal();
        const recovery = await restarted.getPendingRecovery(root, "test-user");
        expect(recovery).toMatchObject({ requestIndex: 0, metadata: { traceId: "crashed-trace" } });
        await restarted.recordRequest(recordOptions({ traceId: "new-chat", timestamp: 2 }));
        await restarted.completeTrace(root, "test-user", "new-chat");
        // Existing policy only auto-offers the newest trace. An already displayed recovery keeps
        // its stable requestIndex and remains replayable instead of being overwritten or deleted.
        expect(await restarted.getPendingRecovery(root, "test-user")).toBeNull();
        expect(await restarted.readPendingRequest(root, "test-user", recovery!.requestIndex)).toMatchObject({
            requestIndex: 0, metadata: { traceId: "crashed-trace" },
            payload: { messages: [{ role: "user", content: "Continue the task" }] }, });
    });
    it("discards a recovery request that is already consumed or missing without failing", async () => {
        await journal.recordRequest(recordOptions({ traceId: "trace-1" }));
        await journal.completeTrace(root, "test-user", "trace-1");
        // 已完成/已丢弃/已被清理的记录都视为「没有需要放弃的内容」，
        // 否则前端弹窗既无法恢复也无法关闭。
        await expect(journal.discardRecovery(root, "test-user", 0)).resolves.toBeUndefined();
        await expect(journal.discardRecovery(root, "test-user", 42)).resolves.toBeUndefined();
        await expect(journal.discardRecovery(root, "other-user", 0)).resolves.toBeUndefined();
    });
    it("does not offer a recovery request for a trace that is still running", async () => {
        await journal.recordRequest(recordOptions({ traceId: "live-trace" }));
        journal.markTraceActive(root, "live-trace");
        expect(await journal.getPendingRecovery(root, "test-user")).toBeNull();
        await expect(journal.readPendingRequest(root, "test-user", 0)).rejects.toThrow("still running");
        journal.clearTraceActive(root, "live-trace");
        expect((await journal.getPendingRecovery(root, "test-user"))?.requestIndex).toBe(0);
        await expect(journal.readPendingRequest(root, "test-user", 0)).resolves.toMatchObject({ requestIndex: 0 });
    });
    it("keeps the newest pending request when pruning completed history", async () => {
        for (let index = 0; index < 100; index++) {
            await journal.recordRequest(recordOptions({ traceId: "history-trace", timestamp: index }));
        }
        await journal.completeTrace(root, "test-user", "history-trace");
        const pending = await journal.recordRequest(recordOptions({ traceId: "crash-trace", timestamp: 1000 }));
        expect(pending.requestIndex).toBe(100);
        for (let index = 1; index <= 20; index++) {
            await journal.recordRequest(recordOptions({ traceId: "crash-trace", timestamp: 1000 + index }));
        }
        const directory = path.join(root, ".llm-request");
        await expect(fs.access(path.join(directory, "request-100.json"))).resolves.toBeUndefined();
        expect((await fs.readdir(directory)).filter((file) => REQUEST_FILE.test(file))).toHaveLength(100);
        expect((await journal.getPendingRecovery(root, "test-user"))?.requestIndex).toBe(120);
    }, 60000);
    it("still prunes old pending requests when nothing else can be removed", async () => {
        for (let index = 0; index < 100; index++) {
            await journal.recordRequest(recordOptions({ traceId: `trace-${index}`, timestamp: index }));
        }
        const latest = await journal.recordRequest(recordOptions({ traceId: "latest-trace", timestamp: 200 }));
        expect(latest.requestIndex).toBe(100);
        const directory = path.join(root, ".llm-request");
        await expect(fs.access(path.join(directory, "request-0.json"))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.access(path.join(directory, "request-100.json"))).resolves.toBeUndefined();
        expect((await fs.readdir(directory)).filter((file) => REQUEST_FILE.test(file))).toHaveLength(100);
    }, 60000);
    it("answers recovery queries while a journal write is blocked", async () => {
        const initial = await journal.recordRequest(recordOptions({ timestamp: 1 }));
        let blockedTemporaryPath = "";
        let releaseWrite!: () => void;
        const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
        const realOpen = fs.open.bind(fs);
        const openSpy = vi.spyOn(fs, "open").mockImplementation((async (filePath: any, flags: any, mode?: any) => {
            if (String(filePath).endsWith(".tmp")) { blockedTemporaryPath = String(filePath);
                await writeGate;
            }
            return realOpen(filePath, flags, mode);
        }) as typeof fs.open);
        try {
            const pendingWrite = journal.recordRequest(recordOptions({ timestamp: 2 }));
            for (let attempt = 0; attempt < 50 && !blockedTemporaryPath; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            expect(blockedTemporaryPath).not.toBe("");
            const recovery = await Promise.race([
                journal.getPendingRecovery(root, "test-user"),
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error("recovery query blocked behind write")), 1000)),
            ]);
            expect(recovery).toMatchObject({ requestIndex: initial.requestIndex,
                metadata: { status: "pending", traceId: "trace-1" } });
            releaseWrite();
            await pendingWrite;
        } finally { releaseWrite();
            openSpy.mockRestore();
        }
    });
    it("finds the pending payload for a trace after parsing metadata of unrelated records", async () => {
        await journal.recordRequest(recordOptions({ traceId: "older-trace", timestamp: 1,
            payload: { model: "test-model", messages: [{ role: "user", content: "old" }], stream: true } }));
        await journal.recordRequest(recordOptions({ traceId: "target-trace", timestamp: 2,
            payload: { model: "test-model", messages: [{ role: "user", content: "target" }], stream: true } }));
        await journal.completeTrace(root, "test-user", "older-trace");
        const found = await journal.findLatestPendingRequestForTrace(root, "test-user", "target-trace", "主Agent");
        expect(found).toMatchObject({ requestIndex: 1, metadata: { traceId: "target-trace" },
            payload: { messages: [{ role: "user", content: "target" }] } });
        expect(await journal.findLatestPendingRequestForTrace(root, "test-user", "older-trace", "主Agent")).toBeNull();
    });
}, 60000);
