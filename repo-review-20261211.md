# 再次全仓代码检视（2026-12-11）

## 任务要求

### 用户原始 QUERY

> 再次对代码仓库进行全面检视，确保没有隐藏bug，修复功能性能问题

### 明确调整

无。

### 需求清单

- r1（must）：对 `D:\web-ide-agent` 全仓库做一次全面代码检视，覆盖 server / electron / client 三端与打包脚本。
- r2（must）：发现并修复确认的隐藏 bug（功能正确性）与性能问题。
- r3（must）：每条修复必须有代码依据，修复后执行受影响范围测试；不得为掩盖问题而改测试或放宽断言。
- r4（must）：不创建 Git 提交，保留用户既有未提交改动。
- r5（must）：如实记录未修复项与残余风险，不宣称零缺陷。

## 环境理解

- 工程根 `D:\web-ide-agent`，pnpm workspace（client / server / electron），Windows + git-bash。
- 上一任务（ripgrep 底层检索）刚交付，未提交改动集中在：`server/src/utils/RipgrepSearch.ts`、`server/src/tools/FileTools.ts`、`electron/src/main/ipc/file-handlers.ts`、`electron/scripts/copy-ripgrep.mjs`、`electron/scripts/package-probe.cjs`、`electron/electron-builder.yml`、`electron/package.json`、`.gitignore`，以及 `electron/resources/ripgrep/`（gitignore）。
- 既有验证基线：server 全量 163 文件 / 1554 通过 / 43 跳过；类型检查通过；生产打包自检 33/33；client 既有 1 项 FileEditor diff 用例为历史已知非绿项。
- 本轮检视策略：并行只读子代理分域审查 → 主任务逐条复核代码 → 仅修复有依据的确认缺陷 → 受影响范围测试 + 全量回归 + 打包复验。

## 规划及进度

### 当前计划

- [ ] T1 分域并行只读审查（ripgrep 新改动 / server / electron / client）。
- [ ] T2 逐条复核子代理结论，判定真缺陷 / 误报 / 已知项。
- [ ] T3 修复确认的功能与性能缺陷。
- [ ] T4 执行受影响测试、类型检查、全量回归；必要时重新打包复验。
- [ ] T5 整理并导出检视报告。

### 未解决项与下一步

- 等待 T1 子代理返回。

## 关键证据及证据分析

（待 T1/T2 补充。）

## 工具使用与问题反馈

- 上一任务遗留：`rm` 与其他命令混在同一次调用会被删除范围校验拒绝，须单独执行删除命令。

## 中间产物及文档

- 上一任务交付：`search-ripgrep-engine-20261211.md`、`search-ripgrep-engine-report-20261211.md`。
- 更早任务交付：`workflow-asset-hierarchy-report-20261210.md` 等（见仓库根目录）。
