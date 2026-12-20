# AGENTS.md

Guidance for coding agents (and humans) working on this repository. Read this before changing anything.

## What this repo is

A single-file [Magpie](https://github.com/yetone/magpie) **provider plugin** (`index.mjs`) that exposes **MiniMax H3 video generation on Ant Digital DTMaaS** (`maas-api.antdigital.com`) through Magpie's OpenAI-shaped Videos API (`POST /v1/videos`, `GET /v1/videos/{id}`, `GET /v1/videos/{id}/content`).

```
index.mjs         the whole plugin: hooks + translation + _internal test surface
test.mjs          node:test unit tests, all upstream calls mocked (no network)
smoke-live.mjs    opt-in live smoke test; needs DTMAAS_API_KEY and spends Credits
README.md         user docs (English, canonical)
README.zh.md      Chinese translation of the README
package.json      npm metadata for Magpie: `magpie` block (name/summary/icon), keywords
```

No runtime dependencies, no build step. Plain ESM, Node ≥ 18 globals (`fetch`, `Response`, `URL`, `Buffer`), also runs under Bun (Magpie's plugin host is Bun).

## Commands

```bash
node --test test.mjs            # unit tests (fast, offline) — must stay green
node smoke-live.mjs             # LIVE: needs DTMAAS_API_KEY env, creates one paid video
DTMAAS_URL=http://127.0.0.1:3425/v1 node smoke-live.mjs   # same, through a running Magpie gateway
```

Never hardcode, print, or commit API keys. `smoke-live.mjs` reads the key from the environment only.

## The Magpie plugin contract this repo relies on

Magpie loads plugins in a Bun host (`internal/plugin/host.js`). A plugin default-exports an async function returning hooks:

- `config(cfg)` — declares `cfg.provider[id] = { name, npm, api, models }`.
- `auth` — `{ provider, icon, maxConcurrency, methods, loader(getAuth) }`. `methods[0]` is `{ type: "api", label, placeholder }`; `magpie plugin login <provider> api` prompts for the key. `loader` returns `{ baseURL, apiKey, fetch }`.
- `provider.models(provider, ctx)` — returns the account's model map from `ctx.auth`. On failure set `Symbol.for("magpie.fellBack") = true` and `Symbol.for("magpie.fellBackWhy")` on the returned object and keep the previous list.

**How a plugin's model becomes a video model.** In `internal/gateway/video.go`:

1. `customVideomakersOf` → for a plugin provider (not Grok), a model is a video model iff its `OutputModalities` contains `"video"`.
2. The host derives `OutputModalities` from `modalities.output` (or `capabilities.output`) — see `kinds()` in `host.js`. That is why every model in `index.mjs` carries `modalities: { input: ["text", "image"], output: ["video"] }`.
3. `filmsOpenAI` is true when `len(customVideomakers(p)) > 0`, so start/poll/content go to `<OpenAIBase>/videos`, `/videos/{id}`, `/videos/{id}/content` **through the plugin's loader `fetch`** (via `pluginFetch` → `plugin.Fetch` → the `fetch` this plugin returns). `Provider.OpenAIBase()` for a plugin is `plugin://<id>/v1`, so the paths the `fetch` receives are `/v1/videos…`.
4. The start body is `remoteVideoBody`: `{model (bare id), prompt, seconds?, size?, input_reference? (data URL), last_frame?, reference_images?[]}` plus any extra fields the caller sent (`f.Extra`, e.g. `resolution`, `ratio`, `style`). Multipart form requests are parsed by Magpie into the same shape.
5. The start must answer `{id, object: "video", status, progress, model}`. Magpie wraps our `id` in its own id (`customVideoID`: `video_<provider>.<base64url(our id)>.<unix>.<keymark>`) and hands the decoded id back path-escaped on the poll/content GETs.
6. The poll answer must be an OpenAI video object **including `model`** (Magpie's `videoModelHeld` needs it to enforce gateway-key model holds). Statuses Magpie understands: `queued`, `in_progress`, `completed`, `failed` (+ `error: {code, message}`).
7. Content: return the bytes once complete; Magpie's `remoteVideoContent` passes `content-type` and the body through. Answering `409` before completion is what Magpie's own status→content flow expects.
8. Upstream failures: return a non-2xx status with an `{error: {message, type}}` body — Magpie shows the message. (Magpie's `sendWith` formats non-2xx as `<host>: <status> <text>: <message>`.)

Reference: `internal/gateway/video.go` (`customVideomakersOf`, `filmsOpenAI`, `remoteVideoBody`, `customVideoID`, `videosCreate`, `videosGet`, `videosContent`, `remoteVideoContent`), `internal/gateway/video_plugin_test.go` (`TestPluginMakesVideos`), `docs/subsystems/provider-plugins.md` (the "A plugin's model that says it gives video…" paragraph). Plugin video support landed 2026-10-29 (commit `f11bf27c`); the user's Magpie v0.1.6929 includes it.

The local `fetch` must also pass through anything that is not `/videos…` untouched (the provider's `api` is `https://maas-api.antdigital.com/v1`, and Magpie may route chat calls there).

## Invariants and pitfalls

- **Provider id is `dtmaas-video`, not `dtmaas`.** `dtmaas` belongs to the separate `magpie-maas` chat provider plugin; auth records and provider ids would collide.
- **Video models only.** Never add chat models or the H3 *image* models here. `isH3VideoModel()` matches `minimax-h3`, `minimax-h3-fast`, `minimax-h3-lite`, `minimax-h3-max`, `minimax-h3-highspeed` and explicitly excludes `minimax-h3-image*`. Other DTMaaS video families (Wan, HappyHorse, Kling, viggle-h3, …) use DashScope-style APIs and must not be listed — Magpie would send them to the OpenAI path and fail.
- **The vendor id must stay URL- and base64url-safe**: `h3_` + base64url(JSON `{t: task_id, m: model}`). It travels inside Magpie's own id and comes back path-escaped. `decodeVendorId` also accepts a bare `[A-Za-z0-9_-]+` task id.
- **`model` values sent upstream are bare DTMaaS ids** (`minimax-h3`), never the `dtmaas-video/` prefix — Magpie's `remoteVideoBody` uses the bare id and the plugin's fetch translates; strip a prefix defensively if it ever appears.
- **Request translation** (`buildVideoBody`) is the heart of the plugin. Keep it pure and covered by tests: `prompt` → `content[0] {type:"text"}`, `input_reference` → `role:"first_frame"`, `last_frame` → `role:"last_frame"`, `reference_images[]` → `role:"reference_image"` (≤ 9; cannot be combined with first/last frame), `seconds`/`duration` → `duration` clamped to the model's range, `size` → nearest `resolution` + `ratio` (no `ratio` when a frame is sent), explicit `resolution`/`ratio` win, `style`/`generate_audio`/`prompt_expansion_mode`/`extra` pass through.
- **`minimax-h3-fast` requires `style`** (DTMaaS 400: "param 'style' is required for MiniMax-H3-Fast"). The `H3_SPECS` entry has `required: { style: "style1" }`; keep it. `style` must match `style<positive integer>` (`style1`, `style2`, …).
- **DTMaaS `minimax-h3` also accepts `480P`** (its validation message lists `480P, 768P, 2K`) even though the market metadata lists only `768P, 2K`.
- **HTTP statuses passed to `new Response` must be 200–599** (`httpStatus()` guards this; an upstream `code: 0` would otherwise throw).
- **MiniMax-style errors can arrive as HTTP 200** with `base_resp.status_code != 0`; `miniMaxFailure()` turns those into 502 errors. Success bodies normally carry `base_resp: {status_code: 0}`.
- **Poll and content are stateless**: everything needed is in the id. Do not add in-memory caches keyed by task id (Magpie polls from the gateway process; the plugin host may restart between calls).
- **Content URL is pre-signed**: fetch it without `Authorization`/`User-Agent` from the API; stream `res.body` straight into the new `Response`.
- **`loader.fetch` gets the authorization header from Magpie**, but the plugin sets its own `Authorization: Bearer <auth.key>` on DTMaaS API calls from `getAuth()`.
- Do not log prompts, keys or response bodies.

## DTMaaS API facts (verified live, 2026-12-21)

Base: `https://maas-api.antdigital.com`. Auth: `Authorization: Bearer sk-…` (API key from the maas.antdigital.com console; Token Plan for Agent keys include `minimax-h3` and `minimax-h3-fast`).

| Call | Result |
|---|---|
| `POST /v2/video_generation` `{model, content:[{type:"text",text}, {type:"image_url",image_url:{url},role:"first_frame"\|"last_frame"\|"reference_image"}], duration, resolution, ratio, style?}` | `200 {"task_id":"<digits>","base_resp":{"status_code":0,…}}` |
| `GET /v2/query/video_generation/{task_id}` | `200 {"task":{"id":"476080235631135","model":"minimax-h3-fast","status":"succeeded","created_at":…,"updated_at":…,"content":{"url":"https://mediainf.cdn.minimax.cn/…mp4?auth_key=…"},"resolution":"768P","duration":5,"usage":{…},"ratio":"16:9","task_type":"generation","style":"style1"}}` |
| statuses seen | `queued` → `running` → `succeeded` (or `failed` with `error: {code, message}`) |
| `POST/GET /v1/videos…` | `404 {"error":{"message":"Path Not Allowed: /v1/videos",…}}` — DTMaaS has no OpenAI Videos API |
| `GET /v1/models?limit=100` (Anthropic-compatible, cursor `after_id`) / `GET /compatible-mode/v1/models` | model list; no `kind`/modality field, H3 image and video models are indistinguishable by metadata |
| `GET https://maas.antdigital.com/api/v1/model-service/public/page-list?page=1&pageSize=100` | public model market; `extInfo.supportedParametersDefaultValue` carries resolution/duration/ratio/mode options per model, `type: "VIDEO_GENERATE"` |
| validation errors | `400 {"type":"error","error":{"type":"bad_request_error","message":"invalid params, …"}}` (missing `content`, missing `duration`, bad `resolution`, bad/missing `style`, bad `duration`); `403 model_not_allowed` for models outside the key's plan; `429 rpm_limit_exceeded` when calling too fast |

Model specs (market metadata + validation messages): `minimax-h3` 768P/480P/2K, 4–15 s; `minimax-h3-fast` 768P/480P, 4–15 s, requires `style`; `minimax-h3-lite` 480P/768P 4–15 s; `minimax-h3-max` 480P/768P 5–15 s; `minimax-h3-highspeed` 480P/768P 4–15 s; ratios `16:9, 4:3, 1:1, 3:4, 9:16, 21:9`; default 768P, 5 s, 16:9; audio generation currently disabled.

## Testing policy

- `test.mjs` mocks the upstream by swapping `makeVideoFetch({ fetchImpl })` or `globalThis.fetch`; never call the real API from tests.
- Add a test for every changed translation rule and every new status mapping.
- `smoke-live.mjs` is the only thing that spends Credits. Run it only when a live check is explicitly wanted; one `minimax-h3-fast` 5 s 768P video took ~45 s and produced a ~5 MB MP4.
- When a live answer teaches you something new (a field, a status spelling, an error shape), update the normalisers, the table above and `test.mjs`.

## Publishing

- Repo: <https://github.com/appergb/magpie-dtmaas-video> (public, MIT). GitHub topic `magpie-plugin` makes it appear in Magpie's **Plugins → Discover → Unofficial plugins · GitHub**.
- `package.json` `magpie` block: `name` ≤ 80 bytes, `summary.{en,zh}` ≤ 300 bytes each, `icon` is a `data:image/svg+xml;base64,…` URI. Keywords include `magpie`, `magpie-plugin`, `opencode`, `opencode-plugin` so Magpie's plugin search finds it.
- Magpie installs GitHub plugins from the repository's current code — keep `index.mjs` committed. No build step, nothing to publish to npm (optional: `npm publish` and `magpie plugin add magpie-dtmaas-video`).
- Bump `VERSION` in `index.mjs` and `version` in `package.json` together; tag releases `vX.Y.Z`.
- Install link page: `https://usemagpie.ai/p/github/appergb/magpie-dtmaas-video`.
