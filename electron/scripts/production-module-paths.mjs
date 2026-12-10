/**
 * 生产 worker 的模块解析引导（esbuild banner）。
 *
 * `resources/workers/*.cjs` 位于 app.asar 之外：Node 默认只从该目录向上查找
 * node_modules，而 electron-builder 把 JS 依赖放进 `resources/app.asar/node_modules`、
 * 原生包放进 `resources/app.asar.unpacked/node_modules`。凡是 bundle 里保留 external
 * 或被依赖动态 `require()` 的模块（simple-git、sharp、ajv runtime 等），在干净的生产机
 * 上都会以 MODULE_NOT_FOUND 启动失败；开发机上则因为能向上走到仓库 node_modules 而
 * 恰好通过，形成难以发现的假阳性。
 *
 * 这段引导在 bundle 最前面执行：
 * 1. 把 app.asar / app.asar.unpacked / 上级 node_modules 注入 `module.paths`；
 * 2. 同步写入 `process.env.NODE_PATH`，让 worker 再派生的子进程也能解析。
 *
 * 候选根目录同时覆盖生产（resources/workers → process.resourcesPath）与开发
 * （electron/dist/workers → electron/node_modules）两种布局。
 */
export const PRODUCTION_MODULE_PATHS_MARKER = 'PRODUCTION_MODULE_PATHS_BOOTSTRAP';

export function productionModulePathsBanner() {
    return `
/* ${PRODUCTION_MODULE_PATHS_MARKER} */
(function bootstrapProductionModulePaths() {
    var nodePath = require('node:path');
    var nodeFs = require('node:fs');
    var bases = [];
    if (typeof process.resourcesPath === 'string' && process.resourcesPath) bases.push(process.resourcesPath);
    bases.push(nodePath.resolve(__dirname, '..'));
    bases.push(nodePath.resolve(__dirname, '..', '..'));
    var candidates = [];
    for (var index = 0; index < bases.length; index++) {
        var base = bases[index];
        candidates.push(nodePath.join(base, 'app.asar', 'node_modules'));
        candidates.push(nodePath.join(base, 'app.asar.unpacked', 'node_modules'));
        candidates.push(nodePath.join(base, 'node_modules'));
    }
    var existing = [];
    for (var candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
        var candidate = candidates[candidateIndex];
        try {
            if (nodeFs.existsSync(candidate) && existing.indexOf(candidate) === -1) existing.push(candidate);
        } catch (error) { /* 忽略不可读路径 */ }
    }
    if (existing.length === 0) return;
    var delimiter = process.platform === 'win32' ? ';' : ':';
    var previous = typeof process.env.NODE_PATH === 'string'
        ? process.env.NODE_PATH.split(delimiter).filter(Boolean)
        : [];
    var merged = existing.concat(previous).filter(function (entry, position, list) {
        return list.indexOf(entry) === position;
    });
    process.env.NODE_PATH = merged.join(delimiter);
    for (var pathIndex = existing.length - 1; pathIndex >= 0; pathIndex--) {
        if (module.paths.indexOf(existing[pathIndex]) === -1) module.paths.unshift(existing[pathIndex]);
    }
})();`.trim();
}
