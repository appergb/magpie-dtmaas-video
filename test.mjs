import test from "node:test"
import assert from "node:assert/strict"
import DtmaasVideoPlugin, { _internal as I } from "./index.mjs"

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const API = "https://maas-api.antdigital.com"

/** A tiny fake DTMaaS: records calls, dispatches on method + path. */
function fakeUpstream(handlers) {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    const url = String(input instanceof URL ? input.href : input)
    const method = String(init.method || "GET").toUpperCase()
    const u = new URL(url)
    const call = { url, method, path: u.pathname, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(call)
    const key = `${method} ${u.pathname}`
    const h = handlers[key] || handlers[`${method} *`]
    if (!h) return jsonResponse({ error: { message: `no fake handler for ${key}` } }, 404)
    return h(call)
  }
  return { calls, fetchImpl }
}

const loaderAuth = () => async () => ({ type: "api", key: "sk-test" })

// ---------------------------------------------------------------------------
// config / models
// ---------------------------------------------------------------------------

test("config declares the dtmaas-video provider with video models", async () => {
  const hooks = await DtmaasVideoPlugin({})
  const cfg = {}
  await hooks.config(cfg)
  const p = cfg.provider["dtmaas-video"]
  assert.ok(p, "provider declared")
  assert.equal(p.api, `${API}/v1`)
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  assert.equal(hooks.auth.provider, "dtmaas-video")
  assert.equal(hooks.provider.id, "dtmaas-video")
  for (const id of ["minimax-h3", "minimax-h3-fast"]) {
    assert.ok(p.models[id], `${id} listed`)
    assert.deepEqual(p.models[id].modalities.output, ["video"])
  }
  assert.equal(p.models["minimax-h3-image"], undefined)
})

test("isH3VideoModel picks the H3 video models and leaves the image ones out", () => {
  for (const id of ["minimax-h3", "minimax-h3-fast", "minimax-h3-lite", "minimax-h3-max", "minimax-h3-highspeed"]) {
    assert.equal(I.isH3VideoModel(id), true, id)
  }
  for (const id of ["minimax-h3-image", "minimax-h3-image-highspeed", "minimax-m4", "MiniMax-M2.5", "viggle-h3", ""]) {
    assert.equal(I.isH3VideoModel(id), false, id)
  }
})

test("provider.models reads the paginated /v1/models and maps only H3 video models", async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.Authorization })
    const u = new URL(String(url))
    if (!u.searchParams.get("after_id")) {
      return jsonResponse({
        data: [
          { type: "model", id: "minimax-h3", display_name: "MiniMax-H3" },
          { type: "model", id: "minimax-h3-image", display_name: "MiniMax-H3-Image" },
          { type: "model", id: "minimax-m4", display_name: "MiniMax-M4" },
        ],
        last_id: "minimax-m4",
        has_more: true,
      })
    }
    return jsonResponse({
      data: [{ type: "model", id: "minimax-h3-fast", display_name: "MiniMax-H3-Fast" }],
      last_id: "minimax-h3-fast",
      has_more: false,
    })
  }
  const list = await I.listModels("sk-test", fetchImpl)
  assert.equal(list.length, 4)
  const out = I.videoModelsFrom(list)
  assert.deepEqual(Object.keys(out).sort(), ["minimax-h3", "minimax-h3-fast"])
  assert.equal(out["minimax-h3"].name, "MiniMax-H3")
  assert.deepEqual(out["minimax-h3-fast"].modalities.output, ["video"])
  assert.equal(new URL(seen[0].url).searchParams.get("limit"), "100")
  assert.equal(seen[0].auth, "Bearer sk-test")
  assert.match(seen[1].url, /after_id=minimax-m4/)
})

test("listModels falls back to compatible-mode/v1/models when /v1/models fails", async () => {
  const seen = []
  const fetchImpl = async (url) => {
    seen.push(String(url))
    if (String(url).includes("/compatible-mode/")) {
      return jsonResponse({ object: "list", data: [{ id: "minimax-h3" }, { id: "qwen3.8-max" }] })
    }
    return jsonResponse({ error: { message: "nope" } }, 500)
  }
  const list = await I.listModels("sk-test", fetchImpl)
  assert.equal(seen.length, 2)
  assert.deepEqual(Object.keys(I.videoModelsFrom(list)), ["minimax-h3"])
})

