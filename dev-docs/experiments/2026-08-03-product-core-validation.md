# Smooth Vid Translate 产品核心与验证结论

> 命名与方向说明：本报告形成时项目使用临时名称 “Smooth Vid Translate”。项目随后正式定名为“准点字幕”，并确定为不规划商业化后台的 `AGPL-3.0-only` 社区开源项目。为保持历史证据原貌，报告正文保留当时名称及当时对“商业版”的假设；这些不再代表当前产品路线。

日期：2026-08-03

## 先说结论

Smooth Vid Translate 不是一个继续追求更低 ASR 延迟的普通实时字幕插件。它要提供的是“真同步实时字幕”：让一条用户听不到的音频处理管线领先，让用户实际观看的完整音视频主动落后，再按原始媒体时间戳显示已经稳定的双语字幕。

产品承诺是：

> 不是让字幕追着视频跑，而是让视频等字幕准备好。

> 宁可晚三秒，不要慢半句。

“实时”指观看过程中字幕与语音同步，不代表直播信号零延迟。界面必须持续显示新增的同步延迟。

现有代码不用推倒重来。ASR、时间戳、字幕稳定、翻译、Bilibili 直播 A/V 缓冲都能复用；需要重做的是产品边界、点播领先音频入口，以及比 `MediaRecorder -> MediaSource` 更耐久的直播缓冲层。

## 本轮新增的硬证据

### 无字幕轨点播端到端实验

运行命令：

```powershell
npm run probe:vod:true-sync
```

实验自动完成以下操作：

1. 合成 4 段英文技术旁白。
2. 生成只有 H.264 视频轨和 AAC 音频轨、没有字幕轨的 MP4。
3. 独立提取 16 kHz PCM，并按真实时间先送入本地声学起点检测和 StepAudio。
4. 对带句末标点的 partial 等待 `600 ms` 大小写不敏感的一致窗口，再做一次简体中文翻译并冻结 cue；provider final 仅作兜底。
5. 延后启动用户 A/V 播放器，以 `video.currentTime` 调度双语字幕。
6. 自动执行暂停/继续、向后拖动、1.25 倍速再恢复 1 倍速。
7. 在中途主动断开并重建 ASR WebSocket，用新的会话偏移量继续统一媒体时钟。

结果：

| 指标 | 实测 |
| --- | ---: |
| 媒体轨 | 1 视频 + 1 音频 + 0 字幕 |
| 音频时长 | 32.8 秒 |
| ASR 会话 | 2 个，主动重连 1 次 |
| ASR delta / final | 48 / 5 |
| ASR partial 音频尾部延迟 P95 | 1271 ms |
| ASR final 音频尾部延迟 P95 | 2391 ms |
| 翻译总耗时 P95 | 379.9 ms |
| 音频尾部到稳定双语 cue P95 | 1812 ms |
| 计划显示点前稳定余量 P05 | 274.9 ms |
| 相对原始 PCM 声学起点的首次显示误差 P95 | 16.7 ms |
| 已显示字幕改写 | 0 次 |
| 初始媒体延迟 / 墙钟启播等待 | 5800 / 6388 ms |
| ASR 重连时间 | 155 ms |
| 动态库存保护 | 第四句前暂停约 291 ms，稳定后恢复 |
| 浏览器错误 / 翻译错误 | 0 / 0 |

证据：

- [true-sync-vod-probe.json](../../artifacts/true-sync-vod-probe.json)
- [true-sync-vod-probe.png](../../artifacts/true-sync-vod-probe.png)
- [probe-true-sync-vod.mjs](../../scripts/probe-true-sync-vod.mjs)
- [true-sync-vod.html](../../fixtures/true-sync-vod.html)

这轮证明了核心链路，但样本只有 4 句话，不能外推成生产质量保证。可见播放器启动时落后领先音频 `5.8 s`；额外的 ASR 建连准备让用户墙钟等待达到 `6.388 s`，两者在报告中分开记录。同步误差不是拿 ASR 返回时间自证，而是按原始 16 kHz PCM 的 10 ms 窗口测得声学起点，再与浏览器实际显示帧的 `mediaTime` 比较。

