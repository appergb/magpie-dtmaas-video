/**
 * magpie-dtmaas-video — Magpie provider plugin: MiniMax H3 video generation
 * on Ant Digital DTMaaS (maas.antdigital.com).
 *
 * How the two sides fit together:
 *
 *   Magpie gateway (OpenAI Videos API)              DTMaaS (MiniMax-style API)
 *   POST /v1/videos             ──translate──▶   POST {root}/v2/video_generation
 *   GET  /v1/videos/{id}        ──translate──▶   GET  {root}/v2/query/video_generation/{task_id}
 *   GET  /v1/videos/{id}/content ──download──▶   task.content.url (the MP4)
 *
 * Magpie treats a plugin's model as a video model only when the model says it
 * gives video (`modalities.output: ["video"]`, or `capabilities.output.video`).
 * It then sends the three OpenAI-shaped video calls above through the `fetch`
 * returned by this plugin's auth loader — see magpie's internal/gateway/video.go
 * (`customVideomakers`, `filmsOpenAI`, `remoteVideoBody`) and
 * `TestPluginMakesVideos` in video_plugin_test.go.
 *
 * DTMaaS does not implement OpenAI's /v1/videos (it answers 404 path_not_allowed)
 * and its /models carries no "kind" field, so this translation layer is what
 * makes MiniMax H3 usable from Magpie at all.
 *
 * Provider id: dtmaas-video  →  model ids look like `dtmaas-video/minimax-h3`.
 */

import { Buffer } from "node:buffer"

const PROVIDER = "dtmaas-video"
const API_ROOT = "https://maas-api.antdigital.com"
const API_BASE = `${API_ROOT}/v1`
const MODELS_URL = `${API_BASE}/models`
const COMPAT_MODELS_URL = `${API_ROOT}/compatible-mode/v1/models`
const VERSION = "0.1.0"
const UA = `magpie-dtmaas-video/${VERSION}`
const TIMEOUT_MS = 30000

const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMxZjJhNDQiLz48cmVjdCB4PSIxMCIgeT0iMTgiIHdpZHRoPSIzMCIgaGVpZ2h0PSIyOCIgcng9IjUiIGZpbGw9IiMzYjgyZjYiLz48cGF0aCBkPSJNMjYgMjUuNXYxM2wxMS02LjV6IiBmaWxsPSIjZmZmIi8+PHJlY3QgeD0iNDQiIHk9IjIwIiB3aWR0aD0iMTAiIGhlaWdodD0iNiIgcng9IjIiIGZpbGw9IiM2MGE1ZmEiLz48cmVjdCB4PSI0NCIgeT0iMzAiIHdpZHRoPSIxMCIgaGVpZ2h0PSI2IiByeD0iMiIgZmlsbD0iIzYwYTVmYSIvPjxyZWN0IHg9IjQ0IiB5PSI0MCIgd2lkdGg9IjEwIiBoZWlnaHQ9IjYiIHJ4PSIyIiBmaWxsPSIjNjBhNWZhIi8+PC9zdmc+"

// ---------------------------------------------------------------------------
// Model specs
//
// Taken from DTMaaS's public model market metadata
// (https://maas.antdigital.com/api/v1/model-service/public/page-list →
// extInfo.supportedParametersDefaultValue) for every MiniMax H3 video model on
// the platform. The Token Plan for Agent covers minimax-h3 and minimax-h3-fast;
// the other three are pay-as-you-go models that appear only if the API key's
// model list includes them.
// ---------------------------------------------------------------------------

/** Aspect ratios every H3 video model accepts, in DTMaaS's order. */
const RATIOS = ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"]

/**
 * @typedef {{ name: string, resolutions: string[], minSeconds: number,
 *             maxSeconds: number, defaultSeconds: number }} H3Spec
 */

