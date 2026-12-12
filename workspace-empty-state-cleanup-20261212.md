# 移除「创建新工作区」入口（2026-12-12 09:29）

## 任务要求

### 用户原始 QUERY

> 把 创建新工作区 去掉，实际上没什么用

（附截图：工作区未激活空态，竖排两个按钮「初始化工作区」与「创建新工作区」，后者被红框标出。）

### 明确调整

无。

### 需求清单

- r1（must）：从「工作区未激活（LOCKED）」空态中移除「创建新工作区」按钮。
- r2（must）：移除后不破坏该空态布局与「初始化工作区」主流程。
- r3（must）：相关代码/测试同步清理，不留悬空 handler、无引用状态或失效断言。
- r4（must）：client `tsc -b` 0 错、client 测试不回归；必要时重建 `client/dist` 让 agent:live 实例生效。

## 环境理解

- 截图路径：`D:\web-ide-agent\.dumate\inbox\image(20).png`（已读，空态面板左侧含两个按钮）。
- 待确认：「创建新工作区」文案所在组件、其 handler 是否被其它入口（命令面板/菜单/欢迎页）复用、是否有测试断言该按钮。

## 规划及进度

### 当前计划

- [x] T1 定位：`client/src/components/FileTree.tsx:1301-1312`，`data-testid="create-workspace-btn"`，handler 为内联 `prompt` + `initWorkspace(name)`。
- [x] T2 移除按钮块；外层容器与「初始化工作区」、初始化 Modal 均未动。
- [x] T3 验证：client `tsc -b` 0 错；`FileTree.worker.test.tsx` 1/1；`pnpm --filter client run build` 成功（1m20s）。

### 未解决项与下一步

- 已确认可安全删除：`initWorkspace` 另有两处调用（`FileTree.tsx:1197` Modal 提交、`:1267` Modal 确认）→ 函数保留；`FolderPlus` 图标在 `:945`、`:1020`、`:1333` 仍使用 → import 保留；无测试断言 `create-workspace-btn`，全仓无其它「创建新工作区」入口。
- 空态提示文案仍为「请选择或创建一个本地目录…」：初始化 Modal 本身支持新建路径，故未改动（避免越权改文案；如需改可再提）。
- 已运行的 `agent:live` 实例需重启才能看到新 UI（加载的是启动时的 `client/dist`）；`electron:dev` 靠 Vite HMR 自动生效。

## 关键证据及证据分析

| 项 | 证据 |
|---|---|
| 删除位置 | `FileTree.tsx` 空态第二按钮（原 1301-1312 行） |
| 残留检查 | `grep -rn "create-workspace-btn\|创建新工作区" client/src` 无输出 |
| 类型 | client `tsc -b` 0 错 |
| 测试 | `src/components/FileTree.worker.test.tsx` 1/1 通过 |
| 产物 | `pnpm --filter client run build` 成功（built in 1m 20s） |

## 中间产物与文档

- 修改：`client/src/components/FileTree.tsx`（删除「创建新工作区」按钮，约 12 行）。
- 重建：`client/dist`（供 `agent:live` 加载）。