还得到两个需要修正的结论：第一，StepAudio 在长 partial 和重连后会出现 provisional word timestamp 拉伸，本地 PCM 时钟比临时词时间更适合作为句首锚点；第二，中文直播回放上有效的 `1.4-2.8 s + 600 ms` 分句若原样移植到英文，会因不稳定时间戳切出残句。本轮因此先采用“完整标点短语 + 600 ms 一致窗口”，4/4 都在 partial 阶段提交。要进一步压进 3-6 秒，必须做不依赖临时词时间的跨语言语义边界，而不是牺牲原文完整性。

初次调用曾把播放器语境中的 `seek` 译成“搜索”。加入视频播放器领域上下文后，最终探针稳定输出“拖动进度条”，额外翻译总耗时仍只有 P95 `379.9 ms`。这证明短上下文能修正常见术语，但正式品仍需站点/领域术语表，不能把 4 句结果等同于翻译质量验收。

重复运行还出现过一次明显服务/网络长尾：partial / final P95 升到 `6552 / 7903 ms`，启动缓冲扩大到 `8965 ms`。该中间版本同时存在本地 VAD 内部停顿误判，因而它的同步结果不能作为验收；但 ASR 到达时间本身有效，产物保留在 [true-sync-vod-latency-spike-probe.json](../../artifacts/true-sync-vod-latency-spike-probe.json)。这说明 3-6 秒无法覆盖所有长尾，正式品必须显示实际新增延迟，并在字幕库存不足时暂停/扩容，而不是悄悄回到追赶式字幕。

### 10 分钟媒体时钟漂移实验

运行命令：

```powershell
npm run probe:clock:10m
```

600 秒 H.264/AAC 受控视频每 5 秒安排一个 cue，共 `120/120` 显示。用 `requestVideoFrameCallback().mediaTime` 调度时，cue 同步误差 P95 为 `0 ms`，首 10 个和末 10 个 cue 的中位误差之差为 `0 ms`。这只代表恒定 30 fps 受控素材，但已满足“连续 10 分钟无字幕媒体时钟累计漂移”的原理验收。

同一轮播放耗费墙钟 `607900 ms`，墙钟相对媒体时间的首尾相位变化达到 `-7762.079 ms`。因此这轮也给出了反证：若用墙钟 `setTimeout` 调度，10 分钟后会偏数秒；A/V 和字幕绑定媒体 PTS 时仍保持对齐。

证据：[media-clock-soak-600s.json](../../artifacts/media-clock-soak-600s.json)

### Bilibili 无字幕轨点播能力探针

运行命令：

```powershell
npm run probe:bilibili:vod
```

本轮从 Bilibili 公开热门视频中选择了一个平台字幕列表为空的视频。实测得到：

- 播放信息包含 6 个 DASH 视频 representation 和 3 个独立音频 representation。
- 独立音频是签名 `.m4s` URL；带 Range 请求返回 `206`。
- 首个音频字节耗时 `105.1 ms`，可见播放器在强制暂停期间只前进 `3.9 ms`。
- 页面源直接 `fetch()` 该 CDN URL 失败，但独立 Node 请求成功。这与同源/CORS 边界一致。
- 页面 `<video>.captureStream()` 返回 1 条音轨和 1 条视频轨。

证据：[bilibili-vod-capability-probe.json](../../artifacts/bilibili-vod-capability-probe.json)

这说明 Bilibili 点播具备正确的“领先音频”形状，但还差最后一项真实扩展验证：在 MV3 service worker 中声明最小 `host_permissions` 后请求签名 CDN URL。Chrome 官方文档明确说明普通页面和 content script 仍受同源策略约束，而 extension service worker 在获得 host permission 后可跨源 `fetch()`；不能把本轮 Node 成功直接冒充为扩展已经成功。

## 现有成果的复用与修正

### 直接复用

