/**
 * electron 主进程单测配置（第 79 轮新增）。
 *
 * 只服务于 vitest：生产构建链（esbuild）与本文件无关。
 * 运行方式（electron 自身没有 vitest 依赖，借用 server 的二进制）：
 *   cd electron && ../server/node_modules/.bin/vitest run --config vitest.config.ts
 *
 * 注意：配置由 vite 以 ESM 加载，必须用 import.meta.url 求目录——`__dirname` 在这里是
 * undefined，会让 root/alias 变成 undefined，表现为测试文件里 `describe(...)` 报
 * "Cannot read properties of undefined (reading 'config')"。
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export default {
    root: here,
    resolve: {
        alias: {
            // 与 electron 构建脚本一致：@ → ../server/src
            '@': path.resolve(here, '../server/src'),
            // 单测环境没有真实 electron：用替身模块保证 import 可解析，行为由注入 seam 控制
            electron: path.resolve(here, 'test/electron-stub.ts'),
        },
    },
    test: {
        environment: 'node',
        include: ['src/main/**/*.test.ts'],
        testTimeout: 20_000,
        // electron 自身没有 vitest 依赖，测试文件 `import { describe } from 'vitest'`
        // 会解析到不完整的副本（表现为 "Cannot read properties of undefined (reading 'config')"）。
        // 打开全局注入后，用例直接用 describe/it/expect/vi，不再 import vitest。
        globals: true,
    },
};