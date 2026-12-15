import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
/**
 * 建立用于加载外部依赖的 require。
 *
 * 打包后 worker 位于 resources/workers（app.asar 之外）：默认的 CJS 搜索路径与
 * ESM `import()` 都找不到 `app.asar/node_modules`，开发机上却能沿目录向上走到
 * 仓库 node_modules，形成「开发正常、生产 MODULE_NOT_FOUND」的假阳性。
 * 这里优先以 `<resources>/app.asar/package.json` 为基准创建 require，借助
 * Electron 的 asar 解析加载依赖；源码/开发环境回退到调用方给出的模块 URL。
 */
export function createPackagedRequire(fallbackUrl: string | URL): NodeRequire {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string;
    }).resourcesPath;
    if (resourcesPath) { const appManifest = path.join(resourcesPath, 'app.asar', 'package.json');
        if (existsSync(appManifest))
            return createRequire(appManifest);
    }
    return createRequire(fallbackUrl);
}
/** 取 CJS 互操作后的默认导出（`require('sharp')` 返回函数本身，ESM 动态导入返回 { default }）。 */
export function interopDefault<T>(module: T | { default: T;
}): T { if (module && typeof module === 'object' && 'default' in (module as object)) { return (module as { default: T;
        }).default;
    }
    return module as T;
}
