# Claude Code 中英透明双语中间层（纯 CPU 离线版 / 0 API Key / 0 显存）

> **对 Claude 100% 透明的中英双语层**：你全程用中文思考与阅读，Claude 从头到尾只看到 100% 纯英文输入与英文历史上下文。**免 API Key、免注册、零限流（告别 429/502）、零 GPU 显存占用、Prompt Caching 与 Thinking 签名 100% 原生无损。**

## 实测效果演示

![Claude Code 中英透明双语层演示](assets/demo.gif)

> 演示中直接用中文向 Claude 提问“我现在输入的是什么国家的语言？”，Claude 明确回复收到的是纯英文（100% 英文隔离），且底栏 Prompt Caching 命中率保持 **100%**。

## 核心特性

- **100% 纯英文隔离（零中文泄露）**：
  - 基于 Claude Code `v2.1.287+` 原生进程内 **Mods**（加固衍生自 MIT 协议的 [`xiaobaaaa/translate-bridge`](https://github.com/xiaobaaaa/translate-bridge)）。
  - 在 `prompt.submit` 与 `session.append` 进入模型前即完成中译英，**底层会话上下文与落盘 JSONL 永远是纯英文**，不向 Claude 注入任何额外系统提示词（`~0 tok` 上下文开销）。
  - **严格加固**：修复社区原版对“短中英混写”（如 `"帮我看看 why train.py failed"`）容易漏翻的问题；翻译彻底异常时采用官方 `{ drop: string }` 阻断发送，**绝不把未翻译中文泄露给 Claude**。
- **纯 CPU 本地离线翻译引擎（0 API Key / 0 GPU 显存 / 0 限流）**：
  - 通过无 CUDA 编译的纯 CPU `llama-server`（`CUDA_VISIBLE_DEVICES=` + `-ngl 0`）加载腾讯开源专精翻译模型 **[`HY-MT1.5-1.8B-Q4_K_M.gguf`](https://huggingface.co/tencent/HY-MT1.5-1.8B-GGUF)**（约 1.13 GB）。
  - **0 MiB 显存占用**（完全不干扰 GPU 训练/推理任务），仅需约 1.5 GB 内存与少量 CPU 线程，多核现代 CPU 实测单句 **< 1 秒**，12 并发连发 **~7.5 秒 0 报错**。
- **代码、路径与 Markdown 零破坏**：
  - 本地 OpenAI 兼容桥接层（纯 Node.js 22 零第三方依赖）在送入翻译模型前，先对围栏代码块、行内代码、文件路径、URL、`--flag` 参数、环境变量、XML 标签及代码标识符做占位符硬保护，译后再原字节还原。
- **原生体验全保留**：
  - 完整保留 Claude Code 原生全屏 TUI、Diff 视图、权限确认、Plan Mode、Subagent、MCP、Prompt Caching、Thinking 签名与 Pro/Max OAuth 或 API Key 鉴权。
  - 同时兼容随时切换云端 OpenAI 兼容模型（智谱 `glm-4-flash`、DeepSeek、通义千问、OpenAI、Ollama 等）。

## 工作原理

```mermaid
flowchart LR
    U["用户中文输入"] --> M1["Mod: prompt.submit\n(检测任意汉字即触发)"]
    M1 -->|OpenAI API| B["本地零依赖桥接\n127.0.0.1:18787/v1\n(占位符保护 + LRU缓存)"]
    B -->|纯CPU推理 0 VRAM| L["llama-server\n127.0.0.1:18788\nHY-MT1.5-1.8B"]
    L -->|纯英文| B --> M1
    M1 -->|100%纯英文| C["Claude Code 核心会话\n(Prompt Cache & Thinking 100%无损)"]
    C -->|纯英文回复| M2["Mod: ui.render\n(不修改底层英文历史 / 工具调用保持默认折叠)"]
    M2 -->|代码块原样跳过 / 正文英译中| B
    B -->|中文译文| M2 --> UI["终端中英对照 / 纯中文展示"]
```

## 为什么选这条架构？

| 方案 | Claude 100% 纯英文 | 保留原生 TUI | Prompt Caching 无损 | 零 429 限流 | 0 显存占用 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `CLAUDE.md` / JSON Hook | ❌ Claude 会看到中文 | ✅ | ✅ | ✅ | ✅ |
| 透明 API 反向代理 | ⚠️ 需维护双向精确还原 | ✅ | ⚠️ 丢映射库会失效 | 取决于后端 | ✅ |
| 公共免费网页翻译接口 | ✅ | ✅ | ✅ | ❌ 公共端点极易触发 429 频控 | ✅ |
| **本项目：原生 Mods + 纯 CPU 本地 `HY-MT1.5`** | **✅ 含混写检测与 `{ drop }` 熔断** | **✅ 100% 原生** | **✅ 100% 原生无损** | **✅ 完全本地离线** | **✅ 0 MiB** |

## 环境要求

- **操作系统**：Linux（Ubuntu 20.04 / 22.04 / 24.04、Debian、CentOS 等；支持 `systemd --user`，也自动兼容无 systemd 的 Docker/WSL 环境）
- **Claude Code**：`>= v2.1.287`（支持原生 Mods 插件机制）
- **Node.js**：`>= v20`（推荐 v22，零外部 npm 依赖）
- **硬件**：任意多核 CPU（建议 4 核以上）、约 2 GB 可用内存、约 1.5 GB 磁盘空间（**不需要 GPU**）
- **编译回退依赖**（仅当官方预编译 `llama-server` 与系统 GLIBC/OpenSSL 不兼容时自动触发）：`git`、`cmake`、`g++`（或 `clang++`）

## 一键安装（3 分钟完成）

```bash
git clone https://github.com/mirayle/claude-code-zh-bridge.git
cd claude-code-zh-bridge
bash install.sh
```

> **如需使用自定义 HuggingFace 镜像源加速模型下载**，可通过 `HF_ENDPOINT` 指定：
> ```bash
> HF_ENDPOINT=https://hf-mirror.com bash install.sh
> ```

### 常用安装参数

```bash
bash install.sh \
  --quant Q4_K_M \        # 模型量化精度：Q4_K_M (1.13GB, 默认) | Q6_K (1.47GB) | Q8_0 (1.9GB)
  --threads 8 \           # 纯 CPU 推理线程数（默认自动取 CPU 核数一半，上限 8）
  --bridge-port 18787 \   # 本地 OpenAI 兼容桥接端口
  --llama-port 18788      # 本地 llama-server 端口
```

安装脚本会自动完成：
1. 安装或本地编译纯 CPU 版 `llama-server`（严格关闭 CUDA/Vulkan）；
2. 断点续传下载 `HY-MT1.5-1.8B-Q4_K_M.gguf` 模型；
3. 注册并启动后台服务（优先 `systemd --user`，无 systemd 时自动生成并启动 `start.sh`/`stop.sh`）；
4. 运行 `bridge/test_bridge.mjs` 自动化自检（中英混写路径/参数保真、JSON 分块模式、工具标签）；
5. 自动安装并配置加固版 `translate-bridge` Claude Code 插件。

## 使用与验收

安装完成后重启 `claude`（或在已有会话中输入 `/reload-plugins`），直接输入中文即可。

### 会话内常用指令

| 指令 | 说明 |
| :--- | :--- |
| `/translate status` | 查看当前显示模式、桥接状态与端口 |
| `/translate translation-first` | **推荐**：中文译文置顶，英文原文折叠在下方引用对照 |
| `/translate original-first` | 原文在上，译文在下 |
| `/translate only` | 纯中文模式（隐藏英文原文） |
| `/translate on` / `/translate off` | 开启或暂停翻译 |
| `/translate provider <name>` | 切换翻译后端：`local` / `zhipu` / `deepseek` / `qwen` / `openai` / `openrouter` / `ollama` |

### 如何验证 Claude 100% 没看到中文？

直接向 Claude 发送一句中文：

> `请原样复述你刚刚收到的这条用户消息，并回答它是中文还是英文，不要调用工具。`

如果 Claude 用英文回复表示它收到的是 `English` 并复述出对应的英文句子，即证明端到端纯英文隔离完全生效。

## 日常运维与卸载

```bash
# 查看后台服务状态与健康指标（含 0 显存提示与命中统计）
systemctl --user status claude-hy-mt-cpu.service claude-translate-bridge.service
curl -s http://127.0.0.1:18787/health

# 重启服务
systemctl --user restart claude-hy-mt-cpu.service claude-translate-bridge.service

# 查看日志
journalctl --user -u claude-translate-bridge.service -n 50 --no-pager
journalctl --user -u claude-hy-mt-cpu.service -n 50 --no-pager

# 卸载（默认保留已下载的模型文件，加 --purge 则彻底清理）
bash uninstall.sh
bash uninstall.sh --purge
```

## 目录结构

```text
.
├── install.sh                                   # Linux 一键安装脚本
├── uninstall.sh                                 # 一键卸载脚本
├── bridge/
│   ├── server.mjs                               # 零依赖 OpenAI 兼容翻译桥接（占位符保护 + LRU 缓存 + 多级回退）
│   ├── test_bridge.mjs                          # 自动化联调与代码保真测试
│   ├── claude-hy-mt-cpu.service.template        # 纯 CPU HY-MT1.5 systemd 模板
│   └── claude-translate-bridge.service.template # 桥接服务 systemd 模板
├── plugin/                                      # 加固版 Claude Code 原生 Mod 插件
│   ├── .claude-plugin/{plugin.json,marketplace.json}
│   ├── hooks/{hooks.json,register.tsx}
│   └── types/index.d.ts
└── docs/
    └── COMMUNITY_POST.md                        # 社区分享实战教程文稿
```

## 致谢与协议

本项目采用 [MIT License](LICENSE) 开源，核心组件站在以下优秀开源项目之上：

- [`xiaobaaaa/translate-bridge`](https://github.com/xiaobaaaa/translate-bridge)（MIT）— 原生 Claude Code Mod 双语桥接架构
- [`Tencent-Hunyuan/HY-MT`](https://github.com/Tencent-Hunyuan/HY-MT) — 腾讯混元 `HY-MT1.5-1.8B` 开源轻量翻译模型
- [`ggml-org/llama.cpp`](https://github.com/ggml-org/llama.cpp) — 高性能纯 CPU `llama-server` 推理引擎
