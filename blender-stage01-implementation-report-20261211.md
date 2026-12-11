# 阶段 0 + 阶段 1 实施报告（2026-12-11）

## 结论

阶段 0 与阶段 1 已落地并通过验证：**生产默认路径不再需要 Python**，`run_blender_python` 按要求完整保留。生产包重建后探针 34/34、真实启动冒烟通过、服务端全量 1659 项测试通过。

一句话说清现在的分工：**看效果、导模型、查信息走纯 JS；要成品级 PBR 或写 bpy 脚本才启动 Python。**

## 一、改了什么

### 新增模块（3 个）

| 模块 | 作用 | 关键实现 |
| --- | --- | --- |
| `server/src/blender/blenderEnvironment.ts` | 不启动 Python 判断“装没装、什么版本” | 读 venv 里 `bpy-*.dist-info/METADATA` 的 `Version`，不 `import bpy`；返回 `available/pythonPath/venvRoot/bpyVersion/source(env\|project\|packaged\|none)/hint` |
| `server/src/blender/glbBuilder.ts` | 纯 JS 生成 glb | 手写 GLB 容器（header + JSON chunk + BIN chunk，4 字节对齐），**零新依赖**；图元参数与 `bpy_worker.py` 对齐，保证两条通路三角形数/包围盒一致 |
| `server/src/blender/sceneToScene3d.ts` | Blender 场景 → scene3d 规格 | Z-up→Y-up（`(x,y,z)→(x,z,-y)`）+ 旋转基变换 `R'=C·R·Cᵀ` 后再转 three 欧拉（Blender `Rz·Ry·Rx` → three `Rx·Ry·Rz`）；lens→fov（36mm）；world→ambient；area→point（带 warning） |

### 工具层变更（`server/src/tools/BlenderTools.ts`）

| 工具 | 变更 | 默认行为 |
| --- | --- | --- |
| `get_blender_info` | 新增 `runtime?: boolean` | 默认只读元数据，**不启动 Python**；`runtime=true`/`probeGpu=true` 才启动 |
| `render_blender_scene` | 新增 `engine?: 'cycles'\|'raster'` + `rasterAa` | 默认 `cycles`，**向后兼容**；raster 全程不启动 Python |
| `export_blender_glb` | 新增 `scene?` 参数 | 传 scene 走纯 JS（`source='js'`）；不传仍走 bpy |
| `run_blender_python` | **未改动** | 行为、参数、错误码全部保持原样 |

`.electron/scripts/package-probe.cjs` 新增 `resources:blender-venv` 断言：不存在 = 通过（可选安装）；存在但缺 python 可执行文件 = 半打包，必须失败。

## 二、现在怎么用（给 Agent/使用者）

- **查能力**：`get_blender_info` 直接调，毫秒级返回，不再有 0.9–1.1s 冷启动。
- **快速预览**：`render_blender_scene` 传 `engine: 'raster'` + `scene`。实测 720p 软件光栅约 94ms/帧（比 Cycles 的 3.1s 快约 33 倍），但没有全局光照。
- **成品出图**：`engine` 留空或 `'cycles'`，走 Cycles CPU 路径追踪。
- **导模型**：`export_blender_glb` 传 `scene` 时纯 JS 生成，不依赖 venv；含脚本建的自定义网格/修改器时省略 `scene`，走 bpy。
- **写脚本建模**：`run_blender_python` 照旧，需要 venv。

## 三、venv 变成“可选安装”后的表现

- 未安装时：四个工具统一返回结构化 `BLENDER_UNAVAILABLE`，`hint` 直接给安装命令（`tools/setup-blender-venv.ps1` 或设 `BLENDER_PYTHON`），**不抛异常、不阻断 Agent**；`raster` 渲染与纯 JS glb 导出完全不受影响。
- 安装方式不变：仓库根 `tools/setup-blender-venv.ps1`（幂等）；或目标机预置 venv 并设 `BLENDER_PYTHON`。
- 生产包**不含** venv（省约 734MiB / 6837 文件），探针已断言“absent 或完整”二者之一。

## 四、验证证据

| 项目 | 结果 |
| --- | --- |
| 类型检查 | `npx tsc --noEmit` 退出码 0 |
| 新增单测 | 31 项通过（glbBuilder 8 / blenderEnvironment 4 / sceneToScene3d 10 / 工具层 9） |
| blender 目录全量（含真实 bpy e2e） | 10 文件 **87 项通过 / 1 跳过** |
| 服务端全量 | 174 文件 **1659 项通过** / 47 跳过，退出码 0 |
| 性能（真实 bpy） | `coldInfo=1919ms warmInfo=2ms render256x16=1056ms exportGlb=125ms` |
| 生产打包 | `pnpm run build` + `electron-builder --dir` 退出码 0 |
| 打包探针 | **34/34 通过**，含 `resources:blender-venv — absent (optional)`、`.env-absent`、离线 PDF→MD、WebGL |
| 真实启动冒烟 | CDP 打开 `app.asar/dist/renderer/index.html`，`#root` 已渲染、工作区锁定态正常、无页面异常 |

## 五、改了一条既有用例的触发方式（断言未放宽）

`blenderWorker.e2e.test.ts` 的“bpy 缺失返回结构化错误”用例，原来依赖 `get_blender_info` 默认走运行态。阶段 0 后默认静态探测只能看到“venv 目录与 METADATA 存在”，**看不见 `PYTHONPATH` 造成的 import 失败**，所以该用例改为显式传 `runtime: true` 触发运行态查询——断言仍是 `ok:false / BLENDER_UNAVAILABLE`，没有放宽。

这是静态探测的已知边界：它验证的是“安装完整性”，不是“能否成功 import”。后者仍需 `runtime: true`。

## 六、残余风险与未做项

1. **光栅预览没有全局光照**：只有直接光 + 环境项，金属反射、焦散、间接光缺失。需要 PBR 成图必须用 `cycles`。
2. **面积光退化**：scene3d 无面积光，`area` 映射为点光（已给 warning），柔光效果会不同。
3. **monkey 与自定义网格不支持光栅**：`engine=raster` 遇 monkey 直接报 `RASTER_UNSUPPORTED_OBJECT` 并提示改用 cycles，不静默跳过。
4. **能量截断**：Blender 瓦特制的 `energy` 在光栅通路被截断到 scene3d 的 0–100 上限（已给 warning），不是物理换算。
5. **纯 JS glb 不含 UV/贴图/修改器**：只有 position/normal/indices + PBR 因子。需要完整材质或修改器时走 bpy。
6. **静态探测看不到 import 级破坏**（如 `PYTHONPATH` 污染、DLL 缺失）：这类问题只有 `runtime: true` 才能发现。
7. 未创建 Git 提交；未修改 client 代码，client 测试未重跑（沿用上一轮 36 文件 / 215 通过的证据）。

## 七、产物

- 生产目录：`electron/release/win-unpacked`（本轮重建，入口 `DeepSeek IDE Agent.exe`，整目录复制部署）
- 新增源码：`server/src/blender/{blenderEnvironment,glbBuilder,sceneToScene3d}.ts`
- 新增测试：`server/src/blender/{blenderEnvironment,glbBuilder,sceneToScene3d,BlenderTools.stage01}.test.ts`
- 探针：`electron/scripts/package-probe.cjs`（34 项）