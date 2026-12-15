/**
 * 打包输入预检：这些目录/文件不入库（见 .gitignore），缺失时 electron-builder 对
 * extraResources 只会静默跳过，直到 verify-package 才暴露；干净 clone 上尤其容易踩。
 * 这里在 build 最前面 fail fast，并给出可执行的补救命令。
 *
 * 只检查「没有任何脚本自动生成」的输入：document-runtime（手工 vendoring 的 DLL）
 * 与 docling-models（任一 .onnx 模型）。officecli / ripgrep / workers 由 build 自身生成，
 * 放到这里检查会在干净构建上误报。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const problems: string[] = [];
function requireFile(relativePath: string, hint: string) { const target = path.join(ROOT, relativePath);
    if (!fs.existsSync(target))
        problems.push(`${relativePath} 缺失（${hint}）`);
}
function requireOnnxModel(relativeDir: string) { const directory = path.join(ROOT, relativeDir);
    let entries: string[] = [];
    try { entries = fs.readdirSync(directory);
    } catch {
        problems.push(`${relativeDir} 目录不存在（DOCLING_RS_MODELS_DIR=${relativeDir} pnpm run models:document）`);
        return;
    }
    if (!entries.some((name) => name.endsWith('.onnx'))) {
        problems.push(`${relativeDir} 中没有 .onnx 模型（DOCLING_RS_MODELS_DIR=${relativeDir} pnpm run models:document）`);
    }
}
const RUNTIME_DIR = 'resources/document-runtime/win-x64';
for (const file of ['DirectML.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']) {
    requireFile(`${RUNTIME_DIR}/${file}`, 'PDF→Markdown 原生依赖，需从 DirectML 官方运行时包手工 vendoring');
}
requireOnnxModel('resources/docling-models');
if (problems.length > 0) { console.error('[package-inputs] 打包输入不完整，已中断构建：');
    for (const problem of problems)
        console.error(`  - ${problem}`);
    console.error('说明：上述输入均为大体积二进制且不入库；缺失时打出来的包会在 PDF/模型相关功能上静默降级。');
    process.exit(1);
}
console.log('[package-inputs] document-runtime 与 docling-models 校验通过');
