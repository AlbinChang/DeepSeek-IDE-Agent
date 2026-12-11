# Electron 33 → 36 升级实施报告（2026-12-11）

## 结论

**升级完成，全部验证通过，生产包可交付离线使用。** Electron 从 `33.4.11` 升到 `36.9.5`，构建、打包、34 项探针、真实启动冒烟、preload/IPC 通路检查、服务端与客户端全量回归全部通过，且回归数字与升级前**完全一致**。

## 一、版本变更

| 项 | 升级前 | 升级后 |
| --- | --- | --- |
| Electron | 33.4.11 | **36.9.5** |
| Chromium | 130.0.6723.191 | **136.0.7103.177**（UA 实测） |
| 内置 Node | 20.18.3 | **22.14** |
| Node ABI (modules) | 130 | 127 |

改动范围很小：

- `electron/package.json`：`"electron": "^33.4.11"` → `"^36.9.5"`（唯一代码级改动）
- `pnpm-lock.yaml`：已更新并包含 `electron@36.9.5` 节点（已核实，避免下次 `--frozen-lockfile` 退回 33）

原生模块**没有任何改动**：node-pty / sharp / @duckdb/node-api / docling.rs 都是 N-API，换 ABI 不需重编译，探针里四项 `native:*` 全部 OK 印证了这一点。

## 二、过程中的一个坑（供复现时避坑）

`pnpm install --no-frozen-lockfile` **跑了 30 分钟未完成被终止**：包版本已更新，但卡在 Electron 二进制下载（`electron/node_modules/electron/dist/version` 缺失）。

处理方式：清掉遗留的 `pnpm-native` 进程后，绕过全量安装，直接补二进制：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node electron/node_modules/electron/install.js
```

退出码 0，`dist/version` = `36.9.5`。打包时同样带上 `ELECTRON_MIRROR`，electron-builder 拉 dist 也走镜像。

**结论**：以后在这台机器上升 Electron，先设 `ELECTRON_MIRROR` 再 install，否则会长时间卡在下载。

## 三、验证证据

| 环节 | 命令/方式 | 结果 |
| --- | --- | --- |
| 全链路构建 | `pnpm run build` | 退出码 0（renderer 34.14s，`dist/renderer` 已复制） |
| 打包 | `electron-builder --dir`（带镜像） | 退出码 0；`afterPack` 已复制 docling x64 运行库 |
| 打包探针 | `verify-package.mjs` | **34/34 全绿** |
| 真实启动冒烟 | CDP 启动 `win-unpacked` | `#root` 已渲染、工作区锁定态正常、无页面异常 |
| preload/IPC 通路 | CDP 交互检查 | 桥完整暴露（agent/file/terminal/git 等），`ipcProbe = ok`，无 CSP 违规 |
| 服务端类型检查 | `tsc --noEmit` | 退出码 0 |
| 服务端全量 | `vitest run` | **174 文件 / 1659 通过 / 47 跳过**（与基线一致） |
| 客户端类型检查 | `tsc -b` | 退出码 0 |
| 客户端全量 | `vitest run` | **36 文件 / 215 通过**（与基线一致） |

探针中与升级最相关的几项都过了：

- `runtime:node-pty-spawn` — ConPTY 实际 spawn 并回显 OK（这是 Windows 终端最易受 Electron 升级影响的一环）
- `runtime:browser` — Chrome + WebGL OK
- `native:docling-rs` — N-API 转换 OK；`runtime:document-pdf-quality-offline` — 离线 PDF 质检 1764ms、8 headings / 5 table rows
- `native:duckdb` + `runtime:duckdb-query`（SELECT 42）+ `runtime:duckdb-worker` 握手 OK
- `resources:ripgrep` — 15.0.0 真实检索 OK
- `resources:officecli` 1.0.164、`runtime:office-worker` 握手 OK
- `resources:.env-absent` — 包内不含 `.env`，密钥仍走 userData
- `resources:blender-venv` — absent（可选安装，与阶段 0 一致）

## 四、离线可用性说明

- 34 项探针均在**本地离线条件下**执行真实运行时检查（启动 worker、跑 native 转换、真检索、真 TCP 往返），没有依赖联网安装依赖。
- 包内 `resources/` 自带：18 个 worker、three 运行时光栅、docling 模型 10 文件 + 6 个 x64 原生运行库、officecli、ripgrep、typescript-runtime、14 个 skills。
- 部署方式不变：**整目录复制** `electron/release/win-unpacked`，入口 `DeepSeek IDE Agent.exe`。

## 五、残余风险与未验证项

1. **Electron 36 本身已 EOL**（官方支持 2025-10-28 结束）。本次升级拿到的是「脱离 Chromium 130 的老漏洞面」，不是当前支持窗口；后续仍需规划升到 43/44。
2. **内置 Node 22.14 仍低于 `likec4` 新版要求的 22.23.3**，所以 likec4 继续锁 1.45.0，本次升级不改变这一约束。
3. **electron-builder 仍是 25.1.8**（未升 26.x）。本次打包实测正常，但 25.x 对新 Electron 的官方支持有限，属于「能用但要盯着」的状态。
4. **未逐条核对 33→36 的 breaking changes**。回归全绿说明现有功能面没被打坏，但不等于覆盖了所有边界行为。
5. **交互面只做了桥与单条 IPC 的验证**，终端输入输出、3D 预览、Git 面板的 UI 级交互未逐项点验（底层能力已由探针的 `runtime:node-pty-spawn`、`runtime:browser` 覆盖）。
6. **未在生产真机试运行**。建议整目录替换后观察 1–3 天。
7. 未创建任何 Git 提交；`electron/package.json` 与 `pnpm-lock.yaml` 处于已修改未提交状态。

## 六、回滚方式

旧包 `release/win-unpacked` 已被 36 覆盖，回滚需要重打包：

1. `electron/package.json` 改回 `"electron": "^33.4.11"`
2. `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ pnpm install --no-frozen-lockfile`（或同样用 `install.js` 补二进制）
3. `pnpm run build && ELECTRON_MIRROR=... npx electron-builder --dir && node scripts/verify-package.mjs`
4. 复跑冒烟

预计 10–15 分钟。

## 七、产物

- 生产目录：`electron/release/win-unpacked`（Electron 36.9.5，34/34 探针通过）
- 变更文件：`electron/package.json`、`pnpm-lock.yaml`
- 临时验证脚本（不入库）：`%TEMP%\gui-smoke.cjs`、`%TEMP%\electron36-interop.cjs`