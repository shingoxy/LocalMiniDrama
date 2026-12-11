# 上游稳定性修复同步（2026-12-11）

本轮从 [xuanyustudio/LocalMiniDrama](https://github.com/xuanyustudio/LocalMiniDrama) 精选 14 项修复，实施基线为本 fork 的 `1aad2c3`，上游检查基线为 `bd826f8`。这是在现有本地 Qwen / H3 架构上移植修复，不是整仓合并，也不将包版本声明升级为完整上游 v1.2.10。

## 同步内容

| 上游提交 | 修复 |
| --- | --- |
| [f13ea91](https://github.com/xuanyustudio/LocalMiniDrama/commit/f13ea91) | 自定义服务商按配置的火山全能创建 / 查询端点调用 |
| [be77b18](https://github.com/xuanyustudio/LocalMiniDrama/commit/be77b18) | 标准火山协议下保留 Seedance 2.x 多图参考，前后端能力判断对齐 |
| [64e55ca](https://github.com/xuanyustudio/LocalMiniDrama/commit/64e55ca) | 文本 token 上限被拒时按厂商上限重试，避免分镜层重复重试 |
| [3519ecf](https://github.com/xuanyustudio/LocalMiniDrama/commit/3519ecf) | 场景单图 / 四宫格开关与单图提示词入口接线 |
| [f05d3de](https://github.com/xuanyustudio/LocalMiniDrama/commit/f05d3de) | 视频拼接流拷贝失败时增加 H.264 / AAC 重编码重试 |
| [5a11852](https://github.com/xuanyustudio/LocalMiniDrama/commit/5a11852) | 生成视频提示词时注入关联角色造型 |
| [f9813e5](https://github.com/xuanyustudio/LocalMiniDrama/commit/f9813e5) | 统一两处默认分镜提示词字面内容 |
| [caea265](https://github.com/xuanyustudio/LocalMiniDrama/commit/caea265) | 通义万象非 wan2.6 型号使用非流式生图，避免 SSE 参数不匹配 |
| [b842668](https://github.com/xuanyustudio/LocalMiniDrama/commit/b842668) | 补齐旧数据库的场景单图提示词字段 |
| [3fbcda9](https://github.com/xuanyustudio/LocalMiniDrama/commit/3fbcda9) | 视频参考图 / 音频文件改为异步读取 |
| [0bb7ec2](https://github.com/xuanyustudio/LocalMiniDrama/commit/0bb7ec2) | 通义传统视频模式存在参考图列表时仍保留首帧 / 尾帧 |
| [2335879](https://github.com/xuanyustudio/LocalMiniDrama/commit/2335879) | 仅移植 xAI 官方 WxH 尺寸修复及测试，保留中转协议的尺寸格式 |
| [c0d03b3](https://github.com/xuanyustudio/LocalMiniDrama/commit/c0d03b3) | Sora 兼容协议按请求画幅选择正确尺寸 |
| [4dbe3cf](https://github.com/xuanyustudio/LocalMiniDrama/commit/4dbe3cf) | 分镜主图路径被视频占用时，从图片历史解析超分输入 |

## 与本 fork 的适配

- 场景两种生成入口均透传完整本地生图请求参数，保留 Qwen 选择、参考图、尺寸、种子与素材归属检查。
- 流式文本请求及 token 重试继续传入数据库上下文，保持既有 Google 代理约束；已有图片尺寸工具和 Seedance 2.5 工具导出保留。
- 火山多图分支透传音频开关、首尾帧和来源信息；测试分别覆盖 Seedance 2.0 / 2.5 的多参考图和首尾帧。2.5 继续省略 `task_type`，保留现有请求规范。
- 保留视频合成重启恢复和后处理链，只在原流拷贝失败时增加重编码重试。重编码也失败时仍沿用既有错误 / 回退路径，未声称可以处理所有不一致的片段。
- Qwen 图片默认选择、H3 四步 Workflow、长任务轮询与预览恢复、Google 代理服务、在线模型拉取和 Gemini Omni Flash 既有逻辑保留。
- 未移植助手、自由画布、第三方服务商预设及其依赖；`package.json`、锁文件和桌面运行时均未改动。

## 验证

- 后端：233 项测试，231 项通过、0 项失败，2 项 POSIX FIFO 测试在 Windows 跳过；新增两项跨平台测试验证异步读取期间事件循环可继续执行。
- 前端：39 项测试通过；Vite 生产构建成功，仍有既有的大 chunk 提示。
- 新增旧数据库字段修复与重复迁移测试，确认原场景提示词保留。迁移仅在内存测试数据库执行；生产库在下次后端启动时按既有机制自动迁移。
- 新增场景两种模式的本地参数透传测试、视频拼接失败后重试及临时清单清理测试；现有 Qwen 候选、H3 首尾帧 / 四步模板、Google 代理和长任务相关测试通过。
- 所有生成接口使用 Mock、进程内替身或本地假服务，未启动真实 GPU / 云端生成。代码和离线测试不代表真实模型速度、画质、云端接口权限或计费已验证。
