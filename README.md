# 100LS — 全平台英语精听与循环跟读工具集

> **把一部原声美剧/电影吃透 100 遍，用听觉神经反射与唇齿肌肉记忆替代死记硬背。**
>
> 单仓库四端覆盖：**macOS 桌面版** · **Windows 桌面版** · **Android TV 客厅大屏版** · **IINA 轻量插件版**

---

## 目录

- [核心方法论：什么是 100LS？](#核心方法论什么是-100ls)
- [四端版本定位与对比](#四端版本定位与对比)
- [核心底层引擎能力](#核心底层引擎能力)
- [仓库目录结构](#仓库目录结构)
- [快速开始与安装指南](#快速开始与安装指南)
  - [1. macOS / Windows 桌面独立版 (`desktop/`)](#1-macos--windows-桌面独立版-desktop)
  - [2. Android TV 客厅大屏版 (`android-tv/`)](#2-android-tv-客厅大屏版-android-tv)
  - [3. IINA 轻量插件版（仓库根目录直装）](#3-iina-轻量插件版仓库根目录直装)
- [跨端 `.100ls.json` 协同工作流](#跨端-100lsjson-协同工作流)
- [版权边界与隐私声明](#版权边界与隐私声明)

---

## 核心方法论：什么是 100LS？

本项目源于张同完《我在 100 天内自学英文翻转人生》提出的 **100LS（100 Listening & Speaking）训练法**：选定一部 90~120 分钟的高质量生活原声影视剧作为唯一语料，通过 **5 个递进阶段** 建立不经母语翻译的英语直觉反射：

| 阶段 | 训练模式 | 工具端侧强制交互行为 |
| :--- | :--- | :--- |
| **Stage 1** | **纯盲听磨耳** | 视频画面蒙黑罩遮挡、字幕完全隐藏；遇到标记薄弱句自动 A-B 循环 2 次后继续 |
| **Stage 2** | **母语透视理解** | 解除画面遮挡，**仅显示中文字幕**、完全屏蔽英文，快速扫清剧情与文化梗盲区 |
| **Stage 3** | **原声对照查词** | **仅显示英文字幕**；点击任意英文单词即刻弹出音标、释义、原声朗读并一键收藏至生词本 |
| **Stage 4** | **逐句听写死磕** | 句尾自动暂停并锁定输入框；逐字符实时**绿/红/灰下划线**校验 + Levenshtein 评分；**退格 ≥ 2 次自动收入「薄弱句集训营」**；100% 打对播放清脆提示音并自动放行下一句 |
| **Stage 5** | **无字幕脱稿跟读** | 关闭全量字幕，每个对话块（Dialogue Chunk）播放完毕自动留白 **1.5 秒**，供你大声模仿影子跟读 |

---

## 四端版本定位与对比

为了同时照顾**书房深度精听打字**、**客厅沙发开口跟读**与 **macOS IINA 老用户零成本尝鲜**，本仓库在一个 Monorepo 中提供四种运行形态：

| 版本形态 | 所在目录 | 技术栈 | 核心交互与适用场景 |
| :--- | :--- | :--- | :--- |
| **macOS 桌面工作台** | `desktop/` | Tauri v2 (Rust) + SQLite + mpv IPC / WebView | 书房主力：完整 100LS 五阶段、智能分幕合并、点词查词、集训营、导出 Anki/MD/`.100ls.json` |
| **Windows 桌面工作台** | `desktop/` | Tauri v2 (Rust) + SQLite + mpv Named Pipe / WebView2 | Windows 主力：与 macOS 共享同一套 Rust 核心引擎与全键盘无鼠快捷键流 |
| **Android TV 大屏版** | `android-tv/` | Kotlin + Jetpack Compose for TV + Media3 + Room + Ktor | 客厅大屏去键盘化：遥控器五向键单手盲操、片段无限循环、三态字幕轮转、**手机扫码局域网传片**、SMB/WebDAV/USB 直读 |
| **IINA 播放器插件版** | 仓库根目录 (`Info.json`, `src/`, `ui/`) | 纯 JavaScript IINA Plugin API (`v0.5.0`) | 轻量寄生：零体积即插即用，支持 `.srt/.ass/.ssa/.vtt` 与内嵌软字幕轨、视频内嵌/独立窗口双面板打字、盲打自动隐藏原生字幕 |

> **单仓库兼容设计**：仓库根目录直接保留 IINA 插件所需的 `Info.json`，因此 IINA 用户依然可以直接通过 `silenceZXH/IINA-Subtitle-Typing` 一键安装与自动更新，互不干扰。

---

## 核心底层引擎能力

1. **四级字幕获取责任链（`SubtitleSourcePipeline`）**：
   - **Step 1 指纹秒开**：读取视频头 64KB + 尾 64KB + 文件字节大小计算 64-bit `FNV-1a` `media_hash`，命中本地 SQLite 直接毫秒级恢复分幕与上次训练进度；
   - **Step 2 外挂字幕清洗与双语分离**：自动扫描同名 `.srt` / `.ass` / `.ssa` / `.vtt`，剥离 `{\pos}`、`<i>` 等样式标签与 `[Music]`、`♪` 非对白音效，并**自动拆离中英双语行**；
   - **Step 3 内嵌软字幕抽取**：通过 `ffprobe` + `ffmpeg` 解复用 MKV/MP4 内嵌文本字幕轨，彻底解决内嵌字幕无总进度、无法跳上一句的痛点；
   - **Step 4 Whisper 转录挂接与轴微调**：支持外部 Whisper CLI 模板转录兜底，并提供 `±100ms` 全局时间轴偏移校准。
2. **智能对话合并与分幕引擎（`Dialogue Chunker`）**：
   - 静默间隔 `≤ 2.2s` 或 `< 0.8s` 短叹词自动合并为自然语境对话块；
   - 单块超过 `18s` 或累计达 `4` 句自动触发安全熔断（优先在 `.` `?` `!` 句末标点断句）；
   - 回放起点前移 `400ms`（`lead_in`）、终点后延 `600ms`（`tail_out`）呼吸缓冲垫，消除切音毛刺；
   - 相邻对白静默 `≥ 5.0s` 自动切分出新的大幕（`Scene`）。
3. **薄弱句集训营与多格式沉淀**：
   - Stage 4 单句退格修正 `≥ 2` 次或单段重复循环 `> 3` 次自动打上 `WeakPoint` 标记；
   - 支持一键导出 **Anki 记忆卡片 (`.csv`)**、**排版精美的 Markdown 精听笔记 (`.md`)** 与 **跨端同步包 (`.100ls.json`)**。

---

## 仓库目录结构

```text
100LS (IINA-Subtitle-Typing)/
├── Info.json                       # [Edition 1: IINA 插件] 插件清单（保留在根目录以支持 GitHub 直装）
├── src/main.js                     # [Edition 1: IINA 插件] A-B 循环与双面板控制逻辑
├── ui/                             # [Edition 1: IINA 插件] 视频内嵌面板 / 独立窗口 / 偏好设置页
│
├── desktop/                        # [Edition 2: macOS + Windows 桌面独立工作台]
│   ├── src-tauri/                  # Tauri v2 Rust 核心后端
│   │   ├── src/hash.rs             # 头尾 64KB + 文件大小 FNV-1a 媒体指纹
│   │   ├── src/subtitle.rs         # 四级字幕责任链 + 双语分离 + FFprobe 抽取
│   │   ├── src/chunker.rs          # 智能对话块合并、呼吸缓冲垫与 Scene 大幕切分
│   │   ├── src/db.rs               # SQLite 四表持久化 (media / chunks / stats / vocab)
│   │   ├── src/mpv_ipc.rs          # 跨平台 mpv JSON-IPC 硬解与 scaletempo2 保调控制
│   │   └── src/export.rs           # .100ls.json / Anki CSV / Markdown 笔记导出
│   ├── ui/                         # 暗黑影院级 5-Stage 精听前端工作台
│   ├── local-server.mjs            # 基于 Node 24 原生 node:sqlite 的零编译秒开服务
│   └── test/engine.test.mjs        # 核心算法与 SQLite 持久化自动化测试
│
├── android-tv/                     # [Edition 3: Android TV 客厅大屏遥控版]
│   └── app/src/main/java/com/aaron/ls100/tv/
│       ├── data/db/                # Room ORM 本地 SQLite 数据库
│       ├── domain/                 # Kotlin 端侧字幕清洗、分幕合并与 .100ls.json 解析
│       ├── player/                 # Media3 ExoPlayer + FFmpeg 软解降级 + 无限循环状态机
│       ├── lan/                    # Ktor-CIO 扫码局域网传片服务 + SMBv2/v3 + WebDAV + USB 广播
│       └── ui/TvPlayerScreen.kt    # Jetpack Compose for TV 界面与遥控器五向键盲操闭环
│
└── .github/workflows/build-all.yml # 四端自动化构建与安装包打包流水线
```

---

## 四端现成安装包直装（`releases/`）

本仓库已在 [`releases/`](./releases) 目录下预构建并通过端到端自动化验证的四端安装包，可直接下载使用：

| 平台 | 安装包文件 | 已验证能力与说明 |
| :--- | :--- | :--- |
| **macOS 桌面独立版** | [`releases/100LS-Studio-macOS-arm64.dmg`](./releases/100LS-Studio-macOS-arm64.dmg)<br>[`releases/100LS-Studio-macOS-arm64.zip`](./releases/100LS-Studio-macOS-arm64.zip) | 原生 `AppKit + WKWebView + AVFoundation + SQLite3`，内置 41 个 arm64 FFmpeg 库（不依赖 IINA），支持单选 `.mkv/.mp4` 自动无损封装、DDP5.1 音轨解码、内嵌中英双语轨自动配对、原生 `NSSavePanel` 导出 |
| **Windows 桌面独立版** | [`releases/100LS-Studio-Windows-x64.zip`](./releases/100LS-Studio-Windows-x64.zip) | 绿色包内含 `100LS Studio.exe`（本地版需 `.NET 8`，CI 产物为自包含单文件版）；支持 `.mp4/.webm` + 同名 `.srt/.ass` |
| **Android TV 客厅大屏版** | [`releases/100LS-TV-v1.0.0.apk`](./releases/100LS-TV-v1.0.0.apk) | V2/V3 签名 APK，支持遥控器 D-Pad 五向键盲操、片段无限循环、`.100ls.json` 同步与 `10086` 端口带 PIN 校验手机扫码快传 |
| **IINA 播放器插件版** | [`releases/100LS-IINA-Plugin-v0.5.1.iinaplgz`](./releases/100LS-IINA-Plugin-v0.5.1.iinaplgz) | 双击直装，或在 IINA 插件设置中填入 `silenceZXH/IINA-Subtitle-Typing` 自动更新（支持双语自动拆离只打英文、连续字幕不漏句） |

> **macOS 首次打开提示「无法验证开发者 / 已损坏」放行方法**：
> 因目前使用 Ad-hoc 本地签名，首次从网络下载解压后，请**右键点击 `100LS Studio.app` → 选择「打开」**，或在终端执行一次：
> ```bash
> xattr -dr com.apple.quarantine "/Applications/100LS Studio.app"
> ```

- **完整技术与产品方案文档**：[`docs/100LS全平台英语精听与循环跟读工具完整方案.md`](./docs/100LS全平台英语精听与循环跟读工具完整方案.md)
- **一键重编四端安装包并跑全套 E2E 测试**：
  ```bash
  ./scripts/build-and-test-all.sh
  ```

---

## 快速开始与源码构建指南

### 1. macOS / Windows 桌面独立版 (`desktop/`)

#### 方式 A：Node 24 零编译秒开体验（无需安装 Rust 工具链，推荐本地快速体验）

只需安装 Node.js `>= 22.5`（推荐 Node 24，直接内置原生 `node:sqlite`）：

```bash
cd desktop
npm test          # 运行核心分幕算法与 SQLite 集成测试
npm start         # 启动本地 SQLite 持久化工作台 -> http://127.0.0.1:10015
```

打开页面后，点击右上角 **「载入演示场景」** 即可立即体验 Stage 1~5 全流程；或直接将本地 `.mp4/.mkv` 与同名 `.srt/.ass/.vtt` 拖入视窗。

#### 方式 B：构建原生 Tauri 桌面安装包（`.dmg` / `.msi` / `.exe`）

安装 [Rust](https://rustup.rs/)（可选安装 `mpv` 与 `ffmpeg` 获得蓝光原盘全格式硬解与内嵌软字幕抽取）：

```bash
cd desktop/src-tauri
cargo test
cargo install tauri-cli --version "^2.0.0" --locked
cargo tauri dev     # 开发调试
cargo tauri build   # 打包 macOS .dmg/.app 或 Windows .msi/.exe
```

**桌面端核心快捷键（macOS 与 Windows 已各自独立适配，互不冲突）**：

| 功能 | macOS 快捷键 | Windows 快捷键 |
| :--- | :--- | :--- |
| 载入本地视频/字幕 | `⌘ + O` | `Ctrl + O` |
| 毫秒回跳重听当前句 | `Tab` | `Tab` |
| 播放 / 暂停 | `⌥ + Space`（非输入框直接 `Space`） | `Ctrl + Space`（非输入框直接 `Space`） |
| Stage 4 通关 / 强制跳过 | `Enter` / `Shift + Enter` | `Enter` / `Shift + Enter` |
| 上一段 / 下一段对话块 | `⌃ Control + ← / →`（或 `⌘ + [ / ]`） | `Ctrl + ← / →` |
| 标记/移出薄弱句集训营 | `⌃ Control + W` | `Alt + W` |
| 一键切换 Stage 1~5 | `⌘ + 1~5`（非输入框直接 `1~5`） | `Alt + 1~5`（非输入框直接 `1~5`） |

---

### 2. Android TV 客厅大屏版 (`android-tv/`)

使用 **Android Studio (Ladybug / JDK 17+)** 直接打开仓库下的 `android-tv` 目录，连接电视或 Android TV 模拟器即可一键运行，或命令行打包：

```bash
cd android-tv
gradle assembleDebug
adb install app/build/outputs/apk/debug/app-debug.apk
```

**遥控器五向十字键（D-Pad）单手盲操映射**：

| 遥控器按键 | 短按动作 | 长按动作（≥ 450ms） |
| :--- | :--- | :--- |
| **OK / 确认键** | 播放中：强制暂停跟读；暂停中：立即重播本段 | 开启 / 关闭当前片段 A-B 无限循环 |
| **← 向左键** | 回退到上一个 Dialogue Chunk | 后退 5 秒自由寻道 |
| **→ 向右键** | 跳过并进入下一个 Dialogue Chunk | 前进 5 秒自由寻道 |
| **↑ 向上键** | 向上切换字幕级别（无字幕 → 仅英文 → 中英双语） | 切换视频画面比例（原始适应 / 裁切满屏） |
| **↓ 向下键** | 向下切换字幕级别（中英双语 → 仅英文 → 无字幕） | 将当前句标记/取消「🔥 薄弱重点句」 |
| **Menu 菜单键** | 呼出底部快捷控制栏（倍速不变调 / 手机扫码传片） | — |

---

### 3. IINA 轻量插件版（仓库根目录直装）

如果你在 macOS 上日常使用 [IINA](https://iina.io)（`≥ 1.4.0`），无需额外安装客户端：

1. 打开 **IINA → 设置 → 插件（Settings → Plugins）**；
2. 点击 **从 GitHub 安装（Install from GitHub）**，填入：
   ```text
   silenceZXH/IINA-Subtitle-Typing
   ```
3. 打开带同名外挂 `.srt` / `.ass` / `.ssa` / `.vtt` 或内嵌软字幕轨的视频，点击顶部菜单 **插件 → 开始打字练习** 即可在视频内嵌毛玻璃面板或独立窗口中边看边敲。

本地开发调试链接命令：
```bash
/Applications/IINA.app/Contents/MacOS/iina-plugin link "$PWD"
```

---

## 跨端 `.100ls.json` 协同工作流

1. **书房电脑深度精听**：在 macOS / Windows 桌面端拖入美剧，自动完成双语清洗与智能分幕，校准时间轴偏移（`±100ms`），通过 Stage 4 听写筛选出你的专属「薄弱句集训营」与生词本；
2. **一键导出伴生包**：点击桌面端左下角 **`.100ls.json`** 导出几十 KB 的轻量进度描述文件；
3. **客厅大屏扫码接力**：打开电视上的 **100LS TV**，手机扫描电视屏幕二维码，把视频与 `.100ls.json` 直接局域网秒传至电视，躺在沙发上用遥控器针对薄弱句进行百遍开口影子跟读！

---

## 版权边界与隐私声明

- **纯本地工具（Local-First）**：本仓库所有客户端均为纯本地播放器与语言训练辅助工具，**不内置、不提供、不传播任何受版权保护的影视音视频或字幕资源**。
- **零爬虫与零云端转发**：不集成任何第三方流媒体盗版源或字幕爬虫接口，所有视频解码、字幕分词、SQLite 存储与打字比对 100% 在用户本地设备离线完成。
