# FlowTrans - AI 实时同声传译助手

FlowTrans 是一个面向会议、网课、直播和跨语言沟通场景的 AI 实时同声传译项目。当前版本支持麦克风/系统音频采集、英文实时识别、中文实时翻译、中文语音播报、Electron 桌面端、桌面悬浮翻译窗口、AI 会议纪要生成和本地历史记录。

## Demo视频地址
https://www.bilibili.com/video/BV1UfEt63EtE?t=17.6

## 功能概览

- 实时音频采集：支持麦克风和系统音频输入。
- 实时中英字幕：左栏显示英文原文，右栏显示中文翻译。
- 实时预译：识别到逗号、句号等子句边界时，提前翻译已说完的片段。整句结束后再校正。
- 翻译自动修正：partial 字幕实时显示，final 字幕根据完整语句修正。
- 中文语音播报：可开启中文 TTS 播报，按顺序播放已就绪的最终译文。较慢的译文可以继续显示在字幕中，播报在短暂等待后会继续。
- 桌面悬浮翻译：Electron 桌面端支持置顶悬浮字幕窗口，对照模式上方显示英文、下方显示同一句中文。
- 悬浮窗自定义：支持只中文/中英对照、字体大小、字体颜色、透明度和窗口大小调节。
- AI 会议纪要：停止翻译后可基于 final 字幕生成 Markdown 会议纪要。
- 翻译记录：停止后保存本次字幕，可从左侧查看、重命名、删除或新建记录。
- 本地历史记录：翻译记录与会议纪要分别保存在当前浏览器或桌面应用的本地存储中。

## 环境配置

在仓库根目录维护 `.env`。新环境可用模板初始化。后端、Vite 和 Electron 启动时会读取这份配置。前端开发工具需要 Node.js 22.12 或更新版本。

```powershell
Copy-Item .env.example .env
```

使用真实链路时，在 `.env` 填写 `DASHSCOPE_API_KEY`。文件中填写的密钥优先于同名系统环境变量。离线演示时设置 `PROVIDER_MODE=fake`。`FLOWTRANS_BACKEND_URL` 控制本地后端地址，`VITE_DEV_SERVER_URL` 控制开发页面的 HTTP 地址。已有 `backend/.env` 的环境请把配置迁入根目录 `.env`。改完配置后重启对应进程。

临时翻译默认使用 `DASHSCOPE_REALTIME_TEXT_MODEL=qwen-flash`，最终译文使用 `DASHSCOPE_TEXT_MODEL`。已有 `.env` 若仍使用被限流的 `qwen-turbo`，可切换到 `qwen-flash`。临时翻译按百炼模型用量计费。

`.env` 已被 Git 忽略。Electron 构建只嵌入公开的后端地址。安装后如需更换地址，可在可执行文件旁放置只含 `FLOWTRANS_BACKEND_URL` 的 `.env`。

## 本地启动

### 1. 启动后端

```powershell
cd backend
conda run -n flowtrans python -m pip install -e ".[dev]"
conda run --no-capture-output -n flowtrans python -m app
```

后端默认地址：

```text
http://127.0.0.1:8000
```

### 2. 启动 Web 前端

```powershell
cd frontend
npm install
npm run dev
```

打开：

```text
http://localhost:5173
```

## 桌面端启动

桌面端基于 Electron。请先启动后端，否则实时翻译、TTS 和会议纪要 API 无法工作。

Windows 11 桌面端可在中文播报期间继续识别系统原声。采集环境不支持隔离播报时，系统音频会在播报期间暂停送往识别以避免回声。

### 开发模式

开发模式会连接 `.env` 中的 Vite 地址。设置 `ELECTRON_OPEN_DEVTOOLS=1` 时会自动打开开发者工具。

```powershell
cd frontend
npm run dev
```

另开一个终端：

```powershell
cd frontend
npm run desktop:dev
```

### 生产模式

生产模式会先构建前端静态资源，再启动 Electron：

```powershell
cd frontend
npm run build
npm run desktop
```

### 打包桌面应用

生成 Windows 安装版和便携版：

```powershell
cd frontend
npm run dist
```

打包产物位于：

```text
frontend/release/
```

主要产物：

```text
FlowTrans Setup 0.1.0.exe  # 安装版
FlowTrans 0.1.0.exe        # 便携版，双击运行
```

当前打包只包含前端 Electron 桌面应用，后端仍需单独启动。

## 后端接口

后端使用 FastAPI，主要接口包括：

- `GET /health`：健康检查。
- `GET /config`：公开配置。
- `WS /ws/realtime`：实时音频输入和字幕输出。
- `POST /api/tts/synthesize`：中文语音合成。
- `POST /api/meeting-minutes/generate`：AI 会议纪要生成。

## 实时诊断与模型用量

后端将结构化诊断事件输出到控制台。需要保留历史时，在 `.env` 设置日志文件路径。也可以填写已有目录，日志会写入该目录的 `flowtrans.jsonl`。相对路径以仓库根目录为准。文件使用 JSON Lines 格式，每个事件占一行，单个文件达到约 5 MiB 时轮转，保留两份备份。

```dotenv
TELEMETRY_LOG_PATH=.logs/flowtrans.jsonl
```

每次录制使用独立的 `session_id`。按该字段可以关联实时字幕、语音识别、翻译、语音播报和会议纪要。`provider_call` 记录操作、模型、耗时和结果。Qwen 有回传用量时记录 token 数，语音识别的提交时长和播报的输入字符数标为估算。账户剩余额度和实际费用以供应商账单为准。

排查字幕延迟时，按会话查看 `asr_transcript_received`、翻译的 `provider_call` 和 `realtime_subtitle_sent`。`realtime_subtitle_sent.duration_ms` 衡量后端 WebSocket 发送调用的耗时，浏览器接收及渲染耗时需要在客户端测量。

## 前端测试与构建

```powershell
cd frontend
npm run test
npm run build
```

## 后端测试

```powershell
cd backend
conda run -n flowtrans python -m pytest tests -v
```

## 典型使用流程

1. 启动后端。
2. 启动 Web 前端或 Electron 桌面端。
3. 选择麦克风或系统音频。
4. 点击开始，查看中英双栏字幕。
5. 可选开启中文语音播报。
6. 桌面端可开启悬浮翻译窗口。
7. 点击停止后，选择是否生成会议纪要。
8. 在会议纪要页面查看结果、保存到本地，或查看历史记录。


## 后续计划

1. 实现导出翻译结果功能
2. 增加音频导入翻译功能
3. 实现多语种互翻