| 现有成果 | 复用方式 |
| --- | --- |
| `StepAudioStreamClient` | 保留 WebSocket、服务端 VAD、partial/final 和字级时间戳能力 |
| `caption-strategy.mjs` | 真同步模式复用 token 对齐、异常时间拒绝、VAD 重锚、短语分段、600 ms 软稳定 |
| `stepfun-translator.mjs` | 稳定短语只翻一次；目标语言已是中文时直接透传 |
| `sync-timeline.mjs` | cue 绑定媒体时间，不绑定网络返回墙钟 |
| `pcm-vad-clock.mjs` | 在输入 PCM 上检测声学起点，直接产出媒体采样时钟坐标 |
| `phrase-agreement-stabilizer.mjs` | 标点短语经过 600 ms 局部一致后只提交一次，大小写修订不重启窗口 |
| Bilibili `captureStream()` 实验 | 作为拿不到原始分片时的站点兼容兜底 |
| `MediaRecorder -> MediaSource` 实验 | 已证明浏览器内完整 A/V 延迟可行，保留为原理和兜底实现 |
| 直播回放评估数据 | 保留 `1.4-2.8 s + 600 ms` 为中文样本基线，不再未经验证地外推到其他语言 |

### 必须修正

1. 产品第一性目标从“低延迟直播字幕”改为“稳定字幕与语音同步”；ASR 延迟只是缓冲预算输入。
2. 真同步模式不能把 provider final 当唯一稳定信号。历史直播回放里，final-only 的长尾会超过 6 秒预算。
3. `captureStream()` 只能捕获媒体元素正在渲染的实时内容。点播要领先，必须让隐藏源播放器先跑，或者优先直接取独立音频资源。
4. Bilibili 原生直播播放器无法靠简单 `pause()` 稳定停在直播后方；直播必须使用 DVR 窗口或自建 A/V 缓冲。
5. `MediaRecorder -> MSE` 不能视为长期稳定方案。一轮 66 秒实验在 52.8 秒后停止生成可追加分片，需要重启、分片轮换、时间戳拼接和内存上限。
6. 之前随机直播样本以中文为主，不能外推外语节目翻译密度、成本和语言识别效果。
7. 下一站应先做 Bilibili 点播，而不是立刻横向扩到多个直播站。
8. StepAudio partial 的词时间不能单独承担句首媒体时钟；本地 PCM VAD/PTS 应是主锚，provider timestamp 是完成稿校验信号。

## 点播架构

### 首选：独立音频请求 + 原生可见播放器

```mermaid
flowchart LR
  A["平台播放信息"] --> B["扩展 service worker 获取独立音频 URL"]
  B --> C["音频解复用/解码"]
  C --> D["StepAudio 流式 ASR"]
  D --> E["短语稳定与一次翻译"]
  E --> F["按原始媒体 PTS 存入 cue 库"]
  A --> G["页面原生 A/V 播放器"]
  F --> H["以 player.currentTime 调度"]
  H --> G
```

优点：不重复视频解码、不重编码画面、暂停/拖动/倍速可以继续使用原生播放器。Bilibili DASH 点播已经证明存在独立音频 representation。

限制：

- CDN URL 有签名和期限，清晰度/分 P/换集后必须重新解析。
- 页面脚本受 CORS；请求要放在 extension service worker、offscreen document 或本地 relay。
- 前进拖动到未处理区间时，真同步模式必须先暂停并处理新范围；后退拖动可直接使用 cue 缓存。
- 高倍速会消耗安全库存；尚未验证 StepAudio 在 2 倍以上输入速率下的限流和时间戳行为。
- 平台接口并非稳定公共契约，需要站点适配器和失效监控。

### 兜底：隐藏源播放器 + 延迟可见播放器

隐藏播放器保持在前方并从 `captureStream()` 或 Web Audio 输出音频；可见播放器停在后方。它不依赖媒体 URL 解析，但会重复网络和解码，并受到自动播放、后台节流、元素重建、跨浏览器兼容和 DRM 的影响。

### 服务端预处理

对公开点播 URL，服务端可先提取音频和字幕，再把带 PTS 的 cue 发给扩展。这对批量复用和低端设备最好，但会带来账号态、带宽、版权、地区限制和用户隐私成本。第一版不应把所有点播都强制上传到服务端。

## 直播架构与协议限制