/** @type {Record<string, H3Spec>} */
const H3_SPECS = {
  "minimax-h3": {
    name: "MiniMax H3",
    // DTMaaS's validation error names 480P, 768P and 2K as supported; 768P is the default.
    resolutions: ["768P", "480P", "2K"],
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
  },
  "minimax-h3-fast": {
    name: "MiniMax H3 Fast",
    // DTMaaS requires `style` for this model ("style" + a positive integer);
    // style1 is the value its own example sends.
    resolutions: ["768P", "480P"],
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
    required: { style: "style1" },
  },
  "minimax-h3-lite": {
    name: "MiniMax H3 Lite",
    resolutions: ["480P", "768P"],
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
  },
  "minimax-h3-max": {
    name: "MiniMax H3 Max",
    resolutions: ["480P", "768P"],
    minSeconds: 5,
    maxSeconds: 15,
    defaultSeconds: 5,
  },
  "minimax-h3-highspeed": {
    name: "MiniMax H3 Highspeed",
    resolutions: ["480P", "768P"],
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
  },
}

/** Unknown future H3 video models fall back to MiniMax H3's limits. */
const DEFAULT_SPEC = H3_SPECS["minimax-h3"]

/** Optional request fields passed through to DTMaaS as they came. */
const PASSTHROUGH_FIELDS = ["style", "generate_audio", "prompt_expansion_mode", "extra"]

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

class BadRequest extends Error {}

function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v)
  return undefined
}

/** A Response's status must be 200–599; an upstream oddity (like a 0) becomes 502. */
function httpStatus(status) {
  const n = Number(status)
  return Number.isInteger(n) && n >= 200 && n <= 599 ? n : 502
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status: httpStatus(status),
    headers: { "content-type": "application/json" },
  })
}

function jsonError(status, message) {
  return jsonResponse({ error: { message: String(message || "request failed"), type: "dtmaas_error" } }, status)
}

function upstreamHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": UA,
  }
}

async function readJson(res) {
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { text, json }
}

function bearerHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": UA,
  }
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/** Whether id is one of DTMaaS's MiniMax H3 video models (not the H3 image models). */
function isH3VideoModel(id) {
  const s = String(id || "").toLowerCase()
  return /^minimax-h3(?:-|$)/.test(s) && !s.includes("image")
}

/** @returns {H3Spec} */
function specOf(model) {
  return H3_SPECS[model] || DEFAULT_SPEC
}

/** One model as Magpie's plugin model object: a video model, and nothing else. */
function modelEntry(id, displayName) {
  const spec = specOf(id)
  return {
    id,
    name: displayName || spec.name || id,
    modalities: { input: ["text", "image"], output: ["video"] },
    limit: { context: 0, output: 0 },
  }
}

/** The models the provider shows before an account is signed in. */
function defaultModels() {
  const out = {}
  for (const id of Object.keys(H3_SPECS)) out[id] = modelEntry(id)
  return out
}

/**
 * The account's H3 video models from DTMaaS's model list.
 * Prefers the Anthropic-compatible /v1/models (cursor paginated, limit ≤ 100);
 * falls back to the OpenAI-compatible /compatible-mode/v1/models.
 */
async function listModels(apiKey, fetchImpl = globalThis.fetch) {
  let firstError
  try {
    const out = []
    let afterId = ""
    for (let page = 0; page < 100; page++) {
      const u = new URL(MODELS_URL)
      u.searchParams.set("limit", "100")
      if (afterId) u.searchParams.set("after_id", afterId)
      const res = await fetchImpl(u, { headers: bearerHeaders(apiKey), signal: AbortSignal.timeout(TIMEOUT_MS) })
      const { text, json } = await readJson(res)
      if (!res.ok) {
        const msg = json?.error?.message || json?.message || text.slice(0, 200)
        throw new Error(`DTMaaS /v1/models HTTP ${res.status}: ${msg}`)
      }
      if (!json || !Array.isArray(json.data)) throw new Error("DTMaaS /v1/models returned an unexpected shape")
      out.push(...json.data)
      if (!json.has_more || !json.last_id || json.last_id === afterId) break
      afterId = json.last_id
    }
    if (out.length) return out
  } catch (err) {
    firstError = err
  }
  try {
    const res = await fetchImpl(COMPAT_MODELS_URL, { headers: bearerHeaders(apiKey), signal: AbortSignal.timeout(TIMEOUT_MS) })
    const { text, json } = await readJson(res)
    if (!res.ok) {
      const msg = json?.error?.message || json?.message || text.slice(0, 200)
      throw new Error(`DTMaaS compatible-mode/v1/models HTTP ${res.status}: ${msg}`)
    }
    if (!json || !Array.isArray(json.data)) throw new Error("DTMaaS compatible-mode/v1/models returned an unexpected shape")
    return json.data
  } catch (err) {
    throw firstError || err
  }
}