test("provider.models marks magpie.fellBack and keeps the previous list when both lists fail", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ error: { message: "boom" } }, 500)
  try {
    const hooks = await DtmaasVideoPlugin({})
    const prev = { models: { "minimax-h3": I.modelEntry("minimax-h3") } }
    const out = await hooks.provider.models(prev, { auth: { type: "api", key: "sk-test" } })
    assert.equal(out[Symbol.for("magpie.fellBack")], true)
    assert.match(out[Symbol.for("magpie.fellBackWhy")], /DTMaaS model list failed/)
    assert.deepEqual(Object.keys(out).filter((k) => typeof k === "string"), ["minimax-h3"])
  } finally {
    globalThis.fetch = orig
  }
})

test("provider.models returns the default models when not signed in", async () => {
  const hooks = await DtmaasVideoPlugin({})
  const out = await hooks.provider.models({}, {})
  assert.ok(out["minimax-h3"] && out["minimax-h3-fast"])
})

// ---------------------------------------------------------------------------
// buildVideoBody
// ---------------------------------------------------------------------------

test("buildVideoBody: text-only defaults (duration 5, 768P, 16:9)", () => {
  const body = I.buildVideoBody("minimax-h3", { model: "minimax-h3", prompt: "a magpie on a wire" })
  assert.deepEqual(body, {
    model: "minimax-h3",
    content: [{ type: "text", text: "a magpie on a wire" }],
    duration: 5,
    resolution: "768P",
    ratio: "16:9",
  })
})

test("buildVideoBody: explicit resolution/ratio, and size → resolution/ratio", () => {
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", resolution: "2k", ratio: "9:16" }).resolution, "2K")
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", resolution: "2k", ratio: "9:16" }).ratio, "9:16")
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", size: "1920x1080" }).resolution, "2K")
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", size: "1920x1080" }).ratio, "16:9")
  const p720 = I.buildVideoBody("minimax-h3", { prompt: "x", size: "720x1280" })
  assert.equal(p720.resolution, "768P")
  assert.equal(p720.ratio, "9:16")
  // 2K is not an option of h3-fast: the nearest it makes is 768P
  assert.equal(I.buildVideoBody("minimax-h3-fast", { prompt: "x", size: "1920x1080" }).resolution, "768P")
  assert.equal(I.buildVideoBody("minimax-h3-fast", { prompt: "x", resolution: "480P" }).resolution, "480P")
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", resolution: "480P" }).resolution, "480P")
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", resolution: "1080P" }).resolution, "1080P") // unknown: the vendor says
})

test("buildVideoBody: minimax-h3-fast gets the style DTMaaS requires, unless the caller sets one", () => {
  assert.equal(I.buildVideoBody("minimax-h3-fast", { prompt: "x" }).style, "style1")
  assert.equal(I.buildVideoBody("minimax-h3-fast", { prompt: "x", style: "style2" }).style, "style2")
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x" }).style, undefined)
})

test("buildVideoBody: duration comes from seconds, clamped to the model's range", () => {
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", seconds: "9" }).duration, 9)
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", seconds: 2 }).duration, 4)
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", seconds: "99" }).duration, 15)
  assert.equal(I.buildVideoBody("minimax-h3-max", { prompt: "x", seconds: "4" }).duration, 5)
  assert.equal(I.buildVideoBody("minimax-h3", { prompt: "x", duration: 7 }).duration, 7)
})

test("buildVideoBody: first/last frame and reference images become content roles", () => {
  const first = "data:image/png;base64,AAA"
  const last = "data:image/png;base64,BBB"
  const framed = I.buildVideoBody("minimax-h3", { prompt: "x", input_reference: first, last_frame: last })
  assert.deepEqual(framed.content, [
    { type: "text", text: "x" },
    { type: "image_url", image_url: { url: first }, role: "first_frame" },
    { type: "image_url", image_url: { url: last }, role: "last_frame" },
  ])
  assert.equal(framed.ratio, undefined, "with a frame the video takes the image's shape")
  assert.equal(framed.resolution, "768P")

  const refs = I.buildVideoBody("minimax-h3", { prompt: "x", reference_images: [first, last] })
  assert.deepEqual(refs.content, [
    { type: "text", text: "x" },
    { type: "image_url", image_url: { url: first }, role: "reference_image" },
    { type: "image_url", image_url: { url: last }, role: "reference_image" },
  ])
  assert.equal(refs.ratio, undefined, "references alone need no ratio")

  assert.throws(() => I.buildVideoBody("minimax-h3", { prompt: "x", input_reference: first, reference_images: [last] }), I.BadRequest)
  const ten = Array.from({ length: 10 }, (_, i) => `data:image/png;base64,${i}`)
  assert.throws(() => I.buildVideoBody("minimax-h3", { prompt: "x", reference_images: ten }), I.BadRequest)
})