| 类型 | 真同步做法 | 具体限制 |
| --- | --- | --- |
| HLS / DASH 且有 DVR | ASR 读直播前沿；用户播放器选择同一 playlist/MPD 内后方 3-6 秒的 PTS | HLS 服务端可以移除旧 segment；DASH 可用窗口由 `timeShiftBufferDepth` 决定。窗口小于安全延迟就不能保证真同步 |
| HLS / DASH 无足够 DVR | 扩展/本地 relay 保存原始媒体 segment，再用 MSE 从后方播放 | 要处理 ABR 切换、初始化段、keyframe、PTS discontinuity、广告插入、内存清理 |
| HTTP-FLV | 在 flv.js 之前或网络层复制 FLV 字节，解复用音频给 ASR，remux 后延迟送入 MSE | 一个长连接、重连后时间戳跳变、清晰度切换和 GOP 边界都要显式处理 |
| 平台回看直播 | 优先直接把原生播放器固定在直播边缘后方，ASR 仍读前沿 | 平台可能自动追边、限制最小/最大延迟，或者关闭 DVR |
| WebRTC | 能拿到 `RTCRtpReceiver` 时可尝试 `jitterBufferTarget` | W3C 属性最大请求值为 4000 ms，浏览器还会按内存和网络再次夹紧，并逐渐改变延迟；它不是任意 DVR，也不能可靠支持回退。3-6 秒完整产品通常需要 SFU/服务端录制或本地再缓冲 |
| DRM / EME | 只承诺平台原生播放器控制或允许的渲染后捕获 | 解密由 CDM 完成，key 只对关联会话/媒体元素可用；扩展不能假设可以拿到解密后的 segment。受保护输出是否可捕获由浏览器、CDM 和输出保护策略决定，不能做跨平台承诺 |

HLS 规范允许 live playlist 依次移除旧 segment，并要求客户端按 Media Sequence 和 discontinuity 跟踪位置。因此“暂停原生直播元素 6 秒”不是协议级保证；必须检查实际 seekable window，或自己保留 segment。

## 统一媒体时钟

每条 cue 至少保存：

```text
sourceStartPts
sourceEndPts
asrStableAt
translationReadyAt
displayedAtMediaTime
```

统一坐标必须来自原始媒体 PTS，或来自严格锚定到媒体输入字节偏移的本地 PCM 时钟。本轮 ASR 重连后把新会话的局部 `0` 加到 `14.2 s` 媒体偏移，而 cue 句首由不中断的本地 PCM VAD 继续锚定；后续字幕仍按同一 `video.currentTime` 显示。重连本身耗时 155 ms，只增加墙钟缓冲，不改变媒体坐标。

绝不能用 `setTimeout(targetDelay)` 显示字幕。暂停、卡顿、拖动、倍速、后台节流和重连都会让墙钟与媒体时钟分离。

## 动态安全缓冲

核心实时量：

```text
avDelay = ingestFrontierPts - player.currentTime
cueLead = cue.sourceStartPts - player.currentTime
pipelineBudget = segmentWindow + stabilization + ASR_P95 + translation_P95 + margin
```

控制规则：

1. 启播前，至少第一条 cue 已稳定，且 `avDelay >= targetDelay`。
2. 最近窗口的 `pipelineBudget` 接近 `avDelay` 时，先暂停或降低播放速度，扩大延迟，不展示迟到稿。
3. 长期库存过多时，只用约 `1.01-1.03x` 的轻微加速慢慢追近，避免用户听感突变。
4. 追直播模式允许 partial；真同步模式到展示截止点后 cue 永久冻结。
5. 静音区不能只靠“最后一条 cue 的结束点”判断库存，要同时观察音频 ingest frontier、ASR 已处理 watermark 和在途翻译任务。
6. 前进拖动或倍速导致库存被耗尽时，明确显示“正在重新同步”，而不是把迟到字幕冒充同步字幕。

## Partial、final 与翻译粒度

StepAudio 官方定义与当前实验一致：`delta.text` 是可被整体纠正的累计稿，`stash` 是后续可能改写的尾部，`words.final=false` 是临时时间；`completed.words` 才是精确字级时间戳。本轮还实际观察到 provisional word timestamp 在长 partial/重连附近拉伸，因此它不能单独承担显示时钟。

