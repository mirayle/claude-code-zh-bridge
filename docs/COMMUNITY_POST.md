# 零 API Key、零显存占用！给 Linux 服务器的 Claude Code 装上“纯英文隔离”中英透明双语层（实测 < 1 秒，彻底告别 429/502）

> *(发帖标题备选：*
> - *开发者社区风格：`折腾了一套对 Claude Code 100% 透明的中英双语层：0 API Key、0 显存占用、纯 CPU 跑混元 1.8B，实测亚秒级响应`*
> - *技术博客风格：`如何让 Claude Code 全程只看纯英文，而你全程看中文？零 API 费用 + 零显存的工程落地实战`)*

---

## 一、先看实测效果与痛点

![Claude Code 中英透明双语层演示](https://raw.githubusercontent.com/mirayle/claude-code-zh-bridge/main/assets/demo.gif)

> 动图里直接打中文问 Claude“我现在输入的是什么国家的语言？”，Claude 明确回复收到的是纯英文（完全不知道你在用中文），同时底栏 Prompt Caching 命中率保持 **100%**。

平时在 Linux 服务器上通过 SSH 跑命令行版 **Claude Code**，大家应该都纠结过一个问题：

- 用中文直接提问，不仅 Token 消耗明显更高，英文技术生态里的检索、推理和术语对齐也常不如纯英文顺滑；
- 但如果自己每轮手动翻成英文再复制粘贴，心智负担又太大；
- 如果通过 `CLAUDE.md` 或传统 JSON Hook 让 Claude “用中文回答”，Claude 本质上依然看到了中文上下文，而且会让模型分心去做翻译。

于是我给自己定了**四条硬性要求**：
1. **对 Claude 100% 纯英文隔离**：发给 Claude 的每轮提示词、多轮历史上下文和落盘会话记录，**绝对不能出现中文**；
2. **面向自己全自动双语/中文阅读**：直接打中文，自动翻成英文送给 Claude；回复自动翻成中文对照显示，且**代码块、文件路径、Diff、命令行参数绝不能被翻译破坏**；
3. **原生体验零损耗**：必须保留原生 Claude Code 终端界面、Diff、权限确认、Prompt Caching 和 Thinking 签名；
4. **0 API 费用 + 0 显卡显存占用**：不想单独买翻译 API，而且服务器显卡通常要留给其他计算任务，**绝对不能抢占 GPU 显存**！

---

## 二、踩坑与架构选型复盘

一开始调研了三条路线，也踩了几个很典型的坑，分享出来帮大家少走弯路：

### 1. 为什么淘汰了传统方案？
- **传统 JSON `UserPromptSubmit` Hook**：官方限制它只能追加 `additionalContext`，**无法替换或抹除用户原始中文**，直接出局。
- **终端 PTY 拦截改写**：Claude Code 是 React/Ink 全屏 TUI，直接篡改 ANSI 输出流会把输入框和 Diff 框彻底搞崩，出局。
- **透明 API 反向代理（`ANTHROPIC_BASE_URL`）**：工程复杂度很高——不但要给 SSE 流写 Markdown 状态机缓冲，还必须用 SQLite 做**用户+助手双向字节级精确映射**（否则第二轮 CLI 会把中文回复回传给 Claude，同时打崩 Prompt Caching），且升级容易受协议变动影响。

### 2. 2026 年的最优解：Claude Code 原生 Mods（`v2.1.287+`）
Claude Code 从 `v2.1.287` 开始默认支持进程内 **Mods（JS/TS 插件中间件）**，社区已经有了非常优雅的开源项目 [`xiaobaaaa/translate-bridge`](https://github.com/xiaobaaaa/translate-bridge)：
- 它在 `prompt.submit` 和 `session.append` 写入模型前直接把用户提示词替换成英文；
- 输出端只在 `ui.render` 层做中英对照（或纯中文）渲染，**完全不碰底层 `messages[]`、Thinking 签名、Prompt Caching 和磁盘英文历史**，上下文 Token 额外消耗为 `~0 tok`！

### 3. 无 API Key 踩坑实录：为什么放弃公共免费网页翻译？
最开始不想折腾模型，先写了个本地 Node 桥接服务把 `translate-bridge` 的请求转给 Google 免费翻译（`gtx`）+ 微软 Edge 免费翻译回退。结果刚用没多久就遇到了弹窗报错：

> `translate-bridge: the translation API answered HTTP 502`

一查日志破案了：
1. 公共免费翻译接口存在严格的并发与频控限制，长回复分块并发请求很快就会触发 **`HTTP 429 Too Many Requests`**；
2. 第三方非官方免费接口变动频繁、容易失效（`404` / `401`），不适合作为长期稳定的底层依赖。

**结论很明确**：想长期稳定“免 API Key + 零报错”，绝不能指望公共免费网页翻译接口。

### 4. 最终稳如老狗的解法：纯 CPU 本地跑 `HY-MT1.5-1.8B`（0 显存！）
既然 Linux 服务器普遍 CPU 核心多、空闲内存大，为什么不直接在本地纯 CPU 跑一个专精翻译小模型？

腾讯开源的 **[`HY-MT1.5-1.8B`](https://huggingface.co/tencent/HY-MT1.5-1.8B-GGUF)**（源自 WMT25 冠军体系，Q4_K_M 量化仅 **1.13 GB**）简直是天选之子：
- 通过无 CUDA 编译的纯 CPU `llama-server`（同时设置 `CUDA_VISIBLE_DEVICES=` 与 `-ngl 0`），**物理保证占用 `0 MiB` GPU 显存**；
- 仅占约 1.5 GB 内存和部分 CPU 线程，实测单句翻译 **0.8 秒**，12 条并发连发 **7.55 秒全部 HTTP 200、0 报错**，翻译质量还明显比 Google 机翻更懂编程术语！

---

## 三、架构图与 3 处关键工程加固

```text
用户中文输入
   │
   ▼
[Claude Code Mod: prompt.submit] ──(检测到任意汉字即触发; 异常时 { drop } 熔断防泄露)
   │ OpenAI /v1/chat/completions
   ▼
[本地零依赖桥接 server.mjs (127.0.0.1:18787)] ──(代码/路径/参数占位符保护 + LRU 缓存)
   │ 纯 CPU 推理 (0 MiB GPU VRAM)
   ▼
[llama-server (127.0.0.1:18788) + HY-MT1.5-1.8B]
   │ 返回纯英文并还原代码占位符
   ▼
[Claude Code 主会话] ──(100% 纯英文上下文 / Prompt Caching & Thinking 100% 无损)
   │ 纯英文文本回复（工具调用保持原生折叠，不打扰视线也不浪费算力）
   ▼
[Claude Code Mod: ui.render] ──(代码块跳过不翻，正文英译中，按段中英对照或纯中文展示)
```

我在开源原版基础上做了 **3 处实战级加固**：

1. **修复短中英混写漏翻 + 失败 `{ drop: string }` 硬阻断**：
   - 原版 `translate-bridge` 判断英文时有个隐藏边界：类似 `"帮我看看 why train.py failed"` 这种英文词比汉字多的短句，会被误判成英文直接放行给 Claude！
   - 加固版改为：**只要剥离代码块后正文里包含任意一个汉字（`\p{Script=Han}`），就强制触发中译英**；且一旦翻译彻底失败，直接返回 Claude Code 官方支持的 `{ drop: "原因..." }` 阻断发送，**数学级保证绝不泄露中文给 Claude**。
2. **代码/路径/参数占位符硬保护引擎**：
   - 在文本送进翻译模型之前，桥接层先把围栏代码块、行内 `` `code` ``、Unix/Windows 文件路径、URL、`--flag=val`、环境变量、XML 标签、`snake_case`/`camelCase` 标识符替换成安全占位符（`ZXQ0XZ`），翻完后再原字节还原，杜绝路径被译坏或变量名变中文。
3. **严格对齐 `HY-MT1.5` 官方提示词模板（避坑经验）**：
   - 千万不要给 1.8B 专精翻译模型额外加长篇“请保留 Markdown 和占位符”的中文指令——实测它太听话，反而会把你的额外指令当正文一起翻出来！严格使用腾讯官方训练时的标准短模板，配合我们的前置占位符引擎，不仅 0 幻觉、不加戏，占位符保留率还极高。

---

## 四、3 步一键部署教程

我已经把全套代码、纯 CPU 自动编译/下载脚本、`systemd --user` 模板和加固版插件整理成了开箱即用的开源仓库：

> **GitHub 仓库地址**：[https://github.com/mirayle/claude-code-zh-bridge](https://github.com/mirayle/claude-code-zh-bridge)

### 前置条件
- Linux 服务器，已安装 **Claude Code `>= v2.1.287`** 和 **Node.js `>= 20`**
- 约 2 GB 空闲内存、1.5 GB 硬盘空间（**无需 GPU**）

### 第 1 步：克隆并一键安装

```bash
git clone https://github.com/mirayle/claude-code-zh-bridge.git
cd claude-code-zh-bridge
bash install.sh
```

> 如需指定自定义 HuggingFace 镜像源加速模型下载，加一行环境变量即可：
> ```bash
> HF_ENDPOINT=https://hf-mirror.com bash install.sh
> ```

脚本会自动帮你搞定：下载或本地纯 CPU 编译 `llama-server` → 拉取 1.13 GB 的 `HY-MT1.5-1.8B-Q4_K_M.gguf` → 配置后台自启守护服务 → 自动跑完联调自检 → 安装并配置 Claude Code 插件。

### 第 2 步：重启 Claude Code 并调整你喜欢的显示顺序

启动 `claude`（或已有会话输入 `/reload-plugins`），推荐直接输入：

```text
/translate status             # 检查本地零 API 桥接是否就绪
/translate translation-first  # 中文置顶、英文原文在下方引用对照（强烈推荐）
```

其他常用切换命令：
- `/translate only`：纯中文单语视图（隐藏英文原文）
- `/translate original-first`：英文原文在上、中文在下
- `/translate off` / `/translate on`：随时暂停/恢复
- `/translate provider zhipu` / `deepseek` / `local`：以后如果想切云端 API 或切回本地离线模型，一句话无缝切换

### 第 3 步：亲自验收“零中文泄露”与“零显存占用”

1. **验证 Claude 根本不知道你在用中文**：
   在 `claude` 里直接打中文问它：
   > `请原样复述你刚刚收到的这条用户消息，并回答它是中文还是英文，不要调用工具。`
   如果 Claude 回复它收到的是 `English` 并准确复述出英文版句子，说明隔离 100% 生效！
2. **验证 0 显存占用**（带 GPU 的服务器可以顺手确认）：
   ```bash
   nvidia-smi
   curl -s http://127.0.0.1:18787/health
   ```
   可以看到显存完全零占用，健康接口会返回 `gpuVramUsed: "0 MiB (CPU-only)"` 以及本地翻译命中次数统计。

---

## 五、写在最后

这套方案实测下来最大的感受就俩字：**顺滑**——既保留了纯英文上下文下 Claude Code 的满血推理与原生全屏 TUI，又能像母语一样无压力输入和扫读回复，关键还**零费用、零限流、零显存占用**。

最后再次致谢几个核心上游开源项目：
- [`xiaobaaaa/translate-bridge`](https://github.com/xiaobaaaa/translate-bridge)（MIT）
- [`Tencent-Hunyuan/HY-MT`](https://github.com/Tencent-Hunyuan/HY-MT)
- [`ggml-org/llama.cpp`](https://github.com/ggml-org/llama.cpp)

欢迎 Star / PR，如果在使用中遇到特定发行版兼容问题或者想加领域术语表功能，欢迎在评论区或 Issue 里交流！
