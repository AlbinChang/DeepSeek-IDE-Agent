# 生产交付前全仓库代码检视报告

日期：2026-12-08  
工程：`D:\web-ide-agent`（Electron 33 + React 19 + TypeScript + pnpm workspace）

## 1. 交付结论

**当前构建可进入生产交付流程，但属于“条件通过”，不是零已知风险声明。**

已完成全仓库静态检视、缺陷修复、测试回归、完整生产打包、打包探针和生产进程冒烟。Server/Client 类型检查通过，Server 1464 项测试通过，Client 179 项测试通过，生产探针 23/23 通过，生产可执行文件可正常启动。

同时确认了一个必须修复后部署的安全问题：旧打包配置会把包含密钥的 `.env` 打进安装包。现已移除并完成重打包，当前 `electron\release\win-unpacked\resources\.env` 不存在。

## 2. 检视范围

- `electron/src`：主进程、preload、全部 IPC、worker 生命周期、窗口安全与退出。
- `server/src`：会话/Agent 主链路、工具与文件边界、Git 写操作、Workflow、持久化、进程与队列。
- `client/src`：会话工作区、SSE 重连、编辑器/缓存、文件树、设置、IndexedDB、CSV/Monaco 性能链路。
- `electron/scripts` 与 `electron-builder.yml`：构建、资源清单、原生模块、生产探针。

说明：外部依赖按集成边界审查，未逐行审计 `node_modules`；真实 LLM、OfficeCLI、真实 PostgreSQL、目标机浏览器等环境相关能力以现有跳过项和打包探针为边界，不宣称在所有外部环境中已验证。

## 3. 本轮已修复的关键缺陷

| 级别 | 位置 | 问题与影响 | 修复与验证 |
|---|---|---|---|
| P0 | `client/src/components/FileEditor.tsx` / `App.tsx` | 缓存键为工作区相对路径，切换工作区后同路径文件可能显示旧内容，继续保存可写坏新工作区文件 | 工作区切换时清空模块级编辑器缓存；Agent 文件变更增加工作区校验和按路径请求序号 |
| P1 安全 | `electron/electron-builder.yml` / `electron/src/main/index.ts` | `.env`（含 API Key）被复制进 `resources/.env` 随安装包分发，并覆盖用户配置 | 移除打包项，仅从用户数据目录读取 `.env`；探针改为“不得打包”断言，当前包已确认无该文件 |
| P1 安全 | `electron/src/main/index.ts` | 生产包仍可被 `ELECTRON_E2E_URL` 指向远程页面并继承 preload 特权 | 仅未打包进程允许 E2E URL；外链转系统浏览器，禁止任意新窗口/跨源导航 |
| P1 稳定性 | `electron/src/main/index.ts` | 初始化异常未捕获，窗口显示但全部 IPC 未注册；shutdown 不返回可永久驻留 | 增加 fatal 错误提示并退出，退出流程增加 15s 强制兜底；渲染进程异常增加恢复逻辑 |
| P1 正确性 | `electron/src/main/ipc/settings-handlers.ts` | `settings:set/sync` 计算了工作区路径，实际却写入 `PROJECT_ROOT`，导致“设置不生效” | 真实 root 传入持久化函数；Electron 主进程构建通过 |
| P1 数据安全 | `server/src/services/GitService.ts` | 多文件 discard 时，后一个 rename 失败会让已移动文件消失且拿不到备份清单 | 失败时按逆序回滚已移动文件；新增 19 项 GitService 测试中的回滚用例 |
| P1 文件边界 | `server/src/utils/PathUtils.ts` | 写入路径仅做字符串前缀判断，symlink/junction 可逃逸；Windows 大小写差异会误拒合法路径 | 增加 realpath 边界校验与 Windows 大小写折叠；新增 junction 越界测试 |
| P1 取消语义 | `server/src/services/AgentChatComponent.ts` | abort 被当成正常结束，可能推送“目标已达成”并把 trace 标成 completed | 外层循环检测 abort 后进入 AbortError 路径；相关 loop 测试通过 |
| P1 UI 竞态 | `client/src/components/FileEditor.tsx` | Diff 操作按钮在模型尚未绑定时可点击，导致操作静默无效；测试稳定复现 3 项失败 | 增加 `diffModelReady` 门控，绑定完成前禁用 Diff 操作；FileEditor 13/13 通过 |
| P1 UI 竞态 | `client/src/components/FileTree.tsx` | 旧工作区根目录请求失败会关闭已切换成功的新工作区 | 错误与 loading 收尾均校验当前工作区；相关文件树测试通过 |
| P2 测试稳定性 | `client/src/components/AgentChat.vision.test.tsx` | 并行测试环境下队列面板 1s 默认等待偶发超时 | 队列出现等待放宽至 5s；单文件 16/16、串行全量 179/179 通过 |