真同步默认策略：

```text
输入 PCM 的采样偏移 -> 本地声学起点
partial 候选 -> 标点短语
-> 大小写不敏感的 600 ms 局部一致
-> 每段只翻译一次
-> 到本地声学 sourceStartPts 时显示并永久冻结
```

`1.4-2.8 s` 语义短句仍是最值得继续验证的目标粒度，但必须由文本/token 边界切分并以本地声学时钟锚定，不能继续直接相信临时词时间。provider final 是兜底和离线校验，不是真同步唯一提交门槛。

粒度判断：

| 粒度 | 结论 |
| --- | --- |
| 逐词 | 调用量、语序错误和改写最多，不适合默认双语字幕 |
| 极短短语 | 延迟低，但上下文不足，适合追直播草稿而非真同步正式稿 |
| 1.4-2.8 秒语义短语 | 中文历史直播回放的最优候选；在 6 秒缓冲下 0 截止点错过，但英文跨语言实现尚未过关 |
| 完整标点/VAD 句 | 当前受控点播实验 4/4 不改写并命中截止点；初始媒体延迟 5.8 秒、墙钟启播等待 6.388 秒，长尾时仍需动态扩容 |

## 浏览器扩展边界

浏览器扩展可以完成：

- 用户点击后用 `tabCapture` 获得当前标签页 A/V。
- 用 offscreen document 持续运行 Web Audio、MediaRecorder、MSE 和 WebSocket。
- 在有 host permission 时从 service worker 跨源请求平台媒体资源。
- 控制普通 HTML5/MSE 播放器的暂停、seek、倍速和字幕覆盖层。
- 在非 DRM、可捕获的站点内建立数秒 A/V 本地缓冲。

浏览器扩展不能单独保证：

- 任意页面无用户手势启动 `tabCapture`。Chrome 要求用户先触发扩展。
- 普通 content script 绕过 CORS。跨源请求必须转到 extension origin。
- 一个 offscreen document 同时服务任意多标签页；Chrome 每个 profile 同时只允许一个。
- `captureStream()` 跨所有浏览器可用；MDN 将它标为非 Baseline。
- 解密 DRM segment、读取 CDM key，或稳定捕获所有受保护输出。
- 把第三方 WebRTC 播放任意延后 6 秒并支持回看。
- 低端设备长时间无代价地本地重编码 1080p/4K 视频。

因此第一版的合理形态是：

```text
MV3 扩展
+ extension service worker / offscreen document
+ 小型本地或云端密钥 relay
+ 按站点的媒体适配器
```

API key 不应写进扩展包。个人开发版可由本地 relay 读取环境变量；商业版应由后端签发短期会话并限流。多人看同一直播时，服务端还可以按频道复用一次 ASR/翻译。

## 下一阶段平台选择

### Stage 2：Bilibili 点播

优先级最高，理由不是“国内用户多”这一句，而是已经取得技术证据：

1. 可找到平台字幕列表为空的真实视频。
2. DASH 提供独立音频 representation，适合领先管线。
3. 音频 Range 请求已成功，原生视频可以停在后方。
4. `captureStream()` 仍可作为站点接口失效时的兜底。
5. 现有 Bilibili 页面探针、时间戳和覆盖层代码可以复用。

下一步只做一个 MV3 纵切：service worker 拉音频 `.m4s` -> offscreen 解码/ASR -> 原生 Bilibili VOD 延迟播放 -> 双语 cue。不要先做完整插件 UI。

### Stage 3：YouTube Live DVR

验证“直播前沿处理、后方原生播放”的最干净候选是 YouTube Live DVR。YouTube 官方明确说明 DVR 开启时观众可暂停、回退和从暂停点继续；但主播可以关闭 DVR，超长直播还有回退限制。因此必须先检测 DVR/seekable window，不能把它当所有直播都具备的能力。

Bilibili Live 已经完成了非 DVR 的捕获再缓冲原理证明，可继续用于压力测试，但在修好 MediaRecorder 停产之前，不应同时扩到虎牙、斗鱼、抖音、快手、Twitch 和 Kick。

