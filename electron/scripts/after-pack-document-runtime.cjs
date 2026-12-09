/**
 * electron-builder afterPack hook.
 *
 * docling.rs 的 Windows N-API 依赖 DirectML.dll 与 VC++ Runtime。这些 DLL 不一定
 * 存在于目标机的 System32；离线生产包必须和 docling 的 .node 放在同一目录，
 * 让 Windows loader 按 altered search path 优先命中。
 */
const fs = require('node:fs');
const path = require('node:path');

const REQUIRED_RUNTIME_FILES = [
    'DirectML.dll',
    'msvcp140.dll',
    'msvcp140_1.dll',
    'vcruntime140.dll',
    'vcruntime140_1.dll',
];

function assertPeMachine(filePath, expectedMachine) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const dosHeader = Buffer.alloc(0x100);
        const bytesRead = fs.readSync(fd, dosHeader, 0, dosHeader.length, 0);
        if (bytesRead < 0x40 || dosHeader.readUInt16LE(0) !== 0x5a4d) {
            throw new Error(`${path.basename(filePath)} 不是有效的 PE 文件`);
        }
        const peOffset = dosHeader.readUInt32LE(0x3c);
        if (peOffset <= 0) throw new Error(`${path.basename(filePath)} PE offset 无效`);

        const peHeader = Buffer.alloc(6);
        if (fs.readSync(fd, peHeader, 0, peHeader.length, peOffset) !== peHeader.length) {
            throw new Error(`${path.basename(filePath)} PE header 不完整`);
        }
        if (peHeader.readUInt32LE(0) !== 0x00004550) {
            throw new Error(`${path.basename(filePath)} 缺少 PE signature`);
        }
        const machine = peHeader.readUInt16LE(4);
        if (machine !== expectedMachine) {
            const actual = machine.toString(16);
            const expectedText = expectedMachine.toString(16);
            throw new Error(
                `${path.basename(filePath)} PE 架构错误：machine=0x${actual}，期望 x64(0x${expectedText})`,
            );
        }
    } finally {
        fs.closeSync(fd);
    }
}

module.exports = async function afterPackDocumentRuntime(context) {
    if (context.electronPlatformName !== 'win32') return;

    const sourceDir = path.resolve(__dirname, '..', 'resources', 'document-runtime', 'win-x64');
    const nativeDir = path.join(
        context.appOutDir,
        'resources',
        'app.asar.unpacked',
        'node_modules',
        'docling.rs-win32-x64-msvc',
    );
    const nativeFile = path.join(nativeDir, 'docling-rs.win32-x64-msvc.node');
    if (!fs.existsSync(nativeFile)) {
        throw new Error(`未找到 docling.rs 原生模块：${nativeFile}`);
    }

    assertPeMachine(nativeFile, 0x8664);
    for (const name of REQUIRED_RUNTIME_FILES) {
        const source = path.join(sourceDir, name);
        const target = path.join(nativeDir, name);
        if (!fs.existsSync(source)) {
            throw new Error(`缺少 docling.rs 运行库：${source}`);
        }
        const stat = fs.statSync(source);
        if (!stat.isFile() || stat.size === 0) {
            throw new Error(`docling.rs 运行库无效：${source}`);
        }
        fs.copyFileSync(source, target);
        assertPeMachine(target, 0x8664);
    }

    for (const name of [
        'DirectML-LICENSE.txt',
        'DirectML-LICENSE-CODE.txt',
        'DirectML-ThirdPartyNotices.txt',
        'DirectML.nuspec',
    ]) {
        const source = path.join(sourceDir, name);
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(nativeDir, name));
    }

    console.log(`[afterPack] docling.rs x64 runtime copied to ${nativeDir}`);
};