/** Turn the account's model list into the provider's models map (H3 video models only). */
function videoModelsFrom(list) {
  const out = {}
  for (const m of list || []) {
    const id = m && m.id != null ? String(m.id) : ""
    if (!isH3VideoModel(id)) continue
    out[id] = modelEntry(id, m.display_name || m.name)
  }
  return out
}

// ---------------------------------------------------------------------------
// OpenAI video id  ⇄  DTMaaS task id
//
// Magpie wraps whatever `id` the plugin returns from POST /videos in its own
// video id (base64url inside) and hands it back path-escaped on the poll and
// content GETs. The id must therefore be URL- and base64url-safe: we carry the
// task id and the model as base64url JSON behind an "h3_" prefix.
// ---------------------------------------------------------------------------

function encodeVendorId(taskId, model) {
  const payload = JSON.stringify({ t: String(taskId), m: String(model || "") })
  return "h3_" + Buffer.from(payload, "utf8").toString("base64url")
}

/** @returns {{taskId: string, model: string} | null} */
function decodeVendorId(id) {
  const s = String(id || "")
  if (s.startsWith("h3_")) {
    try {
      const obj = JSON.parse(Buffer.from(s.slice(3), "base64url").toString("utf8"))
      if (obj && typeof obj.t === "string" && obj.t) {
        return { taskId: obj.t, model: typeof obj.m === "string" ? obj.m : "" }
      }
    } catch {
      /* fall through */
    }
  }
  // A bare vendor task id (hand-written, or from an older version).
  if (/^[A-Za-z0-9_-]+$/.test(s)) return { taskId: s, model: "" }
  return null
}

// ---------------------------------------------------------------------------
// Request translation: OpenAI Videos body → DTMaaS /v2/video_generation body
// ---------------------------------------------------------------------------

function asDataUrl(v) {
  if (typeof v === "string") return v
  if (v && typeof v === "object" && typeof v.url === "string") return v.url
  return ""
}

/** "1280x720" / "1920x1080" / "854x480" → the H3 resolution it asks for. */
function resolutionFromSize(size) {
  const m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(String(size || "").trim())
  if (!m) return ""
  const short = Math.min(Number(m[1]), Number(m[2]))
  if (!(short > 0)) return ""
  if (short >= 1000) return "2K" // 1080p and up
  if (short >= 640) return "768P" // 720p
  if (short <= 540) return "480P" // 480p
  return ""
}

/** The nearest of RATIOS to "16:9" / "16x9" / "1280x720"; "" when it isn't a ratio. */
function nearestRatio(value) {
  const m = /^(\d+(?:\.\d+)?)\s*[:x×*]\s*(\d+(?:\.\d+)?)$/i.exec(String(value || "").trim())
  if (!m) return ""
  const a = Number(m[1])
  const b = Number(m[2])
  if (!(a > 0 && b > 0)) return ""
  const want = Math.log(a / b)
  let best = ""
  let bestD = Infinity
  for (const r of RATIOS) {
    const [x, y] = r.split(":").map(Number)
    const d = Math.abs(Math.log(x / y) - want)
    if (d < bestD) {
      bestD = d
      best = r
    }
  }
  return best
}

