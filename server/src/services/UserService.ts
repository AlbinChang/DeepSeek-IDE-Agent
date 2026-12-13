import * as path from 'path';
import { formatBeijingIso } from '@/utils/TimeUtils.js';
import { quarantineStateFile, readJsonState, writeJsonStateAtomic } from '@/utils/AgentSessionState.js';

export interface UserProfile {
    userId: string;
    userName: string;
    registeredAt: string;
}

/**
 * 对应技术规范 3.4 节：用户入驻与身份管理
 */
export class UserService {
    private static REGISTRY_FILE = '.ide-agent/user_registry.json';

    static async registerUser(workspaceRoot: string, userId: string, userName: string): Promise<UserProfile> {
        // 1. 长度限制 10
        if (userId.length > 10 || userName.length > 10) {
            throw new Error('User ID and Name must be 10 characters or less.');
        }

        const registryPath = path.join(workspaceRoot, this.REGISTRY_FILE);
        const users = await this.loadUsers(registryPath);

        // 2. 唯一性校验
        if (users.find(u => u.userId === userId)) {
            throw new Error(`User ID "${userId}" already exists.`);
        }

        const newUser: UserProfile = {
            userId,
            userName,
            registeredAt: formatBeijingIso()
        };

users.push(newUser);
        // 原子写：进程中断只会留下孤立 .tmp，不会把注册表截断成非法 JSON。
        // 直写被截断时 loadUsers 解析失败 → 返回空数组 → 下次注册会覆盖历史用户。
        await writeJsonStateAtomic(registryPath, users);

        return newUser;
    }

    static async getUser(workspaceRoot: string, userId: string): Promise<UserProfile | null> {
        const registryPath = path.join(workspaceRoot, this.REGISTRY_FILE);
        const users = await this.loadUsers(registryPath);
        return users.find(u => u.userId === userId) || null;
    }

private static async loadUsers(registryPath: string): Promise<UserProfile[]> {
        let parsed: unknown;
        try {
            parsed = await readJsonState(registryPath);
        } catch (error) {
            // 损坏/不可读的注册表不能静默当作空数组：下一次注册会把历史用户整体覆盖。
            // 隔离坏文件（`*.corrupt-<ts>`）保留现场后再按空注册表继续，日志可追溯。
            await quarantineStateFile(registryPath, error);
            return [];
        }
        if (parsed === undefined) return [];
        if (!Array.isArray(parsed)) {
            await quarantineStateFile(registryPath, new Error(`Invalid user registry ${registryPath}: expected an array`));
            return [];
        }
        return parsed.filter((item): item is UserProfile =>
            Boolean(item)
            && typeof item === 'object'
            && typeof (item as UserProfile).userId === 'string',
        );
    }

    /**
     * 获取用户专属存放路径 (对齐 18.0 节隔离规范)
     */
    static getUserDataDir(workspaceRoot: string, userId: string): string {
        return path.join(workspaceRoot, '.ide-agent/users', userId);
    }
}
