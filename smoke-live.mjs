#!/usr/bin/env node
/**
 * smoke-live.mjs — opt-in live smoke test against DTMaaS (costs Credits).
 *
 *   DTMAAS_API_KEY=sk-... node smoke-live.mjs            # one 5s 768P minimax-h3-fast video
 *   DTMAAS_API_KEY=sk-... DTMAAS_MODEL=minimax-h3 node smoke-live.mjs
 *   DTMAAS_API_KEY=sk-... DTMAAS_URL=http://127.0.0.1:3425/v1 node smoke-live.mjs
 *
 * Without DTMAAS_URL this drives the plugin's own fetch directly (no Magpie
 * needed). With DTMAAS_URL it goes through a running Magpie gateway instead,
 * which needs the plugin installed and signed in there.
 *
 * The API key is read from the environment only and never printed.
 */

import { writeFileSync } from "node:fs"
import { _internal as I } from "./index.mjs"

const key = process.env.DTMAAS_API_KEY || ""
if (!key) {
  console.error("Set DTMAAS_API_KEY (and optionally DTMAAS_MODEL, DTMAAS_URL). This makes a real, paid video.")
  process.exit(2)
}

const model = process.env.DTMAAS_MODEL || "minimax-h3-fast"
const prompt = process.env.DTMAAS_PROMPT || "A magpie perched on a snowy branch, a slow camera push-in, cinematic light"
const gateway = process.env.DTMAAS_URL || ""
const out = process.env.DTMAAS_OUT || "out.mp4"

const fetchVideo = I.makeVideoFetch({ getAuth: async () => ({ type: "api", key }) })

/** Magpie's gateway routes: POST /videos, GET /videos/{id}, GET /videos/{id}/content. */
async function call(method, path, body) {
  const headers = { authorization: "Bearer magpie-dtmaas-video-smoke", "content-type": "application/json" }
  if (gateway) {
    const url = `${gateway.replace(/\/+$/, "")}/videos${path}`
    return fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined })
  }
  // Direct: the same paths under the plugin's base, through the plugin's fetch.
  return fetchVideo(`${I.API_BASE}/videos${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
}

const start = Date.now()
console.log(`model: ${model}${gateway ? ` via ${gateway}` : " (direct, via the plugin's fetch)"}`)

const created = await call("POST", "", { model: gateway ? `${I.PROVIDER}/${model}` : model, prompt, seconds: "5", size: "1280x720" })
const createdText = await created.text()
if (!created.ok) {
  console.error(`start failed: HTTP ${created.status}\n${createdText}`)
  process.exit(1)
}
const job = JSON.parse(createdText)
console.log(`started: id=${job.id} status=${job.status} model=${job.model}`)

let task
for (let i = 0; i < 240; i++) {
  await new Promise((r) => setTimeout(r, 5000))
  const res = await call("GET", `/${encodeURIComponent(job.id)}`)
  const text = await res.text()
  if (!res.ok) {
    console.error(`poll failed: HTTP ${res.status}\n${text}`)
    process.exit(1)
  }
  task = JSON.parse(text)
  console.log(`[${Math.round((Date.now() - start) / 1000)}s] status=${task.status}${task.error ? ` error=${JSON.stringify(task.error)}` : ""}`)
  if (task.status === "completed" || task.status === "failed") break
}

if (!task || task.status !== "completed") {
  console.error("the video did not complete")
  process.exit(1)
}

const content = await call("GET", `/${encodeURIComponent(job.id)}/content`)
if (!content.ok) {
  console.error(`content failed: HTTP ${content.status}\n${await content.text()}`)
  process.exit(1)
}
const bytes = Buffer.from(await content.arrayBuffer())
writeFileSync(out, bytes)
console.log(`saved ${out}: ${bytes.length} bytes, ${content.headers.get("content-type") || "?"}, in ${Math.round((Date.now() - start) / 1000)}s`)