function pickResolution(spec, input) {
  const asked = typeof input.resolution === "string" ? input.resolution.trim() : ""
  if (asked) {
    const hit = spec.resolutions.find((r) => r.toLowerCase() === asked.toLowerCase())
    return hit || asked.toUpperCase() // what the model can't make, the vendor says
  }
  const want = resolutionFromSize(input.size)
  if (want) {
    const hit = spec.resolutions.find((r) => r.toUpperCase() === want)
    if (hit) return hit
    if (want === "2K" || want === "480P") {
      // the nearest it makes: 768P
      const near = spec.resolutions.find((r) => r.toUpperCase() === "768P")
      if (near) return near
    }
  }
  return spec.resolutions[0] || spec.defaultResolution || "768P"
}

function pickRatio(input) {
  const asked = typeof input.ratio === "string" ? input.ratio.trim() : ""
  if (asked) {
    if (/^adaptive$/i.test(asked)) return "adaptive"
    return nearestRatio(asked) || asked
  }
  const size = typeof input.size === "string" ? input.size.trim() : ""
  if (!size) return ""
  if (/^adaptive$/i.test(size)) return "adaptive"
  return nearestRatio(size)
}

/**
 * Translate an OpenAI-shaped videos request body (as Magpie's remoteVideoBody
 * builds it) into DTMaaS's MiniMax-style /v2/video_generation body.
 *
 * @param {string} model  bare DTMaaS model id, e.g. "minimax-h3"
 * @param {Record<string, any>} input  parsed request body
 */
function buildVideoBody(model, input) {
  const spec = specOf(model)
  const prompt = typeof input.prompt === "string" ? input.prompt : ""

  const frames = []
  const first = asDataUrl(input.input_reference)
  if (first) frames.push({ url: first, role: "first_frame" })
  const last = asDataUrl(input.last_frame)
  if (last) frames.push({ url: last, role: "last_frame" })

  const refs = (Array.isArray(input.reference_images) ? input.reference_images : [])
    .map(asDataUrl)
    .filter(Boolean)

  if (frames.length && refs.length) {
    throw new BadRequest(
      "MiniMax H3 makes a video from a first/last frame, or from reference images, not both: send one or the other",
    )
  }
  if (refs.length > 9) {
    throw new BadRequest(`MiniMax H3 takes at most 9 reference images, not ${refs.length}`)
  }

  const content = []
  if (prompt.trim()) content.push({ type: "text", text: prompt })
  for (const f of frames) content.push({ type: "image_url", image_url: { url: f.url }, role: f.role })
  for (const url of refs) content.push({ type: "image_url", image_url: { url }, role: "reference_image" })
  if (!content.length) {
    throw new BadRequest("say what to film in prompt (or send a first frame / reference images)")
  }

  // length in whole seconds, the model's default unless asked, within its range
  let seconds = num(input.seconds) ?? num(input.duration) ?? spec.defaultSeconds
  seconds = Math.round(seconds)
  seconds = Math.min(Math.max(seconds, spec.minSeconds), spec.maxSeconds)

  const req = {
    model,
    content,
    duration: seconds,
    resolution: pickResolution(spec, input),
  }

  // With a frame the video takes the image's shape; text alone needs a ratio.
  if (!frames.length) {
    let ratio = pickRatio(input)
    if (!ratio && (refs.length === 0 || model === "minimax-h3-lite")) ratio = "16:9"
    if (ratio) req.ratio = ratio
  }

  // Optional DTMaaS fields the caller set, passed on as they came.
  for (const k of PASSTHROUGH_FIELDS) {
    if (input[k] !== undefined && input[k] !== null && input[k] !== "") req[k] = input[k]
  }

  // Fields DTMaaS insists on for this model (minimax-h3-fast: style).
  for (const [k, v] of Object.entries(spec.required || {})) {
    if (req[k] === undefined) req[k] = v
  }

  return req
}

// ---------------------------------------------------------------------------
// Response translation: DTMaaS task → OpenAI video object
// ---------------------------------------------------------------------------

