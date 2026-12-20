# magpie-dtmaas-video

[Magpie](https://github.com/yetone/magpie) 供应商插件：把 **蚂蚁数科 DTMaaS（[maas.antdigital.com](https://maas.antdigital.com)）上的 MiniMax H3 视频生成**接入 Magpie 的 OpenAI 兼容 **Videos API**。

装好并用 DTMaaS API Key 登录后，`dtmaas-video/minimax-h3`（以及 `minimax-h3-fast`）会出现在 Magpie 的视频模型里，任何能访问 Magpie 网关的客户端或 Agent 都可以生成视频：

```bash
curl http://127.0.0.1:3425/v1/videos \
  -H 'Authorization: Bearer magpie' -H 'Content-Type: application/json' \
  -d '{"model":"dtmaas-video/minimax-h3","prompt":"雪枝上的喜鹊，电影感光线","seconds":"5","size":"1280x720"}'
```

- 供应商 id：`dtmaas-video` → 模型 id 形如 `dtmaas-video/minimax-h3`
- 网关：`POST /v1/videos` → `GET /v1/videos/{id}` → `GET /v1/videos/{id}/content`
- 上游：`POST https://maas-api.antdigital.com/v2/video_generation` → `GET /v2/query/video_generation/{task_id}`

英文 README（主文档）见 [README.md](README.md)。

## 为什么需要插件

Magpie 本身就能中转自定义供应商的视频模型，但要求供应商：① 在模型列表里给模型标 `"kind": "video"`；② 实现 OpenAI 的 Videos API（`POST /videos`、`GET /videos/{id}`、`GET /videos/{id}/content`）。

DTMaaS 两条都不满足：模型列表里没有 `kind` 字段，`/v1/videos` 返回 `404 path_not_allowed`；它真正的视频接口是 MiniMax 风格的异步接口（`/v2/video_generation` + `/v2/query/video_generation/{task_id}`）。

但 Magpie 允许**插件**的模型成为视频模型：插件模型只要声明自己产出视频（`modalities.output: ["video"]` 或 `capabilities.output.video: true`），Magpie 就会把三个 OpenAI 形状的请求交给插件自己的 `fetch`（见 Magpie `internal/gateway/video.go` 的 `customVideomakers` 与 `TestPluginMakesVideos`）。本插件正是利用这个钩子：把 H3 模型声明为视频模型，并在两种 API 之间做翻译。

## 安装

需要 Magpie **v0.1.1152 及以上**（插件视频模型支持于 2026-10-29 合入；已在 v0.1.6929 上验证）。

```bash
magpie plugin add github:appergb/magpie-dtmaas-video
```

或在 Magpie 窗口：**插件 → 发现 → 非官方插件 · GitHub**（仓库打了 `magpie-plugin` topic），也可打开 <https://usemagpie.ai/p/github/appergb/magpie-dtmaas-video>。

## 登录

用 **DTMaaS API Key**（`sk-…`）：[maas.antdigital.com](https://maas.antdigital.com) 控制台 → **API Key**。*Token Plan for Agent* 的 Key 已包含 `minimax-h3` 与 `minimax-h3-fast`。

```bash
magpie plugin login dtmaas-video api
```

或在窗口里：**供应商 → 蚂蚁数科 DTMaaS 视频 → DTMaaS API Key**，粘贴 Key。

确认 Magpie 已识别视频模型：

```bash
curl 'http://127.0.0.1:3425/v1/models?kind=video'
```

## 使用

```bash
BASE=http://127.0.0.1:3425/v1

# 1. 提交任务
JOB=$(curl -s $BASE/videos -H 'Authorization: Bearer magpie' -H 'Content-Type: application/json' \
  -d '{"model":"dtmaas-video/minimax-h3","prompt":"雪枝上的喜鹊，慢推镜头","seconds":"5","size":"1280x720"}')
ID=$(echo "$JOB" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')

# 2. 轮询（status: queued → in_progress → completed | failed）
curl -s $BASE/videos/$ID -H 'Authorization: Bearer magpie'

# 3. 下载
curl -s $BASE/videos/$ID/content -H 'Authorization: Bearer magpie' -o out.mp4
```

Agent 侧：Magpie 内置的 **Magpie Image** MCP 提供 `generate_image` / `generate_video` / `generation_result`。在 **设置 → 模型 → 图像（视频生成）** 里选上 `dtmaas-video/minimax-h3`，Agent 就能直接生成视频。

## 模型与参数

| 模型 | 分辨率 | 时长 | 宽高比 | 备注 |
|---|---|---|---|---|
| `minimax-h3` | `768P`（默认）、`480P`、`2K` | 4–15 秒，默认 5 | `16:9`（默认）、`4:3`、`1:1`、`3:4`、`9:16`、`21:9` | Token Plan for Agent；文生视频 / 首帧 / 首尾帧 / 参考图 |
| `minimax-h3-fast` | `768P`（默认）、`480P` | 4–15 秒，默认 5 | 同上 | Token Plan for Agent；DTMaaS **要求** `style`（`style1`、`style2`…），不传时插件默认发 `style1` |
| `minimax-h3-lite` / `-max` / `-highspeed` | 480P / 768P | 4–15 秒（max 为 5–15） | 同上 | 按量付费：Key 的模型列表里有就会显示，但可能还需要按量付费余额 |

插件会向 DTMaaS 拉取该 Key 的模型列表（`GET /v1/models`，失败回退 `/compatible-mode/v1/models`），**只**暴露其中的 MiniMax H3 视频模型；H3 图像模型（`minimax-h3-image*`）不在其列。Token Plan for Agent 的 Key 当前列出 `minimax-h3` 和 `minimax-h3-fast` 两个；`minimax-h3-lite`、`-max`、`-highspeed` 在 DTMaaS 价目表上属于按量付费模型，Key 的列表里有才会显示。列表是实时读取的，DTMaaS 给这个 Key 开放哪些，Magpie 里就出现哪些。Wan / HappyHorse / Kling 等其他 DTMaaS 视频族用的是 DashScope 风格接口，不在本插件范围内。

请求字段：

| 字段 | 说明 |
|---|---|
| `prompt` | 提示词 |
| `seconds` | 4–15（按模型范围截断），默认 5 |
| `size` | OpenAI 风格 `宽x高`，如 `1280x720`：自动映射到最近的分辨率（`1920x1080`→`2K`，`1280x720`→`768P`，`854x480`→`480P`）和宽高比 |
| `resolution` / `ratio` | 显式覆盖，如 `2K`、`9:16`、`adaptive` |
| `input_reference` | 首帧（`first_frame`）；带帧时视频按图片比例，不发送 `ratio` |
| `last_frame` | 尾帧（`last_frame`），与 `input_reference` 一起用即首尾帧模式 |
| `reference_images` | 最多 9 张参考图（`reference_image`），不能与首/尾帧同时使用 |
| `style` | `style1`、`style2`…，`minimax-h3-fast` 必填（默认 `style1`） |

## 限制

- 输入图片只支持首帧 / 尾帧 / 参考图（Magpie 网关只转发图片；DTMaaS 还支持参考视频和参考音频，但 Magpie 不传）。
- 不显示 Credits 余额（那是单独的 `magpie-maas` 插件的事）。
- 只支持 MiniMax H3 系列。

## 开发

```bash
node --test test.mjs        # 单元测试（全 mock，不联网）
node smoke-live.mjs         # 真机冒烟：需要 DTMAAS_API_KEY，会生成一条 5 秒视频（扣 Credits）
```

细节、插件契约与不变量见 [AGENTS.md](AGENTS.md)。

## 许可证

[MIT](LICENSE)
