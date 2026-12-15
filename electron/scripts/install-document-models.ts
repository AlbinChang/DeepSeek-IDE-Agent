/**
 * 安装数字版 PDF quality 模式所需的 CPU 模型。
 * 仅使用 docling.rs 官方 models-v1 资产（可用 DOCLING_RS_MODELS_URL 指定镜像），
 * 每个文件都以官方 SHA256SUMS 中固定的摘要校验；损坏或未校验文件不会生效。
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
const BASE_URL = (process.env.DOCLING_RS_MODELS_URL
    || 'https://github.com/docling-project/docling.rs/releases/download/models-v1').replace(/\/$/, '');
const TARGET = process.env.DOCLING_RS_MODELS_DIR
    || path.join(os.homedir(), '.cache', 'docling.rs', 'models');
const TIMEOUT_MS = Number(process.env.DOCUMENT_MODEL_DOWNLOAD_TIMEOUT_MS || 900000);
const ASSETS = [
    ['layout_heron_int8.onnx', 'layout_heron_int8.onnx', '387be1f67bd58ec7fc575c53966492890d91af0810866bb383af45a18cc66161'],
    ['encoder_fp16.onnx', 'tableformer/encoder_fp16.onnx', '3fb23e039b635ad34ac8a8984d9521e6bb596bd8bac2be1ce16b02deb4fb52d8'],
    ['decoder_int8.onnx', 'tableformer/decoder_int8.onnx', '833a5d156d9ab7ab30230e2d827d5030a51092f59015d0a337b222bb47a6b267'],
    ['bbox.onnx', 'tableformer/bbox.onnx', 'a3cd88ae198bd8ae3338fbb89cf2f054474c964ae5001611727db7240eaf1125'],
    ['bbox.onnx.data', 'tableformer/bbox.onnx.data', 'e936773730de30a2d10528f69e064fd9fd222259aa65078c421f3186b5b7e36a'],
    ['MODELS_NOTICE.md', 'MODELS_NOTICE.md', '2b334a854da0ebe7eb0a64be71233a61b73ee39e3cd77a71b71f2809913fc526'],
    ['LICENSE-Apache-2.0.txt', 'LICENSE-Apache-2.0.txt', '074e6e32c86a4c0ef8b3ed25b721ca23aca83df277cd88106ef7177c354615ff'],
    ['LICENSE-CDLA-Permissive-2.0.txt', 'LICENSE-CDLA-Permissive-2.0.txt', '4531a67d443284d93ffed0803df5b10634aff21c3d77e381f2d48af01d875868'],
];
async function sha256(filePath: any) { const data = await fs.readFile(filePath);
    return createHash('sha256').update(data).digest('hex');
}
async function download(url: any) { let lastError: any;
    for (let attempt = 1; attempt <= 3; attempt += 1) { try {
            const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
            if (!response.ok)
                throw new Error(`HTTP ${response.status}`);
            return Buffer.from(await response.arrayBuffer());
        } catch (error) { lastError = error;
            if (attempt < 3)
                await new Promise<any>((resolve) => setTimeout(resolve, attempt * 2000));
        }
    }
    throw lastError;
}
for (const [asset, relativeTarget, expected] of ASSETS) { const output = path.join(TARGET, relativeTarget);
    if (existsSync(output) && await sha256(output) === expected) {
        console.log(`= ${relativeTarget} (verified, already installed)`);
        continue;
    }
    console.log(`> ${asset}`);
    const data = await download(`${BASE_URL}/${asset}`);
    const actual = createHash('sha256').update(data).digest('hex');
    if (actual !== expected) {
        throw new Error(`${asset}: SHA256 mismatch (expected ${expected}, got ${actual}); refusing to install`);
    }
    await fs.mkdir(path.dirname(output), { recursive: true });
    const temporary = `${output}.${process.pid}.download`;
    await fs.writeFile(temporary, data);
    await fs.rename(temporary, output);
    console.log(`  installed ${relativeTarget} (${data.length} bytes)`);
}
console.log(`Document quality models ready: ${TARGET}`);
console.log('OCR models are intentionally not installed: this profile targets born-digital PDFs with noOcr=true.');