function pickTaskId(json) {
  if (!json || typeof json !== "object") return ""
  const cand =
    json.task_id ??
    json.taskId ??
    json.data?.task_id ??
    json.data?.taskId ??
    json.task?.task_id ??
    json.task?.id ??
    json.id
  return cand == null ? "" : String(cand)
}

function pickTask(json) {
  if (!json || typeof json !== "object") return null
  if (json.task && typeof json.task === "object" && (json.task.status != null || json.task.state != null || json.task.id != null)) {
    return json.task
  }
  if (json.data && typeof json.data === "object") {
    if (json.data.task && typeof json.data.task === "object") return json.data.task
    if (json.data.status != null || json.data.state != null || json.data.id != null) return json.data
  }
  if (json.status != null || json.state != null) return json
  return null
}

function taskStatusOf(task) {
  return String(task?.status ?? task?.state ?? task?.task_status ?? "").trim().toLowerCase()
}

/** DTMaaS / MiniMax task status → OpenAI video status. */
function mapTaskStatus(raw) {
  switch (String(raw || "").trim().toLowerCase()) {
    case "queued":
    case "pending":
    case "preparing":
    case "waiting":
    case "created":
    case "submitted":
      return "queued"
    case "running":
    case "processing":
    case "in_progress":
    case "in-progress":
    case "generating":
      return "in_progress"
    case "succeeded":
    case "success":
    case "completed":
    case "complete":
    case "done":
    case "finished":
      return "completed"
    case "failed":
    case "fail":
    case "error":
    case "expired":
    case "cancelled":
    case "canceled":
    case "timeout":
    case "timed_out":
      return "failed"
    default:
      return raw ? "in_progress" : "queued"
  }
}

function contentUrlOf(task) {
  const cand =
    task?.content?.url ??
    task?.content?.video_url ??
    task?.content?.videoUrl ??
    task?.video_url ??
    task?.videoUrl ??
    task?.output?.url ??
    task?.result?.url ??
    task?.file_url ??
    task?.url
  return typeof cand === "string" ? cand : ""
}

function taskErrorOf(task) {
  const e = task?.error
  let code = ""
  let message = ""
  if (e && typeof e === "object") {
    code = e.code != null ? String(e.code) : ""
    message = e.message != null ? String(e.message) : ""
  } else if (typeof e === "string") {
    message = e
  }
  if (!message) message = String(task?.error_message ?? task?.errorMessage ?? task?.fail_reason ?? task?.message ?? "")
  if (!code && task?.error_code != null) code = String(task.error_code)
  return { code, message: message || "the video failed" }
}

function taskModelOf(task) {
  const m = task?.model ?? task?.model_id ?? task?.modelId
  return typeof m === "string" ? m : ""
}

/** MiniMax answers HTTP 200 with base_resp.status_code ≠ 0 for some failures. */
function miniMaxFailure(json) {
  const br = json && typeof json === "object" ? json.base_resp : null
  if (!br || typeof br !== "object" || br.status_code == null) return null
  const code = Number(br.status_code)
  if (!Number.isFinite(code) || code === 0) return null
  return { code: String(br.status_code), message: String(br.status_msg || br.status_message || `MiniMax error ${br.status_code}`) }
}

function upstreamErrorText(json, text, status) {
  const said =
    json?.error?.message ||
    json?.error?.msg ||
    (typeof json?.error === "string" ? json.error : "") ||
    json?.base_resp?.status_msg ||
    json?.message ||
    json?.msg ||
    ""
  const code = json?.error?.code || json?.base_resp?.status_code || json?.code || ""
  const detail = String(said || text || "").trim().slice(0, 300)
  if (detail && code !== "" && code != null && !String(detail).includes(String(code))) {
    return `${detail} (${code})`
  }
  return detail || `DTMaaS HTTP ${status}`
}

// ---------------------------------------------------------------------------
// The custom fetch: OpenAI-shaped videos API → DTMaaS
// ---------------------------------------------------------------------------

