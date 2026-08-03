# 准点字幕

[![CI](https://github.com/woodfishhhh/zhundian-captions/actions/workflows/ci.yml/badge.svg)](https://github.com/woodfishhhh/zhundian-captions/actions/workflows/ci.yml)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)

准点字幕是“真同步实时字幕”的验证工程。它不把目标理解成继续压缩 ASR 延迟，而是让一条用户听不到的音频处理管线领先，让用户实际看到和听到的完整音视频主动落后，再按原始媒体时间显示已经稳定的双语字幕。

> 不是让字幕追着视频跑，而是让视频等字幕准备好。

> 宁可晚三秒，不要慢半句。

当前状态是**研究原型**，还不是可安装的浏览器扩展。受控点播原理链路已经跑通，当前只推进一个执行项：[M1：Bilibili 点播 MV3 最小纵切](https://github.com/woodfishhhh/zhundian-captions/issues/1)。

## 已有证据

| 验证项 | 当前结果 |
| --- | --- |
| 无字幕轨点播 | 独立领先音频、流式 ASR、中文翻译、延迟 A/V 和双语字幕端到端跑通 |
| 字幕同步 | 相对原始 PCM 声学起点的首次显示误差 P95 `16.7 ms` |
| 稳定性 | 4/4 cue 在计划展示前完成，已显示字幕改写 `0` 次 |
| 媒体时钟 | 600 秒、120 个 cue 的受控实验中 caption-clock 累计漂移 `0 ms` |
| Bilibili 点播能力 | 找到无平台字幕视频和独立 DASH 音频；Node/relay Range 请求成功 |
| Bilibili 直播原理 | 浏览器内 A/V 延迟和真实直播 ASR 覆盖层已验证；长期缓冲仍待加固 |

小样本实验不能视为生产质量保证。完整数据、限制和证据链接见[2026-08-03 产品核心验证报告](dev-docs/experiments/2026-08-03-product-core-validation.md)。

## 文档导航

面向使用者和产品判断：

- [产品定义](docs/product.md)
- [真同步与追直播](docs/sync-modes.md)
- [平台支持矩阵](docs/supported-sites.md)
- [隐私与数据处理](docs/privacy.md)
- [故障排查](docs/troubleshooting.md)

面向贡献者和维护者：

- [架构](dev-docs/architecture.md)
- [产品不变量](dev-docs/product-invariants.md)
- [测试与验收](dev-docs/testing.md)
- [Bilibili 平台适配](dev-docs/platform-adapters/bilibili.md)
- [架构决策记录](dev-docs/decisions/README.md)
- [功能提案流程](dev-docs/proposals/README.md)
- [贡献指南](CONTRIBUTING.md)
- [安全策略](SECURITY.md)

## 本地验证

要求 Node.js 22+。媒体探针还需要本机提供 `ffmpeg`、`ffprobe` 和 Chrome/Edge。

```powershell
git clone https://github.com/woodfishhhh/zhundian-captions.git
Set-Location zhundian-captions
npm ci
npm test
npm run docs:check
```

在线 ASR/翻译实验从环境变量读取凭据：

```powershell
$env:STEPFUN_API_KEY='<your-key>'
npm run probe:vod:true-sync
```

密钥不得写入代码、文档、扩展包、日志或实验产物。更多命令和验收口径见[测试与验收](dev-docs/testing.md)。

## 当前边界

- 第一版聚焦普通、非 DRM 的点播内容，优先 Bilibili。
- 真同步模式允许透明增加约 3-6 秒延迟，服务长尾时可以动态扩大。
- 暂不承诺系统级全局音频、任意网站、DRM、WebRTC 直播或实时配音。

## 开源协议

准点字幕是非营利导向的社区开源项目，不规划付费版或商业化后台。代码以 [GNU Affero General Public License v3.0](LICENSE)（SPDX：`AGPL-3.0-only`）发布。

AGPL-3.0 仍允许商业使用，但采用强 copyleft：分发修改版或衍生版时需要以相同协议提供完整对应源码；修改后的服务通过网络向用户提供功能时，也需要向这些用户提供源码。第三方不能拿走代码、闭源修改后再作为浏览器扩展或网络服务发布。

“准点字幕”名称与未来图标不随代码协议授权。修改版、商业服务和第三方商店版本不得冒充官方项目，具体见[商标与名称政策](TRADEMARKS.md)。如果目标是彻底禁止任何商业使用，那将不再属于 OSI 意义上的开源软件；本项目当前选择保留开源身份，用 AGPL 和品牌保护加强约束。
