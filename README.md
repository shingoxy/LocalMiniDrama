# LocalMiniDrama · Hybrid Local + Cloud

本地短剧制作工具：从 Story、Character、Scene、Storyboard 到逐镜头视频生成与 FFmpeg 合成。项目与素材保存在本机，每个 Shot 可以独立选择 Local MiniMax H3 或已配置的云视频模型，同一 Episode 可以混合使用多个 Provider。

增强版本仓库：[shingoxy/LocalMiniDrama](https://github.com/shingoxy/LocalMiniDrama)。

## Upstream & Credits

本项目基于 [LocalMiniDrama](https://github.com/xuanyustudio/LocalMiniDrama) 进行二次开发。感谢原作者 **xuanyustudio** 及原项目贡献者提供 Short Drama 基础架构、Story / Character / Scene / Storyboard、AI Provider、Video Pipeline、FFmpeg Compose，以及 Web / Desktop 基础。

本 fork 在这些基础上扩展 ComfyUI、MiniMax H3、Hybrid Local + Cloud Video、Per-shot Video Model Selection、Provider-specific Prompt Adapter、DeepSeek H3 Prompt Optimization 和 Cost Engine。以上增强功能属于本 fork 的扩展，不代表上游原版的功能或验证状态。

原项目 MIT License 与版权声明完整保留，见 [LICENSE](LICENSE)。

## 当前功能

| 制作环节 | 功能 |
| --- | --- |
| 剧本与项目 | 项目列表分页、剧集管理，剧本生成与编辑；全剧角色库分片/两阶段提取（默认保留已有手工字段与别名），统一剧集正文入口，场景、道具提取；小说导入支持最多 500 章（磁盘暂存与扩展名过滤）；新项目默认中文分镜，成片语言随提示词 |
| 视觉资产 | 角色图（两阶段 SFW 挑脸 → 锁脸 NSFW、主角默认/按需勾选 5 张多 Seed 备选卡池、NSFW 逐张默认毛玻璃隐藏）、场景图（单图/四宫格提示词透传）、道具图（静物俯拍平铺）、分镜图、参考帧、素材库 |
| Storyboard | 列表与画布，经典分镜与全能分镜，提示词编辑、批量生成 |
| AI Provider | 沿用现有文本、图片、视频接口；支持 DeepSeek、Seedream、Seedance、Kling、Google Gemini（含默认代理约束、在线拉取模型与 Omni Flash 视频）等配置与协议 |
| 混合视频 | 每个 Shot 单独选模型，项目默认、整集与多选批量设置，按 Shot 路由生成 |
| 本地 H3 | 默认通过本机 **Tela MiniMax H3**（`local:tela-minimax-h3`，独立 `tela.exe` 子进程，4 步 LightX2V + 可配置 LoRA）快速出片；保留本机 **ComfyUI MiniMax H3**（`local:minimax-h3`）可选 |
| 本地图片 | 默认使用本机 **Krea 2**（`local:krea2`，`moodyKrea2Mix_v3-Global-FP8.safetensors`，经 ComfyUI 执行）；保留 **Qwen-Image 2.1**（`local:qwen-image-2.1`）可选，内置模型感知提示词与负向词兼容；[使用说明](docs/local-images.md) |
| Prompt Adapter | Universal Shot Intent，DeepSeek 转换 H3 Prompt，缓存与手工编辑保护 |
| 成本管理 | 模型价格、月费分摊、重试预算、本机耗时、电费、单集与整季预测 |
| 日志与安全 | 右下角实时后台日志与活跃任务抽屉（接口限本机前端访问）；素材目录边界校验、远程下载逐跳重定向与 DNS SSRF 防护、AI 配置响应密钥全量脱敏与留空保留 |
| 最终合成 | 复用已有 FFmpeg Pipeline、字幕、音频、水印与视频合成 |

云模型列表来自当前启用的 AI 配置，实际可用模型及权限以账户和 Provider 为准。关闭或删除某个配置会使引用它的 Shot 报错，需要手动重新选择。

## 核心增强与 Architecture

```mermaid
flowchart TD
    A[Storyboard / 原始导演意图] --> B[Universal Shot Intent]
    B --> C{Shot > Episode > Project}
    C --> D[MiniMax H3 Adapter / DeepSeek]
    C --> E[Seedance / Kling Adapter]
    D --> F[缓存或手工 H3 Prompt]
    F --> G[Node Backend → ComfyUI → H3]
    E --> H[成本预测与明确确认]
    H --> I[现有 Cloud Provider]
    G --> J[本机 MP4 / Generation History]
    I --> J
    J --> K[Cost Engine / 耗时与费用记录]
    J --> L[FFmpeg Compose]
    G --> M[失败提示 / Retry Local / 手动切换模型]
```

Node Backend 直接使用 ComfyUI API，无额外 Worker。模型选择、Prompt Adapter、Local Provider 与 Cost Engine 各自集中在服务模块中。历史项目继续使用现有 SQLite 数据，通过增量 migration 增加字段。

## Technology Stack

| 层 | 技术 |
| --- | --- |
| Web | Vue 3、Vite、Element Plus、Pinia、Vue Flow |
| Backend | Node.js、Express、better-sqlite3、SQLite |
| Local Image | 现有 ComfyUI API、Krea 2（默认）/ Qwen-Image 2.1 文生图与参考图编辑 Workflow |
| Local Video | 独立 Tela CLI（默认 `local:tela-minimax-h3`）与现有 ComfyUI MiniMax H3 Workflow（可选 `local:minimax-h3`） |
| Media | FFmpeg / ffprobe、现有本地存储与 `/static` |
| Desktop | 原有 Electron 项目；桌面安装包仍需单独构建与验证 |
| Tests | Node.js 内置 Test Runner，云视频 Provider 使用 Mock |

## Quick Start

### 已部署的 Windows 环境

继续使用现有启动方式。仓库提供的本地启动脚本要求 Node.js **24.5 或以上**；无需为 H3 集成重装 LocalMiniDrama、ComfyUI、CUDA、PyTorch 或模型。

```powershell
# 在 LocalMiniDrama 仓库根目录执行
.\local_dev.ps1 -NoBrowser
```

默认前端地址 `http://127.0.0.1:3013`，Backend `http://127.0.0.1:5679`。前端开发服务器代理 `/api` 与 `/static`。已有进程正常运行时可直接刷新网页。

### 从源码启动

已有依赖与配置时，分别在两个终端运行：

```powershell
cd backend-node
npm run dev
```

```powershell
cd frontweb
npm run dev
```

全新源码环境才需要在这两个目录各执行 `npm install`，从 `backend-node/configs/config.example.yaml` 建立私有 `config.yaml`，并准备现有 FFmpeg。Backend 包声明 Node >=18；上述 Windows 启动脚本使用更新的 Node 代理能力，因此要求更高。

Backend 启动时自动应用 migration。更新前备份 SQLite、素材与私有配置；不要用空数据库替换已有数据。备份与启动说明见 [LOCAL_DEPLOYMENT.md](LOCAL_DEPLOYMENT.md)。

## AI Provider Setup

在 **AI 配置** 中设置文本、图片、视频模型的 Provider、API 协议、Base URL、模型名和 API Key，并启用所需配置。已有 DeepSeek / Seedream / Seedance / Kling 接入继续保留。

- H3 自动优化需要一个启用的 DeepSeek 文本配置。优先使用默认 DeepSeek，否则使用启用的 DeepSeek 配置。
- 视频下拉框自动列出启用的视频配置中的模型，例如 Seedance 2.0 Fast、Seedance 2.5、Kling 与其他现有模型。
- Local MiniMax H3（默认 **Tela MiniMax H3** `local:tela-minimax-h3`，可选 **ComfyUI MiniMax H3** `local:minimax-h3`）固定作为本地选项，不要求创建云视频 API Key。未保存过视频模型选择的旧项目会自动走 `local:tela-minimax-h3`。
- 具体云协议仍由现有 Provider 实现处理，配置说明见 [AI 配置指南](docs/configuration.md)。该指南中的账户信息以 Provider 当前说明为准。

### Google AI Studio / Gemini 配置与代理约束

- **默认代理约束**：在 **AI 配置 → Google 代理设置** 中配置，默认开启且默认协议为 `https`（支持 `https` / `http` CONNECT 隧道与可选用户名/密码 Basic 认证，支持「测试代理连通性」）；未填专用代理时回退环境变量代理，两者均为空时阻止直连 Google。仅作用于 `generativelanguage.googleapis.com`、`*.googleapis.com`、`*.googleusercontent.com`、`ai.google.dev`，不影响 DeepSeek、火山引擎、通义或本地 ComfyUI。
- **在线拉取可用模型**：在配置编辑弹窗点击「拉取在线模型」（`POST /api/v1/ai-configs/fetch-models`），调用 Google `/v1beta/models`（按文本 / 图片 / 视频推荐筛选）或 OpenAI 兼容 `/models`，支持替换或追加到模型列表。
- **Google 视频生成（Gemini Omni Flash）**：AI Studio 旧版 Veo 预览模型停服后，Google 视频默认模型为 `gemini-omni-1.1-flash`（同时预置 `gemini-omni-1.2-flash`），走 Interactions API（`POST /v1beta/interactions`），支持文生视频、首帧、首尾帧过渡（`3s–10s`）与多参考图（最多 6 张，`3s–15s`），兼容异步轮询与内联 base64 视频自动落盘为本地 MP4；显式指定 `veo-*` 时保留旧 `:predictLongRunning` 通道以兼容中转/旧测试。官方 Omni Flash 仅对 **Paid Tier** 开放。

## 本地生图（默认 Krea 2 / 可选 Qwen-Image 2.1）

人物、场景、道具、首帧、尾帧和通用生图均默认使用本地 **Krea 2**（`local:krea2`，底模 `moodyKrea2Mix_v3-Global-FP8.safetensors`），同时保留 **Qwen-Image 2.1**（`local:qwen-image-2.1`）可在下拉框中按用途切换。选择优先级为 **本次请求 > 项目对应用途默认 > 本地 Krea 2**；云端图片模型需要手动选择，也可保存为项目默认。未保存过图片模型选择的旧项目，下次生成会自动走 `local:krea2`。Flux 选项及模板已移除，原有图片历史保留；旧 Flux 配置会提示重新选择模型。

1. 在页面顶部打开 **图片模型与本地素材**，设置 ComfyUI 地址（Krea 2 与 Qwen 2.1 仍依赖本机 ComfyUI 后台在线），点击 **检查连接与工作流**。
2. 按用途选择模型，可填写本地尺寸、Seed、参考图片；人物 LoRA 默认关闭。点击 **保存项目默认** 后，后续请求使用该用途的设置。
3. 使用原有角色、场景、道具或分镜生图按钮提交；列表、画布和一键流程共用本地任务入口。
4. 完成后查看候选预览，点击 **选用** 才更新主图或首尾帧绑定。已有主图继续保留，候选不会自动成为后续生成的参考素材。

Krea 2（`krea2_t2i` / `krea2_edit`，多参考基于 `FL_KreaReference`）与 Qwen 2.1 自动模式均在有参考图时使用编辑工作流，否则使用文生图。参考图最多六张，默认尺寸为 1024×1024，宽高需为 32 的倍数；尾帧编辑继承首帧实际尺寸。一键连续生成首尾帧时，可以使用刚完成的首帧候选生成尾帧，无须先覆盖已选主图。模板与完整操作说明见 [本地图片说明](docs/local-images.md)。

新项目的一键全流程默认分镜语言为 **中文**，成片语言为 **随提示词**；已有项目的显式语言设置继续生效。本地生图不要求云端图片 Key，提示词优化仍可能使用已配置的云端文本服务。

### 角色两阶段抽卡与模型感知提示词兼容

- **两阶段 SFW → 挑脸 → NSFW 流程**：角色区拆分为 **`一键生成全部 SFW 角色图`** 与 **`一键生成全部 NSFW 角色图`**。阶段一仅跑 SFW，全部完成后若存在待生成的 NSFW 角色会弹窗列出名单并提示先从备选卡池挑脸点击「选用」；阶段二仅针对已有 SFW 主图的角色严格裁脸锁脸生成 NSFW 图，避免未挑脸前浪费算力。顶栏总控在检测到待补 NSFW 角色时同样优先引导先完成 SFW 挑脸。
- **多 Seed 选角与 5 档差异化人脸词**：`characters.multi_seed` 支持持久化开关（主角 `role = 'main'` 默认开启 5 张，任意角色可自由勾选）；SFW 多张抽卡串行使用 5 个不同 Seed 并注入男女各 5 档差异化选角骨相微调词（瞬时柔化证件照/粗毛孔措辞，不改写库内原提示词），卡池支持放大预览、查看选角标签与 Seed、一键切换主图及删除废卡；NSFW 抽卡永不注入选角换脸词且每张缩略图默认独立毛玻璃隐藏。
- **Krea 2 / Qwen-Image 2.1 提示词兼容**：[localImagePromptCompat.js](backend-node/src/utils/localImagePromptCompat.js) 统一清理 Markdown 噪声；`local:qwen-image-2.1` 会去除多余 `hyperrealism` 堆词、为角色补充自然光学人像锚点并自动去重合并 `prop` / `character` / `scene` 默认 `negative_prompt`；`local:krea2` 尊重 8 步 `cfg=1` / `ConditioningZeroOut` 与 `FL_KreaReferenceGuider` 架构，不强加负向提示词。
- **SFW 与道具静物护栏**：SFW 角色参考表强制全衣基准并自动剥离偶发残留的 `【内容模式：18+】` 系统指令段（不影响 NSFW 分支）；道具生图与润色自动过滤 `real skin texture` / `真实皮肤纹理` / `面部毛孔` 等人像词，纯文生道具走俯拍平铺空衣物孤立静物指令，并修复了场景单图提示词 `polished_prompt_single` 在剧集接口中的透传。

## 本地 MiniMax H3 视频（默认 Tela H3 / 可选 ComfyUI H3）

默认本地视频后端为独立 CLI **Tela MiniMax H3**（`local:tela-minimax-h3`，调用本机 `tela.exe`），默认开启 4 步 LightX2V 加速；在 **ComfyUI / Tela / Cost Settings** 中可配置默认底模、采样参数与 LoRA 列表（开关、强度与 `branch / fold / auto / ref` 模式，或一键切到 20 步无蒸馏）。Tela H3 不依赖 ComfyUI 在线；若 ComfyUI 同时运行，启动 Tela 前后端会先等 ComfyUI 队列空闲并请求 `/free` 释放显存。

同时保留原有 **ComfyUI + MiniMax H3**（`local:minimax-h3`）作为可选本地模型。Storyboard 页顶部打开 **ComfyUI / Cost Settings** 设置地址，默认 `http://127.0.0.1:8188`；Desktop 使用其他端口时填写实际地址，例如 `http://127.0.0.1:8000`。**Test Connection** 检查服务与模板所需节点，不生成视频。

只有首帧时使用 **I2VA**；同时提供首尾帧时使用 **FL2VA**，两种模式均由图像与 Prompt 生成带原生音频的 H3 视频。默认 5 秒输入、24 FPS。帧数沿用源 Workflow 的公式，5 秒请求产生 124 帧，实际时长约 5.17 秒，以 ffprobe 结果为准。

模板与映射位于：

- [minimax_h3.json](backend-node/configs/workflows/minimax_h3.json)：基于现有保存图调整的 LightX2V 四步加速模板。
- [minimax_h3.mapping.json](backend-node/configs/workflows/minimax_h3.mapping.json)：Prompt、图像、Duration、Frames、FPS、宽高、Seed、Output 与模型节点统一映射。

默认 H3 使用本地已有的 LightX2V FL2VA Turbo 4-step v0.1 LoRA（Kijai rank-21 BF16 版本），强度 1，Euler / simple 四步采样，视频 / 音频 shift 为 12 / 3。原专用 LoRA 叠加已移除；基础模型、编码器、VAE 与原生音频链保留。首帧沿用源图的 1MP / 32 倍数缩放，H3 宽高跟随缩放后的图像；FL2VA 尾帧缩放到首帧的目标尺寸。该 LoRA 在 544p 训练，本项目不自动降低现有分辨率，高分辨率质量及实际提速仍需实机验证。外部音频未连接，不能直接当作 Ref2VA 模板使用。双帧接线见 [本地图片及首尾帧说明](docs/local-images.md)，权重、参数和验证边界见 [COMFYUI.md](docs/COMFYUI.md)。

## Provider-specific Prompt Adapter

原 Storyboard Prompt 继续保留。Universal Shot Intent 从当前分镜整理时长、角色、外观、动作、表情、对白、场景、光照、景别、角度、镜头运动、动作顺序、声音、音乐和参考帧意图。

`videoPromptAdapters/` 中 H3 Adapter 按实际 Mode 生成系统规则；Seedance 与 Kling 目前保留原有 Prompt 行为，通过独立 Adapter 接口接入。其他云模型继续沿用已有逻辑。

### DeepSeek → H3 Prompt Optimization

每个 Shot 打开 **Original / Shot Intent · H3 Prompt**，可以查看和编辑 Intent JSON、查看 H3 Optimized Prompt，并点击 **Optimize for MiniMax H3 / 重新优化**。

H3 规则来自 [MiniMax H3 官方 Prompt Writing Skill](https://github.com/MiniMax-AI/MiniMax-H3/tree/main/skills/h3-prompt-writing)：英文描述、保留原语言对白、明确图像对齐、视觉与声音分区，短镜头聚焦一个核心动作。按 I2VA / FL2VA 使用对应的首帧 / 双帧声明与三字段结构，模式变化时重新检查缓存。

Storyboard 与 Mode 未改变时复用缓存；手工 Prompt 标记 `user_edited` 后自动生成不会覆盖。明确点击重新优化并确认，才替换手工版本。优化会调用已配置的 DeepSeek 文本 API，费用由该账户承担；H3 的 API ¥0 指本地视频生成，未包含文本优化费用。见 [VIDEO_PROMPT_ADAPTER.md](docs/VIDEO_PROMPT_ADAPTER.md)。

## Hybrid Video Workflow

在现有 Storyboard 列表中操作，无需新建制作页面：

1. **Project Default Video Model** 设置项目默认模型。
2. 每个 Shot 的 **Video Model** 可选择 Auto / Default、Local MiniMax H3 或已启用云模型。优先级为 **Shot > Episode > Project > 原 AI 默认配置**。
3. **全部使用 MiniMax H3** 设置整集本地模型；**全部使用云端模型** 选择指定云模型。这两个操作会清除该集已有 Shot 覆盖，使所有 Shot 使用新选择。
4. 勾选 Shot 后使用 **将选中 Shot 设置为**，只修改所选镜头。
5. **恢复默认** 清除本集与 Shot 覆盖，重新继承项目默认；项目默认为 Auto 时使用原 AI 默认配置。
6. **Generate Selected / Generate All** 根据各 Shot 的有效配置分发。本地与 Seedance、Kling 等可以在同一集混用。

原批量视频按钮继续保留，默认处理尚无完成视频的镜头；新增 Generate All 可重新生成选定范围。画布的生成流程也经过同一 Backend 路由与费用确认，逐 Shot 设置在列表中完成。

### Local Draft 与最终镜头

**Local Draft / 本地预演** 临时使用 H3，不改变已保存的模型选择。生成后可以 Keep Local、Local Regenerate、Upgrade to Cloud Model 或 Keep Static。Upgrade 只修改模型，下一次生成云视频时仍需明确确认费用。Keep Static 使用当前分镜图生成静态 MP4，继续参与 FFmpeg 合成。

H3 视频可以直接作为最终镜头。Local 失败只报错，不会自动转向收费模型，也不会自动增加重试次数。见 [HYBRID_VIDEO.md](docs/HYBRID_VIDEO.md)。

### 本地视频长任务与预览

本地视频生成可能需要数十分钟，排队还会增加等待时间。视频任务以前端收到的后台状态为准，不再因网页等待超过 15 分钟、长时间进度不变或超过 30 分钟而自动判为失败。后台 **Local Timeout (min)** 配置仍然生效。

- 前 1 分钟每 2 秒查询一次，此后每 10 秒查询一次，降低长时间等待时的请求量。
- 列表和画布可接续已有视频任务；同一任务共享查询，完成后自动拉取媒体并更新当前预览。
- 一键流程保留暂停与取消，长视频等待使用相同的查询频率。
- 已完成视频可通过 **尾帧衔接** 提取实际最后一帧，作为下一分镜的首帧。

这些调整改善任务跟踪和预览同步，不改变 ComfyUI 的采样速度。生成期间可以继续处理其他素材；重新生成会创建新任务，应在确认需要新结果后使用。

## Cost Management

**ComfyUI / Cost Settings** 可编辑各模型的 Provider、Model、Billing Type、Price、Currency、Resolution、Effective Date。价格来自用户填写，不预置未经核实的云视频单价；空价格显示未知，CNY / USD 等分别汇总。

支持 `per_second`、`per_request`、`per_image`、`monthly_subscription` 与 `local_compute`。成本展示区分 Variable API Cost、Fixed Subscription Allocation、Overage、Local Compute、Electricity、Base Estimated Cost 和 Risk-adjusted Budget。

混合批量任务生成前显示成本预测，只在用户明确确认后提交云视频。Backend 也校验费用确认凭据，模型、时长或价格变化后需要重新确认。全部 Local H3 无需收费确认。

### Subscription Plan

添加套餐并启用后，可以填写 Name、Monthly Fee、Included Quota、Quota Unit、Overage Price 与 Provider。将月费设为 **¥500**、Expected Episodes Per Month 设为 **20**，每集固定分摊为 **¥25**。

额度不明确时保留空值，系统提示未知，不视为无限。固定分摊与按用量 API 费用分别展示；只有设为 `monthly_subscription` 的模型用于套餐额度计算。

### Local Compute / Electricity

本地视频 API Cost = ¥0。本机时间预测只使用成功历史记录的 `generation_elapsed_seconds / output_duration`，无有效数据时显示待实测。`local_compute` 可选填写每计算小时单价，不改变 API ¥0。

电费默认关闭。启用后填写平均系统功耗 W 与 CNY/kWh：

```text
Electricity = Generation Hours × Power W / 1000 × Electricity Price
```

### 单集与整季

Storyboard 顶部可展开当前 Episode 成本；**单集 / 整季成本** 选择 1 / 10 / 30 / 100 Episodes，按当前镜头分配与时长推算。Retry Budget Multiplier 支持 1.0x / 1.2x / 1.5x / 2.0x，只影响预算，固定月费分摊保持固定。

**Generation History** 显示 Provider、模型、状态、时长、耗时、重试和 Estimated / Calculated / Actual。云 API 未提供账单时 Actual 为未知，不能把估算当作真实账单。计费口径与公式见 [COST_ENGINE.md](docs/COST_ENGINE.md)。

## Data & Privacy

SQLite、图片、视频和项目数据存储在配置指定的本机目录。Local H3 的图像发往设置的 ComfyUI 服务；DeepSeek 优化会向文本 Provider 发送 Shot Intent；使用云模型时 Prompt 与必要参考素材会发送给该 Provider。配置图床或代理时也可能经过相应服务。

私有 API Key、数据库、素材、日志与 `.local` 备份不应提交到 Git。Google 代理的用户名与密码同样仅保存在本机 SQLite（`global_settings`）中、不会提交到 Git，接口不回传明文，后端日志通过 `redactSecrets` 自动脱敏。Workflow 模板不包含原私人 Prompt 或 API Key，但保留源 Workflow 的模型与 LoRA 名称。更新、迁移前请备份数据库、storage 与私有配置。

本地安全边界已统一加固：

- **素材目录边界校验**：本地文件读取与 `local_path` 等路径字段写入均限制在配置的 `storage` 目录内，拒绝绝对路径、`..` 路径穿越、同前缀目录绕过与目录外符号链接。
- **远程下载 SSRF 防护**：远程图片/视频下载、图床探活与参考图拉取统一禁用自动重定向，逐跳重新校验目标主机与 DNS 解析结果并拦截内网、回环及云元数据地址；AI 配置测试、模型拉取与代理转发在复用已保存密钥时校验 `base_url` 同源 `origin`，ComfyUI 地址拒绝路径参数、云元数据与本服务自身端口。
- **密钥脱敏与保留**：AI 配置响应不返回明文 `api_key` 及可灵/火山内嵌密钥字段（改为返回 `has_*` 状态），编辑留空保存（或传 `settings: null` 且未带 `clear_*` 标志）会保留原有密钥；日志脱敏集合启动时自动注册全部已保存密钥。
- **日志接口与输出收敛**：`GET /api/v1/logs` 与 `POST /api/v1/logs/clear` 仅限本机回环前端页面访问（校验 `X-LocalMiniDrama-UI` 请求头与来源）；四宫格/九宫格日志仅记录长度元信息，不写入完整提示词；角色提取诊断文件落盘前自动经过 `redactSecrets` 脱敏。

## Troubleshooting

| 现象 | 处理方式 |
| --- | --- |
| ComfyUI Offline | 检查 Desktop 是否运行，以及 Settings 的实际端口；已有云模型不受本地离线影响 |
| 模型未配置或已停用 | 在 AI 配置启用原模型，或手动重新选择，不会自动换成其他模型 |
| H3 缺少首帧 | 先生成或导入本地分镜图；远程图需要先进入 Media Library |
| 尾帧 / 外部音频报错 | 首尾帧输入使用 FL2VA，检查两张图片及目标尺寸；外部音频仍未接线 |
| H3 Prompt 优化失败 | 检查启用的 DeepSeek 配置和官方字段格式；缓存或手工 Prompt 可以继续使用 |
| H3 排队或超时 | History 查看进度；已有任务可继续查询；Retry Local 会创建新任务 |
| 本地图片已生成但主图未切换 | 在候选区预览并点击「选用」，生成候选不会自动覆盖已有主图 |
| 本地视频完成后预览未更新 | 更新并构建前端，刷新一次加载新版；长任务完成后应自动更新，同时检查后台任务状态和 MP4 地址 |
| 费用未知 | 补全实际账户价格、套餐额度或本机成功历史；确认未知费用不会使 API 免费 |
| 合成 / Keep Static 失败 | 检查现有 FFmpeg 与 ffprobe 路径，参考图与 MP4 是否可访问 |
| Google 代理被拦截、407 或 TLS 报错 | 在 AI 配置 → Google 代理设置核对地址、端口与用户名/密码；若本机代理为明文 HTTP CONNECT 端口，将协议由 HTTPS 切换为 HTTP 并测试连通性 |
| Google 预设模型 404 或 Omni Flash 视频无权限 | 在配置编辑弹窗点击「拉取在线模型」更新当前 Key 可用模型；Google 视频默认 `gemini-omni-1.1-flash` 需确认账号已开通 Paid Tier |

## 上游修复同步

2026-12-11 精选同步原始仓库的 14 项稳定性修复：场景单图 / 四宫格开关与旧库字段、视频提示词角色造型、视频完成后的分镜图超分、文本 token 上限重试、本地参考文件异步读取、视频拼接重编码重试，以及火山多图 / 通义首尾帧 / Sora 和 xAI 尺寸兼容。同步来源与适配说明见 [上游修复记录](docs/upstream-fixes-2026-12-11.md)。

Qwen 默认本地生图、H3 四步加速、Google 代理与长任务恢复继续使用本 fork 的实现；助手、自由画布、新服务商预设和运行时依赖升级留待后续适配。

## Current Limitations

- 已有旧版 H3 单首帧 5 秒样例生成、MP4 解码及列表 / 画布播放记录；默认四步加速版的速度、画质、音频及 FL2VA 双帧效果仍待实机验证，旧版结果和接线测试不能替代这些验证。
- 当前 Workflow 支持 I2VA / FL2VA、24 FPS、4–15 秒输入，默认 5 秒；外部音频未连接。输出帧数采用源 Workflow 的网格公式。
- 本地视频长任务修复使用虚拟时间和隔离浏览器验证，复用已有视频素材，未重新执行 GPU 生成；这些检查不代表生成速度或人物一致性已经改善。
- 云视频均使用 Mock 验证，真实 Provider 的账户权限、配额与账单需自行确认。
- H3 语法校验只检查结构与 Mode 对齐，不证明模型执行效果、对白长度或视觉质量。
- 单集 / 整季预算按当前集比例推算，计费没有自动汇率、自动账单同步；文本优化、图片和 TTS 费用不纳入视频报价。`per_image` 当前按每 Shot 一个计费图像单位估算，多图计费需按实际账户调整预算。
- 本机估速依赖成功输出样本；缺少 FFmpeg / ffprobe 时无法完整合成或测量。Web 改动不等于重新发布了 Electron 安装包。
- Google 专用代理（含 HTTP/HTTPS CONNECT 账密认证）、在线拉取模型与 Gemini Omni Flash Interactions API 均基于本地 Mock 验证；真实云端 Paid Tier 视频生成效果、计费与页面端到端流程仍待用户实测。

## Roadmap

后续可在现有接口上补充独立验证过的多 Mode Workflow、Seedance / Kling 专用 Prompt 优化、账户账单导入与多图计费精细统计。每项扩展都需要对应实现与验证后才能视为可用功能。

## 开发验证

```powershell
cd backend-node
node --test test/*.test.js
```

```powershell
cd frontweb
node --test test/*.test.js
npm run build
```

测试覆盖增量迁移、模型选择、混合分发、Mock ComfyUI 协议、云调用确认、Prompt 缓存与成本公式，以及 Qwen 候选选用、项目素材关联、长任务恢复和一键流程暂停 / 取消，不调用真实收费云视频 API。长任务通过虚拟时钟覆盖 22 分钟生成和更长排队；实机 H3 验证独立执行。

2026-10-20：四步 H3 默认模板切换后，后端 151 项测试通过，当前 ComfyUI 节点及权重只读检查通过；本轮没有提交 GPU 或云端生成任务。

2026-11-20：新增 Google 代理约束、在线模型拉取与 Gemini Omni Flash 视频支持后，后端 159 项、前端 31 项测试通过，前端生产构建成功；本轮测试均基于本地 Mock，未调用真实收费云端视频 API。

2026-12-11：精选上游修复后，后端 233 项测试中 231 项通过、2 项 POSIX FIFO 测试在 Windows 跳过，另有跨平台异步读取测试通过；前端 39 项通过，生产构建成功。本轮使用离线测试与本地假服务，未启动真实 GPU 或云端生成，未对生产数据库执行迁移。

2026-12-31：完成本地安全加固（素材目录边界、逐跳 SSRF/DNS 防护、AI 配置密钥全量脱敏与留空保留、日志接口限本机访问与提示词/诊断收敛）、Tela H3 / Krea 2 本地默认架构、全剧角色提取默认保留已有字段、大文件磁盘导入过滤与项目列表分页后，后端 306 项测试中 304 项通过、0 项失败、2 项在 Windows 跳过，前端 46 项测试全部通过，`frontweb` 生产构建成功（`vite build`）。本轮均基于本地离线单测与 Mock，未执行实机 GPU 生成、真实云端计费调用或浏览器端到端手工联调。

2026-12-31（续）：完成 OpenAI 兼容/SSRF 与导入导出边缘加固，以及角色两阶段 SFW 挑脸 → 锁脸 NSFW 流程、主角默认/按需 5 张多 Seed 选角卡池、SFW 5 档差异化选角词、Krea 2 / Qwen-Image 2.1 模型感知提示词兼容、SFW 角色全衣护栏、道具静物俯拍平铺与人像词过滤、`scenes.polished_prompt_single` 透传后，后端 330 项测试中 328 项通过、0 项失败、2 项在 Windows 跳过，前端 55 项测试全部通过，`frontweb` 生产构建成功（`vite build`，7.77s）。本轮均基于本地离线单测与 Mock 验证，未重新拉起前后端服务，也未执行实机 GPU 抽卡对比、真实云端计费调用或浏览器端到端联调。

## Acknowledgements & License

感谢 [xuanyustudio 与 LocalMiniDrama 贡献者](https://github.com/xuanyustudio/LocalMiniDrama)、[ComfyUI](https://github.com/Comfy-Org/ComfyUI)、[MiniMax H3](https://github.com/MiniMax-AI/MiniMax-H3)、Vue、Node.js、SQLite 与 FFmpeg 社区。

代码沿用 [MIT License](LICENSE)，保留 `Copyright (c) 2026 xuanyustudio`。模型、LoRA、媒体和第三方服务各自的授权条款需分别遵守。