function bodyText(body) {
  if (typeof body === "string") return body
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString("utf8")
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8")
  return ""
}

/**
 * Build the `fetch` a plugin's auth loader returns. Magpie calls it for every
 * request to this provider's base URL; the three video routes are translated
 * to DTMaaS and everything else is passed through untouched.
 */
function makeVideoFetch({ getAuth, apiRoot = API_ROOT, fetchImpl } = {}) {
  const doFetch = (...args) => (fetchImpl || globalThis.fetch)(...args)

  async function apiKey() {
    const auth = typeof getAuth === "function" ? await getAuth() : null
    return auth && auth.type === "api" && auth.key ? String(auth.key) : ""
  }

  async function queryTask(taskId, key, signal) {
    const res = await doFetch(`${apiRoot}/v2/query/video_generation/${encodeURIComponent(taskId)}`, {
      method: "GET",
      headers: upstreamHeaders(key),
      signal,
    })
    const { text, json } = await readJson(res)
    if (!res.ok) return { error: jsonError(res.status, upstreamErrorText(json, text, res.status)) }
    const failed = miniMaxFailure(json)
    if (failed) return { error: jsonError(502, `${failed.message} (${failed.code})`) }
    const task = pickTask(json)
    if (!task) return { error: jsonError(502, `DTMaaS's answer isn't a video task: ${text.slice(0, 200)}`) }
    return { task }
  }

  async function createVideo(body, key, signal) {
    const model = String(body.model || "").trim()
    if (!model) return jsonError(400, "say which model makes the video (e.g. dtmaas-video/minimax-h3)")
    let upstream
    try {
      upstream = buildVideoBody(model, body)
    } catch (err) {
      if (err instanceof BadRequest) return jsonError(400, err.message)
      throw err
    }
    const res = await doFetch(`${apiRoot}/v2/video_generation`, {
      method: "POST",
      headers: upstreamHeaders(key),
      body: JSON.stringify(upstream),
      signal,
    })
    const { text, json } = await readJson(res)
    if (!res.ok) return jsonError(res.status, upstreamErrorText(json, text, res.status))
    const failed = miniMaxFailure(json)
    if (failed) return jsonError(502, `${failed.message} (${failed.code})`)
    const taskId = pickTaskId(json)
    if (!taskId) return jsonError(502, `DTMaaS started no video: its answer had no task_id (${text.slice(0, 200)})`)
    return jsonResponse({
      id: encodeVendorId(taskId, model),
      object: "video",
      status: "queued",
      progress: 0,
      created_at: Math.floor(Date.now() / 1000),
      model,
    }, 200)
  }

  async function pollVideo(vendorId, key, signal) {
    const decoded = decodeVendorId(vendorId)
    if (!decoded) return jsonError(400, `not a video id this plugin made: ${vendorId}`)
    const { task, error } = await queryTask(decoded.taskId, key, signal)
    if (error) return error
    const status = mapTaskStatus(taskStatusOf(task))
    const model = taskModelOf(task) || decoded.model || ""
    const out = { id: vendorId, object: "video", status, progress: 0, model }
    const said = num(task.progress)
    if (said !== undefined) out.progress = Math.max(0, Math.min(100, Math.round(said)))
    else if (status === "completed") out.progress = 100
    else if (status === "in_progress") out.progress = 50
    const secs = num(task.duration)
    if (secs !== undefined) out.seconds = String(secs)
    if (status === "failed") {
      const e = taskErrorOf(task)
      out.error = { code: e.code || "failed", message: e.message }
    }
    return jsonResponse(out, 200)
  }

  async function contentVideo(vendorId, key, signal) {
    const decoded = decodeVendorId(vendorId)
    if (!decoded) return jsonError(400, `not a video id this plugin made: ${vendorId}`)
    const { task, error } = await queryTask(decoded.taskId, key, signal)
    if (error) return error
    const status = mapTaskStatus(taskStatusOf(task))
    if (status === "failed") {
      const e = taskErrorOf(task)
      return jsonError(409, `the video failed: ${e.message}${e.code ? ` (${e.code})` : ""}`)
    }
    if (status !== "completed") {
      return jsonError(409, `the video isn't ready: it is ${status}`)
    }
    const url = contentUrlOf(task)
    if (!url) return jsonError(502, "DTMaaS finished the video but gave no URL for it")
    // The content URL is usually a pre-signed object-storage URL: no API key on it.
    const res = await doFetch(url, { signal })
    if (!res.ok) return jsonError(502, `the video couldn't be fetched: HTTP ${res.status}`)
    const headers = { "content-type": res.headers.get("content-type") || "video/mp4" }
    const len = res.headers.get("content-length")
    if (len) headers["content-length"] = len
    return new Response(res.body, { status: 200, headers })
  }

  return async function fetchVideo(input, init = {}) {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
    let u
    try {
      u = new URL(String(rawUrl))
    } catch {
      return doFetch(input, init)
    }
    const pathname = u.pathname.replace(/\/+$/, "")
    const m = /\/videos(?:\/([^/]+))?(?:\/(content))?$/.exec(pathname)
    if (!m) return doFetch(input, init) // not a video call: as it came

    const key = await apiKey()
    if (!key) return jsonError(401, "not signed in to DTMaaS: add a DTMaaS API key to this provider")

    const method = String(init.method || "GET").toUpperCase()
    const signal = init.signal

    if (!m[1]) {
      if (method !== "POST") return jsonError(405, `${method} isn't supported on the videos collection`)
      let body = {}
      try {
        body = JSON.parse(bodyText(init.body) || "{}")
      } catch {
        return jsonError(400, "the request body isn't JSON")
      }
      return createVideo(body, key, signal)
    }

    const vendorId = decodeURIComponent(m[1])
    if (m[2] === "content") {
      if (method !== "GET") return jsonError(405, `${method} isn't supported on a video's content`)
      return contentVideo(vendorId, key, signal)
    }
    if (method !== "GET") return jsonError(405, `${method} isn't supported on a video`)
    return pollVideo(vendorId, key, signal)
  }
}