## 4. 测试与生产验证证据

| 项目 | 结果 |
|---|---|
| Server TypeScript | `tsc --noEmit` 通过 |
| Client TypeScript | `tsc -b` 通过 |
| Server 全量测试 | 154 文件通过、5 文件按环境跳过；**1464 通过 / 43 跳过 / 0 失败** |
| Client 全量测试 | 31 文件 **179/179 通过**（串行全量）；FileEditor 单文件 13/13、AgentChat.vision 单文件 16/16 |
| 新增/强化用例 | Git discard 中途失败回滚、junction 越界写入、Diff 未绑定模型操作、队列并行超时 |
| Electron 主进程 | esbuild 构建通过 |
| 完整生产打包 | `pnpm electron:pack` 成功 |
| 生产探针 | **23/23 通过**：全部 worker、docling、sharp、DuckDB、node-pty、Office/PG/ESB、TypeScript、浏览器 WebGL、PDF quality 离线等 |
| 生产冒烟 | 独立临时 cwd + 独立 `user-data-dir` 启动 `DeepSeek IDE Agent.exe`；12 秒存活，Production renderer 正常加载，全部 IPC 注册完成，stderr 为空 |
| 密钥检查 | 当前生产包 `resources/.env` **不存在** |
| Git diff 检查 | `git diff --check` 通过；未创建 Git 提交 |

并行 Client 测试曾出现 worker 异常退出/队列超时；同一文件单独执行通过，串行全量 179/179 通过。该现象属于测试运行环境资源竞争，交付脚本如启用并行测试，建议限制 `--maxWorkers=1`。

## 5. 仍需处理的残余风险

这些不是本轮测试失败，但已在静态调用链中定位，建议纳入下一轮专项修复：

1. **P1：Workflow `continueOnError` + 嵌套审批重放可能重复执行副作用步骤。**  
   位置：`server/src/workflow/engineUtils.ts` `buildCheckpoint`、`WorkflowRunner.ts` 重放跳过判断。当前 checkpoint 只把 `succeeded` 放入 `completedPaths`，被容忍的 failed 步骤在审批恢复后可能再次执行。若生产工作流大量使用“容错步骤 + 审批 + 重放”，建议修复后再开启该组合场景。

2. **P2：会话事件批写失败可能产生持久化 seq 空洞。**  
   位置：`server/src/session/AgentSessionManager.ts` `flushEventBatch`。当前只告警并 resolve，后续回放要求连续 seq，瞬时磁盘失败可能导致历史无法恢复。建议失败重试或 fail-fast。

3. **P2：流重附着可能重复累计 token 用量。**  
   位置：`client/src/hooks/useAgentSSE.ts`、`tokenUsageAccounting.ts`。重放 usage 事件时新 assistant ID 可能再次写入统计。影响指标，不影响正文生成。

4. **P2：命令日志与文件写入仍有并发风险。**  
   `SystemTools` 的 `.command/output.txt` 固定同名可互相覆盖；`FileIO.writeFile` 非原子且读-改-写无按文件串行化。高并发同文件写入时应改为临时文件 + rename，并引入唯一日志名。

5. **P2：辅助持久化故障可能阻断对话。**  
   LLM journal、记忆、历史写入位于关键路径，磁盘/权限故障可能让已生成的回答被错误事件替代。建议降级为 notice，而非终止主任务。

6. **工程债：Client lint 未清零。**  
   当前基线约 490 errors / 22 warnings，主要为 `no-explicit-any`。类型检查、构建与测试均通过，但 lint 尚不能作为质量门禁。

## 6. 性能边界

- 本轮重新执行了现有 Git 大规模流式压测：1000 万合成记录通过真实解析/归并/分页链路，约 **23.9s、heap 增量约 20.3 MiB、最大心跳间隔约 37ms**，测试通过。
- 该结果覆盖合成流算法与内存边界，**不是千万真实磁盘文件 IO 的 SLA**。
- 本轮未重新录制完整 GUI 帧率/长任务轨迹；既有 CSV/Monaco/Git 性能报告仍可作为参考，但不能替代目标机上线前的性能验收。

## 7. 生产部署说明

- 部署目录：`D:\web-ide-agent\electron\release\win-unpacked`。
- 入口：`DeepSeek IDE Agent.exe`。
- 必须整体复制 `win-unpacked` 目录，不能只复制 exe。
- `.env` 不再随包分发；如需模型密钥，在目标用户目录（Electron `app.getPath('userData')`）下的 `.env` 配置。
- OfficeCLI 首次使用、真实 PostgreSQL、目标机浏览器/Playwright、docling quality 模型等外部依赖仍需按目标环境准备。
