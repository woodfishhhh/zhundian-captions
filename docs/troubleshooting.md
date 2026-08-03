# 故障排查

当前命令用于开发实验，不是普通用户安装流程。

## 基础检查失败

先确认 Node.js 版本并重新安装依赖：

```powershell
node --version
npm ci
npm test
npm run docs:check
```

项目要求 Node.js 22+。`npm run docs:check` 报错时，按照输出修复缺失的相对链接、未知的 `npm run` 命令或错误的文档位置。

## 缺少 API Key

出现 `STEPFUN_API_KEY is required` 时，只在当前 shell 设置环境变量：

```powershell
$env:STEPFUN_API_KEY='<your-key>'
```

不要把密钥写入 README、`.env` 示例值、脚本、截图或问题单。在线探针结束后可以关闭终端或删除该进程环境变量。

## 找不到浏览器

部分探针使用 `BROWSER_PATH`，较早的缓冲/播放器探针使用 `CHROME_PATH`。当默认 Chrome/Edge 路径不存在时，指向本机实际可执行文件：

```powershell
$env:BROWSER_PATH='C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:CHROME_PATH=$env:BROWSER_PATH
```

## 找不到 ffmpeg 或 ffprobe

受控视频、PCM 和媒体轨验证依赖 `ffmpeg`/`ffprobe`。确认两个命令都在 `PATH`：

```powershell
ffmpeg -version
ffprobe -version
```

## 页面请求音频被 CORS 拒绝

Bilibili 页面源直接请求独立 CDN 音频被 CORS 拒绝是已观察到的限制。不要在 content script 中反复重试。正式路径应使用带最小 `host_permissions` 的 MV3 service worker/offscreen document，或可信的本地/服务端 relay。当前只验证了 Node/relay Range 请求，扩展请求仍是待完成项。

## 暂停直播后仍跳回直播边缘

Bilibili 原生直播播放器会在恢复或重建 MSE 后追赶直播前沿。不能把 `pause()` 当成稳定延迟缓冲。使用平台 DVR seekable window，或者保存原始媒体分片并从后方播放。

## 字幕库存不足

真同步模式应在下一段未准备好的语音之前暂停或扩大延迟。若仍然直接显示迟到字幕，说明动态库存保护没有覆盖该路径，应记录：

- `ingestFrontierPts`；
- `player.currentTime`；
- cue 的 `sourceStartPts`；
- `asrStableAt` 和 `translationReadyAt`；
- 实际暂停/恢复媒体时间。

不要只记录网络返回墙钟时间。

## MediaRecorder 停止产生分片

现有 Bilibili Live 原理方案出现过约 52.8 秒后不再产生可追加分片的情况。当前没有生产级修复；需要实现录制器重启、分片轮换、时间戳拼接、源播放器重建恢复和内存清理。在此之前，不应宣称长时间直播缓冲稳定。

已知限制和最新验证状态以[平台支持矩阵](supported-sites.md)为准。