// ---------------------------------------------------------------------------
// The plugin
// ---------------------------------------------------------------------------

export default async function DtmaasVideoPlugin(_input, _options) {
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "蚂蚁数科 DTMaaS 视频",
        npm: "@ai-sdk/openai-compatible",
        api: API_BASE,
        models: defaultModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      methods: [
        {
          type: "api",
          label: "DTMaaS API Key",
          placeholder: "sk-... (maas.antdigital.com console › API Key)",
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        return {
          baseURL: API_BASE,
          apiKey: auth.key,
          fetch: makeVideoFetch({ getAuth }),
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx = {}) {
        const auth = ctx?.auth
        if (auth?.type !== "api" || !auth.key) return provider?.models || defaultModels()
        try {
          const list = await listModels(auth.key)
          const out = videoModelsFrom(list)
          if (Object.keys(out).length) return out
          return provider?.models || {}
        } catch (err) {
          const fallback = Object.assign({}, provider?.models || {})
          fallback[Symbol.for("magpie.fellBack")] = true
          fallback[Symbol.for("magpie.fellBackWhy")] = `DTMaaS model list failed: ${err.message}`
          return fallback
        }
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  API_ROOT,
  API_BASE,
  VERSION,
  H3_SPECS,
  RATIOS,
  PASSTHROUGH_FIELDS,
  isH3VideoModel,
  specOf,
  modelEntry,
  defaultModels,
  listModels,
  videoModelsFrom,
  encodeVendorId,
  decodeVendorId,
  buildVideoBody,
  pickTaskId,
  pickTask,
  mapTaskStatus,
  taskStatusOf,
  contentUrlOf,
  taskErrorOf,
  taskModelOf,
  miniMaxFailure,
  upstreamErrorText,
  httpStatus,
  resolutionFromSize,
  nearestRatio,
  pickResolution,
  pickRatio,
  makeVideoFetch,
  BadRequest,
}
