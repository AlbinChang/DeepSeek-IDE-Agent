import { existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PROJECT_ROOT } from '@/utils/PathUtils.js';
const TABLEFORMER = ['encoder_fp16.onnx', 'decoder_int8.onnx', 'bbox.onnx', 'bbox.onnx.data'] as const;
function completeModelDir(dir: string): boolean { return existsSync(path.join(dir, 'layout_heron_int8.onnx'))
        && TABLEFORMER.every(file => existsSync(path.join(dir, 'tableformer', file)));
}
/** 显式配置优先；生产包使用 resources/docling-models，开发使用仓库资源目录。 */
export function resolveDocumentModelsDir(): string | undefined {
    const configured = process.env.DOCLING_RS_MODELS_DIR?.trim();
    if (configured)
        return path.resolve(configured);
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string;
    }).resourcesPath;
    const candidates = [resourcesPath ? path.join(resourcesPath, 'docling-models') : undefined,
        path.join(PROJECT_ROOT, 'electron', 'resources', 'docling-models'),
        path.join(PROJECT_ROOT, 'resources', 'docling-models'),
    ].filter((candidate): candidate is string => Boolean(candidate));
    return candidates.find(completeModelDir);
}
function setEnvIfMissing(name: string, value: string): void { if (!process.env[name]?.trim())
        process.env[name] = value;
}
/** 只配置只读模型路径；转换输出仍由会话 sessionDir 隔离。 */
export function configureDocumentModels(): void { const models = resolveDocumentModelsDir();
    if (models) { setEnvIfMissing('DOCLING_LAYOUT_ONNX', path.join(models, 'layout_heron_int8.onnx'));
        setEnvIfMissing('DOCLING_TABLEFORMER_ENCODER', path.join(models, 'tableformer', 'encoder_fp16.onnx'));
        setEnvIfMissing('DOCLING_TABLEFORMER_DECODER', path.join(models, 'tableformer', 'decoder_int8.onnx'));
        setEnvIfMissing('DOCLING_TABLEFORMER_BBOX', path.join(models, 'tableformer', 'bbox.onnx'));
        return;
    }
    if (process.env.DOCLING_LAYOUT_ONNX)
        return;
    const home = process.env.DOCLING_RS_HOME
        ? path.resolve(process.env.DOCLING_RS_HOME)
        : path.join(os.homedir(), '.cache', 'docling.rs');
    const modelRoot = existsSync(path.join(home, '.models')) ? path.join(home, '.models') : path.join(home, 'models');
    const candidate = path.join(modelRoot, 'layout_heron_int8.onnx');
    if (existsSync(candidate))
        process.env.DOCLING_LAYOUT_ONNX = candidate;
}