## 竞品判断更新

核心创意不是全球首次出现。广播级市场已经有人明确做“延迟 A/V 来等字幕”：

| 类别 | 代表 | 无字幕 ASR | 明确主动延迟 A/V / 使用媒体缓冲同步 | 判断 |
| --- | --- | --- | --- | --- |
| 浏览器系统能力 | Chrome Live Caption / Live Translate | 是 | 官方材料未说明会控制媒体延迟 | 追赶式能力，覆盖面强 |
| 消费级翻译扩展 | Immersive Translate | 声称无字幕时 AI 生成 | 官方材料未说明直播会主动延迟播放器；链接点播模式会先处理再播放 | 点播和已有字幕场景重叠很高 |
| 消费级 ASR 扩展 | TranslateSub、FlashCaption、Overline 等 | 是 | 检查到的官方商店/产品页强调 low/zero delay，没有给出主动延迟播放器证据 | 大概率属于追赶式；仍需逐个黑盒测量，不能仅凭宣传下绝对结论 |
| 广播级系统 | ENCO enCaption4 | 是 | 明确可配置延迟关联视频和音频，通常 2-4 秒 | 与核心机制相同，但不是消费者插件 |
| 广播/IP 编码器 | AI-Media LEXI Live Sync | 是 | 明确使用 video output delay 对齐字幕和翻译 | 与核心机制相同，面向制作方 |
| HLS 直播字幕平台 | CaptionHub/Timbra | 是 | 明确使用 HLS 内置缓冲并按 PTS 同步 | 与核心机制相同，面向流拥有者/集成方 |

所以真正可守的差异不是“世界上第一个想到延迟视频”，而是：

- 把广播级的“延迟节目流等字幕”变成面向普通观众的一键浏览器体验。
- 兼容用户不拥有的第三方平台，而不是要求主播修改上游制作链路。
- 将真同步和追直播做成透明可切换的产品模式。
- 在无字幕轨、点播和支持 DVR 的直播上统一使用媒体时钟和动态安全缓冲。

已有字幕轨的 YouTube + 沉浸式翻译，体验确实已经接近目标，那里不是最强切入口。第一价值场景应锁定“没有可用字幕轨、且用户愿意接受 3-7 秒新增延迟”的外语视频和直播。

## 官方参考

- [StepAudio 双向流式 ASR](https://platform.stepfun.com/docs/zh/api-reference/audio/asr-stream)
- [StepFun 定价与限速](https://platform.stepfun.com/docs/zh/guides/pricing/details)
- [Chrome tabCapture](https://developer.chrome.com/docs/extensions/reference/api/tabCapture)
- [Chrome offscreen](https://developer.chrome.com/docs/extensions/reference/api/offscreen)
- [Chrome extension 跨源网络请求](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)
- [HTMLMediaElement.captureStream](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/captureStream)
- [Media Source Extensions](https://www.w3.org/TR/media-source-2/)
- [HLS RFC 8216](https://www.rfc-editor.org/info/rfc8216/)
- [WebRTC jitterBufferTarget](https://www.w3.org/TR/webrtc/)
- [Encrypted Media Extensions](https://www.w3.org/TR/encrypted-media-2/)
- [YouTube Live DVR](https://support.google.com/youtube/answer/9296823/turn-on-dvr-on-live-streams)
- [Chrome Live Caption / Live Translate](https://support.google.com/chrome/answer/10538231)
- [Immersive Translate Video](https://immersivetranslate.com/en/video/)
- [ENCO enCaption4 video delay](https://www.enco.com/blog/enco-enables-lip-synced-live-captions-with-powerful-new-encaption4-enhancement)
- [AI-Media LEXI Live Sync](https://www.ai-media.tv/knowledge-hub/insights/icap-alta-ccmatch/)
- [CaptionHub HLS/PTS integration](https://support.captionhub.com/captionhub-live/anHrwmAnQCHCsf4DjG5uGX/introduction-to-hls-integration/3dXFPaRPW6sRmxQg2CPBBX)