test("buildVideoBody: passes optional DTMaaS fields through and drops unrelated extras", () => {
  const body = I.buildVideoBody("minimax-h3", { prompt: "x", generate_audio: true, seed: 42, mode: "whatever" })
  assert.equal(body.generate_audio, true)
  assert.equal(body.seed, undefined)
  assert.equal(body.mode, undefined)
})

// ---------------------------------------------------------------------------
// vendor ids
// ---------------------------------------------------------------------------

test("encodeVendorId/decodeVendorId round-trips and stays URL/base64url safe", () => {
  const id = I.encodeVendorId("task-1234567890", "minimax-h3")
  assert.match(id, /^h3_[A-Za-z0-9_-]+$/)
  assert.deepEqual(I.decodeVendorId(id), { taskId: "task-1234567890", model: "minimax-h3" })
  // a bare task id is accepted too
  assert.deepEqual(I.decodeVendorId("task-abc_123"), { taskId: "task-abc_123", model: "" })
  assert.equal(I.decodeVendorId("not a valid id!"), null)
})

// ---------------------------------------------------------------------------
// the video fetch: create / poll / content
// ---------------------------------------------------------------------------

test("fetch: POST /v1/videos translates to /v2/video_generation and answers an OpenAI video object", async () => {
  const { calls, fetchImpl } = fakeUpstream({
    "POST /v2/video_generation": () => jsonResponse({ task_id: "t-001", base_resp: { status_code: 0, status_msg: "" } }),
  })
  const f = I.makeVideoFetch({ getAuth: loaderAuth(), fetchImpl })
  const res = await f(`${API}/v1/videos`, {
    method: "POST",
    headers: { authorization: "Bearer sk-test", "content-type": "application/json" },
    body: JSON.stringify({ model: "minimax-h3", prompt: "a magpie", seconds: "5", size: "1280x720" }),
  })
  assert.equal(res.status, 200)
  const obj = await res.json()
  assert.equal(obj.object, "video")
  assert.equal(obj.status, "queued")
  assert.equal(obj.model, "minimax-h3")
  assert.match(obj.id, /^h3_/)
  assert.deepEqual(I.decodeVendorId(obj.id), { taskId: "t-001", model: "minimax-h3" })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers.Authorization, "Bearer sk-test")
  assert.deepEqual(calls[0].body, {
    model: "minimax-h3",
    content: [{ type: "text", text: "a magpie" }],
    duration: 5,
    resolution: "768P",
    ratio: "16:9",
  })
})

test("fetch: GET /v1/videos/{id} maps DTMaaS task statuses to OpenAI statuses", async () => {
  const cases = [
    ["queued", "queued"],
    ["running", "in_progress"],
    ["succeeded", "completed"],
    ["failed", "failed"],
  ]
  for (const [upstreamStatus, want] of cases) {
    const { calls, fetchImpl } = fakeUpstream({
      "GET /v2/query/video_generation/t-1": () =>
        jsonResponse({
          task: {
            id: "t-1",
            model: "minimax-h3",
            status: upstreamStatus,
            duration: 5,
            content: upstreamStatus === "succeeded" ? { url: "https://cdn.example/v.mp4" } : undefined,
            error: upstreamStatus === "failed" ? { code: "1008", message: "insufficient balance" } : undefined,
          },
        }),
    })
    const f = I.makeVideoFetch({ getAuth: loaderAuth(), fetchImpl })
    const id = I.encodeVendorId("t-1", "minimax-h3")
    const res = await f(`${API}/v1/videos/${encodeURIComponent(id)}`, { method: "GET" })
    assert.equal(res.status, 200)
    const obj = await res.json()
    assert.equal(obj.status, want, upstreamStatus)
    assert.equal(obj.model, "minimax-h3")
    assert.equal(calls[0].headers.Authorization, "Bearer sk-test")
    if (want === "completed") assert.equal(obj.progress, 100)
    if (want === "failed") {
      assert.equal(obj.error.code, "1008")
      assert.match(obj.error.message, /insufficient balance/)
    }
  }
})

