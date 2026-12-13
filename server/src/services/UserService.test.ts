import { afterAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { UserService } from "./UserService.js";

const TEST_ROOT = path.join(os.tmpdir(), `user-service-test-${Date.now()}`);
const REGISTRY = ".ide-agent/user_registry.json";

function registryPath(root: string) {
    return path.join(root, REGISTRY);
}

describe("UserService — 注册表读写", () => {
    afterAll(() => {
        fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    });

    it("注册后可读回，且重复 userId 被拒绝", async () => {
        const root = path.join(TEST_ROOT, "basic");
        const profile = await UserService.registerUser(root, "u1", "用户一");
        expect(profile).toMatchObject({ userId: "u1", userName: "用户一" });
        expect(await UserService.getUser(root, "u1")).toMatchObject({ userId: "u1" });

        await expect(UserService.registerUser(root, "u1", "另一个")).rejects.toThrow("already exists");
        expect(await UserService.getUser(root, "missing")).toBeNull();
    });

    it("超过 10 字符的 userId / userName 被拒绝", async () => {
        const root = path.join(TEST_ROOT, "limits");
        await expect(UserService.registerUser(root, "12345678901", "n")).rejects.toThrow("10 characters");
        await expect(UserService.registerUser(root, "u", "12345678901")).rejects.toThrow("10 characters");
    });

    it("写入后不留 .tmp 残骸（原子写）", async () => {
        const root = path.join(TEST_ROOT, "atomic");
        await UserService.registerUser(root, "u-atomic", "原子写");
        const entries = fs.readdirSync(path.join(root, ".ide-agent"));
        expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
        expect(JSON.parse(fs.readFileSync(registryPath(root), "utf8"))).toHaveLength(1);
    });
});

describe("UserService — 注册表损坏时的自愈", () => {
    afterAll(() => {
        fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    });

    it("非法 JSON 注册表被隔离，注册继续且旧内容保留在 .corrupt 文件", async () => {
        const root = path.join(TEST_ROOT, "corrupt-json");
        fs.mkdirSync(path.join(root, ".ide-agent"), { recursive: true });
        fs.writeFileSync(registryPath(root), "{broken", "utf8");

        // 关键行为：不能抛错锁死注册；也不能静默覆盖（旧文件必须留档）
        const profile = await UserService.registerUser(root, "u2", "用户二");
        expect(profile.userId).toBe("u2");

        const entries = fs.readdirSync(path.join(root, ".ide-agent"));
        const quarantined = entries.filter((name) => name.startsWith("user_registry.json.corrupt-"));
        expect(quarantined).toHaveLength(1);
        expect(fs.readFileSync(path.join(root, ".ide-agent", quarantined[0]), "utf8")).toBe("{broken");

        expect(JSON.parse(fs.readFileSync(registryPath(root), "utf8")).map((u: any) => u.userId))
            .toEqual(["u2"]);
    });

    it("结构不是数组时同样隔离并按空注册表继续，读取返回 null", async () => {
        const root = path.join(TEST_ROOT, "corrupt-shape");
        fs.mkdirSync(path.join(root, ".ide-agent"), { recursive: true });
        fs.writeFileSync(registryPath(root), JSON.stringify({ users: [] }), "utf8");

        expect(await UserService.getUser(root, "u3")).toBeNull();
        const entries = fs.readdirSync(path.join(root, ".ide-agent"));
        expect(entries.some((name) => name.startsWith("user_registry.json.corrupt-"))).toBe(true);
    });

    it("条目缺少 userId 时被过滤，不影响合法用户读取", async () => {
        const root = path.join(TEST_ROOT, "mixed");
        fs.mkdirSync(path.join(root, ".ide-agent"), { recursive: true });
        fs.writeFileSync(registryPath(root), JSON.stringify([
            { userId: "ok", userName: "合法", registeredAt: "2026-01-01T00:00:00+08:00" },
            { userName: "无边" },
            null,
            "garbage",
        ]), "utf8");

        expect(await UserService.getUser(root, "ok")).toMatchObject({ userId: "ok" });
        expect(await UserService.getUser(root, "u")).toBeNull();
    });
});