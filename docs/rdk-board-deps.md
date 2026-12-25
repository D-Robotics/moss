# RDK 板端推理依赖

Moss 的 CLI/SDK 安装与 RDK 板端模型运行时是两套依赖：

- **Moss** 运行在开发机或板卡上，负责 agent、工具、SSH、任务和验收。
- **Model Zoo / TROS / 推理运行时** 属于板端任务环境。Moss 不会因为你安装 `@rdk-moss/agent` 就自动安装或升级它们。

最稳妥的路径是：先确认板型与 RDK OS，再使用对应 Model Zoo 分支中目标 sample/demo 的 README。不要拿另一板型或历史 demo 的包覆盖当前系统运行时。

## 选择平台分支与推理接口

根据官方 [Model Zoo 概述](https://developer.d-robotics.cc/model_zoo_doc/model_zoo_intro#分支与硬件平台对应关系)：

| 目标硬件 / 场景  | Model Zoo 分支                                                                    | Python 推理接口                             | 使用入口                              |
| ---------------- | --------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------- |
| RDK X5           | [`rdk_x5`](https://github.com/D-Robotics/rdk_model_zoo/tree/rdk_x5)               | `hbm_runtime`                               | `samples/vision/<sample>/README.md`   |
| RDK X5 历史 demo | [`rdk_x5_legacy`](https://github.com/D-Robotics/rdk_model_zoo/tree/rdk_x5_legacy) | `bpu_infer_lib_x5` / `hobot_dnn.pyeasy_dnn` | 目标 demo 的 README                   |
| RDK X3           | [`rdk_x3`](https://github.com/D-Robotics/rdk_model_zoo/tree/rdk_x3)               | `bpu_infer_lib_x3` / `hobot_dnn.pyeasy_dnn` | `demos/<task>/<demo>/README.md`       |
| RDK S 系列       | [`rdk_s`](https://github.com/D-Robotics/rdk_model_zoo/tree/rdk_s)                 | `hbm_runtime`                               | `samples/<domain>/<sample>/README.md` |

X5 的 `rdk_x5` 主交付分支推荐 RDK OS ≥ 3.5.0。历史 demo 的包和调用方式只用于对应历史分支，不是新 X5 项目的默认安装建议。

## `hbm_runtime` 的平台差异

官方 [Model Zoo 推理接口参考](https://developer.d-robotics.cc/model_zoo_doc/infer_api_ref#hbm_runtime-接口) 给出的当前对应关系：

| 项目         | RDK X5                        | RDK S 系列              |
| ------------ | ----------------------------- | ----------------------- |
| Python 接口  | `hbm_runtime`                 | `hbm_runtime`           |
| 板端安装包   | `hobot-spdev`（板端自带）     | `hobot-dnn`（板端自带） |
| 底层依赖     | `libdnn`                      | `libhbucp`              |
| 常见模型格式 | `.bin`                        | `.hbm`                  |
| NV12 输入    | 单个 packed 输入，Y + UV 拼接 | Y 与 UV 两个分离输入    |

接口名称相同不代表模型、输入 tensor 或底层包可以跨平台直接复用。加载和运行示例应来自对应分支与板型文档：

- [RDK X5 使用说明](https://developer.d-robotics.cc/model_zoo_doc/rdk_x5_guide)
- [RDK S 使用说明](https://developer.d-robotics.cc/model_zoo_doc/rdk_s_guide)
- [RDK X5 `hbm_runtime` Python API](https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X5/pydev_multimedia_api_x5/ai-python-api)

**不要执行 `pip install hbm_runtime` 来替代板端系统包。** 对当前 X5/S 主线，优先使用镜像自带的匹配运行时；缺少库或版本冲突时先确认镜像、系统包和 Model Zoo 分支，而不是从通用 pip 源安装同名包。

## 在 Moss 任务中如何使用

可以让 Moss 先观测再决定后续步骤，例如：

```text
先只读确认这块板的型号、RDK OS、Python 环境和已有推理包；
不要安装或覆盖任何运行时。根据板型找到对应 Model Zoo 分支的 sample README，
给出需要我确认的依赖差异。
```

真正部署/推理时，再把验收写成可机检条件，例如：

- 模型文件存在且属于目标板型；
- 板端进程退出码符合预期；
- 输出包含目标结果或性能指标；
- 相机/ROS 等可选硬件在实际存在时才纳入验收；
- 证据记录包含 Expected、Observed 和 Result，而不是只有模型总结。

选择 RDK 目标后，Moss 通过 `rdk-docs` MCP 按需查询官方手册。没有设备时，可用 `moss config set rdkDocs true` 启用。可用以下命令核对当前 MCP 状态：

```bash
moss mcp list
moss mcp test rdk-docs
```

如果环境不需要该服务，可用 `MOSS_NO_RDK_DOCS=1` 或配置 `rdkDocs: false` 关闭。文档服务不可用时不要让模型编造包名、模型格式、安装链接或板型兼容性。

## 常见排错原则

### `libhbucp.so` 或底层库缺失

先核对：板型、RDK OS、Model Zoo 分支、系统包和模型格式。X5 与 S 系列底层依赖不同；不要用另一平台的 wheel 或 pip 包覆盖系统运行时。需要重装/烧录时按对应官方系统与 Model Zoo 文档执行，并先备份板端工作。

### 历史教程中的 pip 索引或 wheel 直链失效

旧教程可能包含已经下线的 simple index 或历史二进制直链。不要把链接还能下载等同于它适合当前板型；以当前 Model Zoo 分支的目标 sample/demo README 为准。

### Conda / venv 中找不到板端包

RDK 特定 Python 包可能依赖系统 Python、驱动和底层动态库，普通虚拟环境不会自动获得这些依赖。参考官方 FAQ 中关于 RDK 特定 Python 包的说明，不要把“纯 Python 导入失败”直接判断成需要 pip 安装最新版。

## 证据边界

本页只整理官方平台/接口对应关系和 Moss 的使用边界，不声称：

- 所有 RDK OS 镜像都包含相同版本运行时；
- 某个历史 wheel 是当前推荐安装方式；
- 离线 `npm run verify` 能验证板端推理；
- 文档检索成功就代表模型已在真实板卡运行成功。

真机能力必须由真实设备上的命令、观测和验收证据单独证明。
