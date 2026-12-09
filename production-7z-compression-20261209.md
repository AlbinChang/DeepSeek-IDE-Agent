# 生产包高效 7z 分卷压缩

## 任务要求

### 用户原始 QUERY
> 用户自己用360压缩软件，把win-unpacked按10MB分片压缩成7z格式，但是压缩比不高，需要你专门下一个脚本高效压缩，支持用户一键运行完成压缩

### 明确调整
无

### 需求清单
- r1（must/delivery）：提供可一键运行的压缩脚本，输入为 `electron\release\win-unpacked` 整个目录。
- r2（must/content）：使用 7z 格式，按 10 MB 分卷输出，兼容用户现有分片交付方式。
- r3（must/content）：采用高于 360 默认压缩率的高压缩参数，并实测压缩率与耗时。
- r4（must/delivery）：脚本不得删除或修改 `win-unpacked` 源目录，不覆盖用户现有 `win-unpacked.7z.*` 包。
- r5（must/content）：输出完成后校验分卷完整性与 7z 测试完整性。
- r6（should/delivery）：自动定位 7-Zip；缺失时提供可复现的引导方式，避免用户手工配置。
- r7（must/delivery）：不创建 Git 提交，保留用户现有未提交改动。

## 环境理解
- 源目录：`D:\web-ide-agent\electron\release\win-unpacked`，约 1016 MiB、291 个文件。
- 现有 360 产物：`win-unpacked.7z.001` 至 `.047`，合计约 468 MiB，压缩率约 46%。
- 系统 PATH 与 Program Files 未发现 7z/7za/7zr；项目 node_modules 未发现 7zip-bin 可执行文件。
- 机器 20 逻辑核、约 64 GiB 内存；D 盘可用约 856 GiB。
- 已内置 x64 `7za.exe`（25.01）作为默认压缩器，并保留 x86 `7zr.exe`（26.04）作为自动降级；脚本无需系统安装 7-Zip。
- 生产包内含 188 MB 主 exe、175 MB `app.asar`、多个 ONNX 模型和原生 DLL，适合固实 LZMA2 压缩。

## 规划及进度

### 当前计划
- [x] 实测 LZMA2/BCJ 参数组合，确定压缩率与耗时的平衡点。
- [x] 实现 PowerShell 压缩脚本与一键 `.cmd` 启动器，加入 7-Zip 自动定位/引导。
- [x] 对完整 `win-unpacked` 执行压缩，校验分卷、完整性和压缩率。
- [x] 更新过程文档并交付脚本、启动器和压缩产物说明。

### 未解决项与下一步
- 无已知阻断项。双击根目录 `一键压缩生产包.cmd` 即可复用；默认输出 `electron\release\7z-package`，不覆盖 release 根目录现有 360 分卷。
- 生产分卷已生成并通过完整性校验，可直接按 `.001` 起整组分发。

## 关键证据及证据分析

- 360 现有包：47 个 10 MB 分卷，合计 490,060,465 字节；源目录 1,063,711,756 字节，压缩率 46.07%。
- 最终生产包：42 个 10 MiB 分卷，合计 434,111,119 字节（414.00 MiB），压缩率 40.81%，耗时 214.6 秒；比 360 包减少 55,949,346 字节（53.36 MiB），体积缩小 11.42%。
- `7za t win-unpacked.7z.001` 返回 `Everything is Ok`：63 个目录、291 个文件、原始大小 1,063,711,756 字节、压缩大小 434,111,119 字节；固实块开启。
- 一键 `.cmd` 临时夹具测试返回 0，完成压缩、完整性校验、SHA256 和 build-info 输出；输出目录等于源目录的保护测试返回 1，符合预期。
- 大文件分布：主 exe 180 MiB、`app.asar` 167 MiB、`layout_heron.onnx` 164 MiB、`layout_heron_int8.onnx` 65 MiB、`docling-rs.node` 63 MiB、`duckdb.dll` 59 MiB。

## 工具使用与问题反馈

- 官方 `https://www.7-zip.org/a/7zr.exe` 首次请求返回 502，改用 `https://7-zip.org/a/7zr.exe` 下载成功；脚本需准备备用下载地址。
- x86 `7zr.exe` 在完整包 128 MiB 字典、8 线程下报 `Can't allocate required memory`；已改为优先使用 x64 `7za.exe`，默认 256 MiB 字典。仅存在 7zr 时自动降为 64 MiB 字典、4 线程。
- 主程序实测纯 LZMA2 为 49,759,589 字节，BCJ 为 56,945,754 字节，BCJ2 在 x86 版内存失败；最终不手工指定 BCJ/BCJ2。

## 中间产物与文档

- 一键启动器：`D:\web-ide-agent\一键压缩生产包.cmd`。
- 压缩脚本：`D:\web-ide-agent\tools\compress-win-unpacked.ps1`。
- 便携压缩器：`D:\web-ide-agent\tools\7z\7za.exe`、`7zr.exe`，附 README 与 License。
- 最终生产分卷：`D:\web-ide-agent\electron\release\7z-package\win-unpacked.7z.001` 至 `.042`，附 `SHA256SUMS.txt`、`build-info.txt`、`compress.log`。
- 本工作文档：`D:\web-ide-agent\production-7z-compression-20261209.md`。