test("fetch: GET /v1/videos/{id}/content returns the MP4 bytes once the task has succeeded", async () => {
  const { calls, fetchImpl } = fakeUpstream({
    "GET /v2/query/video_generation/t-9": () =>
      jsonResponse({ task: { id: "t-9", model: "minimax-h3", status: "succeeded", content: { url: "https://cdn.example/v.mp4" } } }),
    "GET /cdn/v.mp4": () => new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200, headers: { "content-type": "video/mp4", "content-length": "8" } }),
  })
  // the fake upstream keys on pathname; point the content URL at a path it knows
  const handlers = {
    "GET /v2/query/video_generation/t-9": () =>
      jsonResponse({ task: { id: "t-9", model: "minimax-h3", status: "succeeded", content: { url: "https://cdn.example/cdn/v.mp4" } } }),
    "GET /cdn/v.mp4": () => new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200, headers: { "content-type": "video/mp4", "content-length": "8" } }),
  }
  const up = fakeUpstream(handlers)
  const f = I.makeVideoFetch({ getAuth: loaderAuth(), fetchImpl: up.fetchImpl })
  const id = I.encodeVendorId("t-9", "minimax-h3")
  const res = await f(`${API}/v1/videos/${encodeURIComponent(id)}/content`, { method: "GET" })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "video/mp4")
  const buf = new Uint8Array(await res.arrayBuffer())
  assert.deepEqual([...buf], [0, 0, 0, 24, 102, 116, 121, 112])
  assert.equal(up.calls.length, 2)
  assert.equal(up.calls[1].headers.Authorization, undefined, "no API key on the pre-signed content URL")
  void calls
  void fetchImpl
})

test("fetch: content before the video is ready answers 409", async () => {
  const { fetchImpl } = fakeUpstream({
    "GET /v2/query/video_generation/t-2": () => jsonResponse({ task: { id: "t-2", model: "minimax-h3", status: "running" } }),
  })
  const f = I.makeVideoFetch({ getAuth: loaderAuth(), fetchImpl })
  const res = await f(`${API}/v1/videos/${encodeURIComponent(I.encodeVendorId("t-2", "minimax-h3"))}/content`, { method: "GET" })
  assert.equal(res.status, 409)
  const obj = await res.json()
  assert.match(obj.error.message, /isn't ready/)
})

test("fetch: upstream errors are normalised to OpenAI-style error bodies", async () => {
  const { fetchImpl } = fakeUpstream({
    "POST /v2/video_generation": () => jsonResponse({ error: { message: "invalid api key", code: "invalid_api_key" } }, 401),
  })
  const f = I.makeVideoFetch({ getAuth: loaderAuth(), fetchImpl })
  const res = await f(`${API}/v1/videos`, { method: "POST", body: JSON.stringify({ model: "minimax-h3", prompt: "x" }) })
  assert.equal(res.status, 401)
  const obj = await res.json()
  assert.match(obj.error.message, /invalid api key/)
})

test("fetch: a 200 answer with base_resp.status_code ≠ 0 is an error, not a task", async () => {
  const { fetchImpl } = fakeUpstream({
    "POST /v2/video_generation": () => jsonResponse({ task_id: "", base_resp: { status_code: 1008, status_msg: "insufficient balance" } }),
  })
  const f = I.makeVideoFetch({ getAuth: loaderAuth(), fetchImpl })
  const res = await f(`${API}/v1/videos`, { method: "POST", body: JSON.stringify({ model: "minimax-h3", prompt: "x" }) })
  assert.equal(res.status, 502)
  const obj = await res.json()
  assert.match(obj.error.message, /insufficient balance/)
})

test("fetch: no sign-in answers 401; non-video URLs pass through untouched", async () => {
  const seen = []
  const fetchImpl = async (input) => {
    seen.push(String(input))
    return jsonResponse({ ok: true })
  }
  const anon = I.makeVideoFetch({ getAuth: async () => null, fetchImpl })
  const res = await anon(`${API}/v1/videos`, { method: "POST", body: "{}" })
  assert.equal(res.status, 401)

  const f = I.makeVideoFetch({ getAuth: loaderAuth(), fetchImpl })
  const passed = await f(`${API}/v1/chat/completions`, { method: "POST", body: "{}" })
  assert.equal(passed.status, 200)
  assert.deepEqual(seen, [`${API}/v1/chat/completions`])
})

test("fetch: invalid requests are turned away before the vendor is asked", async () => {
  const { calls, fetchImpl } = fakeUpstream({})
  const f = I.makeVideoFetch({ getAuth: loaderAuth(), fetchImpl })
  const res = await f(`${API}/v1/videos`, {
    method: "POST",
    body: JSON.stringify({ model: "minimax-h3", prompt: "x", input_reference: "data:image/png;base64,AA", reference_images: ["data:image/png;base64,BB"] }),
  })
  assert.equal(res.status, 400)
  assert.equal(calls.length, 0)
  const noModel = await f(`${API}/v1/videos`, { method: "POST", body: JSON.stringify({ prompt: "x" }) })
  assert.equal(noModel.status, 400)
  const badBody = await f(`${API}/v1/videos`, { method: "POST", body: "not json" })
  assert.equal(badBody.status, 400)
})
