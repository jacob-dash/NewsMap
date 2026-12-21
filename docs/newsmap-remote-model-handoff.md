# NewsMap: remote Qwen model through Sphere MCP

Send this document and the accompanying `link` folder to ChatGPT/Codex on the Windows PC with **16 GB RAM and 8 GB NVIDIA VRAM**. The prompt below is intended for an agent with local file and terminal access. A chat without those tools can walk you through the steps instead.

## Paste this request into ChatGPT on the model PC

Set up this PC to lend a local Qwen model to my existing Sphere MCP service, for use by NewsMap on my other server. Carry out the model-PC setup, verify it through the public service, and give me the exact model ID and integration settings for NewsMap. Read the instructions below first. Do not claim the NewsMap integration is finished if you cannot access that server.

Use **Qwen3.5-9B, Q4_K_M**, initially with **8192 context tokens and one inference slot**. This is a candidate for testing, not a proven equivalent to Claude's location accuracy. If it cannot run reliably within this PC's memory limits, report the measured problem before substituting a smaller model. Preserve existing DoujinVault configuration and avoid running its model concurrently if memory is insufficient.

## Architecture and existing interfaces

The request path is:

`NewsMap -> Sphere OpenAI-compatible API -> outbound Sphere link -> llama-server on this PC`

Existing public service:

- API base: `https://mcp.spherein.space/v1`
- Models: `GET /v1/models`
- Chat: `POST /v1/chat/completions`
- MCP tools: `https://mcp.spherein.space/mcp`, with `list_models` and `chat`
- Auth: `Authorization: Bearer <sphere API key>`
- Key portal: `https://auth.spherein.space`

NewsMap should use the OpenAI-compatible HTTP API for its automated pipeline; it does not need to invoke the MCP chat tool for every headline. Both interfaces expose the same linked models.

The included `link/sphere-link.ps1` polls `/link/next`, registers at `/link/hello`, and returns results at `/link/result`. Models appear as `<pc-name>/<model-alias>`. Offline PCs disappear after about 90 seconds. Do not expose llama-server publicly or add inbound firewall rules.

## 1. Inspect this PC before changing anything

Check NVIDIA driver, available VRAM, system RAM, free disk, and existing llama-server processes. Inspect existing `%LOCALAPPDATA%\sphere-link\config.json` and scheduled task `SphereLink`, if present, without printing credentials.

The supplied installer currently installs **Qwen3-VL-4B/8B**, not Qwen3.5-9B. Do not run it unchanged and assume it installs the requested NewsMap model. It also overwrites the existing SphereLink configuration/task. Back up existing settings and preserve any working link.

Use a separate configuration directory and task name for NewsMap if an existing link must remain. The worker accepts `-Home_ <directory>`. Use a unique PC registration name, such as `newsmap-worker`, and an unused loopback port, such as `8182`. Never run two link workers under the same registration name.

## 2. Install and start the model

Use a current trusted Windows CUDA build of llama.cpp that supports Qwen3.5. Match the CUDA build to the installed NVIDIA driver; inspect the current release requirements instead of assuming the older installer's CUDA-version check is sufficient.

Sources:

- Model card: https://huggingface.co/Qwen/Qwen3.5-9B
- Quantized weights: https://huggingface.co/unsloth/Qwen3.5-9B-GGUF
- Expected file: `Qwen3.5-9B-Q4_K_M.gguf`
- Download: https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/main/Qwen3.5-9B-Q4_K_M.gguf
- Runtime: https://github.com/ggml-org/llama.cpp/releases

The weights are approximately 5.68 GB decimal. Runtime buffers, context, Windows, and other GPU applications need additional memory. An 8 GB card is a plausible fit, not a guarantee. Keep system memory usage within the 16 GB limit and check for paging/CPU offload that makes inference too slow.

Serve text requests only. Do not download a vision projector for this deployment. Suggested starting arguments, subject to verification against the installed build's `--help`:

```powershell
& '<path-to-llama-server.exe>' `
  -m '<path-to-Qwen3.5-9B-Q4_K_M.gguf>' `
  --alias newsmap-qwen35-9b `
  --host 127.0.0.1 --port 8182 `
  -c 8192 -np 1 --fit on -fa on --jinja --no-webui
```

Run the persistent process hidden. Disable thinking using the supported chat-template setting after checking this build/model's documentation, and verify the final answer contains the requested JSON. Avoid lengthy reasoning that consumes the context or request deadline.

Check `/health`, `/v1/models`, and a short local chat request. Measure time to answer and peak VRAM/RAM. If 8192 tokens is too large, try 4096 and report the reduction; NewsMap will need correspondingly smaller batches.

## 3. Adapt the existing link worker

The supplied worker's `Start-Model` currently unconditionally supplies `--mmproj`, `--image-max-tokens`, and other vision settings. For this text deployment, make the projector and vision arguments conditional on a nonempty configured projector path. Check every remaining flag against the runtime version. Preserve vision support for existing users.

Use a config shaped like this (absolute paths must be filled in locally):

```json
{
  "base": "https://mcp.spherein.space",
  "name": "newsmap-worker",
  "port": 8182,
  "ctx": 8192,
  "alias": "newsmap-qwen35-9b",
  "server": "<absolute path to llama-server.exe>",
  "model": "<absolute path to Qwen3.5-9B-Q4_K_M.gguf>",
  "mmproj": ""
}
```

Store the Sphere API key in that configuration directory's `key.dat` using the existing per-user Windows DPAPI approach. Enter it through a secure local prompt or the environment's secret-input tool. Never paste it into the conversation, source code, logs, or this document.

Run `sphere-link.ps1 -Home_ <configuration-directory> -Check`, then establish the persistent worker. Register it at sign-in as a hidden task, following the supplied installer's pattern and passing `-Home_` explicitly. Do not overwrite an unrelated task. The account must remain signed in and the PC awake for this sign-in task to provide service.

Verify the exact advertised model ID with the authenticated public `/v1/models` endpoint; the expected example is `newsmap-worker/newsmap-qwen35-9b`. Always select this full ID, because the first/default model may be another PC's model.

## 4. Verify inference through Sphere

Use an API key held in the local environment, without printing it:

```powershell
$sphereHeaders = @{ Authorization = "Bearer $env:SPHERE_API_KEY" }
Invoke-RestMethod 'https://mcp.spherein.space/v1/models' -Headers $sphereHeaders
$sphereBody = @{
  model = 'newsmap-worker/newsmap-qwen35-9b'
  messages = @(
    @{ role = 'system'; content = 'Return only JSON with place, country, precision. Identify where the event happened; do not guess a city.' },
    @{ role = 'user'; content = 'Flooding in Kharkiv, Ukraine, displaces residents.' }
  )
  max_tokens = 160
  stream = $false
} | ConvertTo-Json -Depth 8
Invoke-RestMethod 'https://mcp.spherein.space/v1/chat/completions' `
  -Method Post -Headers $sphereHeaders -ContentType 'application/json' `
  -Body $sphereBody -TimeoutSec 90
```

The environment variable is only a placeholder for securely supplied credentials, not a request to display them. This smoke test should identify Kharkiv in Ukraine. Also test an ambiguous place, a story with no specific city, and a headline where someone comments from a different location.

Important transport limitation: the existing linked-PC worker buffers the model's answer before posting it back. Setting `stream: true` alone does not produce live generation through that link. Public Cloudflare connections can time out after roughly 100 seconds without response data. Measure end-to-end latency; keep calls comfortably below that limit, or implement and test an appropriate streaming/keepalive or asynchronous design on the service. A longer client timeout alone does not fix an upstream timeout.

## 5. NewsMap changes on the application server

These steps require access to the NewsMap server. If unavailable, return this section with the verified model ID as the handoff to the agent there.

Current relevant files:

- `server/config.js`: provider configuration and tier models.
- `server/llm.js`: central `askModel()` routing, JSON parsing, usage accounting.
- `server/triage.js`: screening, news desk, event merging, and location calls.
- `server/geocode.js` and `server/gazetteer.js`: coordinate validation and place lookup.
- `server/geocheck.js`: currently a Claude-only review tier.
- `server/digest.js`: morning brief, which also needs explicit routing for complete Claude removal.

**Do not simply point `OMNIROUTE_BASE_URL` at Sphere.** NewsMap's current gateway client sends Anthropic `/v1/messages` requests. Sphere exposes OpenAI `/v1/chat/completions`; those are different protocols.

Preferred integration: add a Sphere/OpenAI-compatible provider behind `askModel()`. Suggested new configuration names (not currently implemented):

```dotenv
SPHERE_BASE_URL=https://mcp.spherein.space/v1
SPHERE_API_KEY=<secret stored only on the app server>
SPHERE_MODEL=newsmap-worker/newsmap-qwen35-9b
```

Alternatively, use OmniRoute as the existing protocol translator if its installed version supports an authenticated custom OpenAI-compatible upstream, and verify an actual request through it. Do not assume configuration syntax or provider support without inspecting that version.

Requirements for either route:

1. Preserve the `askModel()` response contract: provider, actual model, parsed data, text, truncation/refusal status, cost, and usage. Map OpenAI token counters and finish reasons correctly; unknown pricing should remain unknown.
2. Preserve Zod validation and JSON extraction. Use supported structured-output controls where available, with bounded retries for malformed responses. Check that reasoning is not being mistaken for the final JSON answer.
3. Start with one request in flight and small batches. Count the full prompt, schemas, existing-story context, and output allowance against the actual 8192-token limit. Existing Claude-sized batches may not fit. Do not silently truncate headlines or omit batch items.
4. Keep geocoder/gazetteer validation. The target design is to extract place name, country, administrative area, and supported precision, then resolve coordinates from a place database. Current code also expects model coordinates, so that design requires a deliberate schema/call-flow change; do not claim it already works that way throughout.
5. Inspect `geoCheckWillReview()` and guards that assume a gateway pin will receive a Claude review. With Claude off, `route('smart')` currently has no gateway fallback, so some pins can be treated as awaiting a review that never runs. Provide a local review route or update those assumptions and test the resulting safeguards.
6. For complete Claude removal, audit all tiers, including review, translate/merge/locate, stream-wall picks, and digest. Set `CLAUDE_MODE=off` only after local routes work. Verify actual request logs show no Claude inference. Keep rollback settings for the prior provider.
7. If the worker is offline, queue/retry with bounded backoff and expose the failure. Do not silently choose another registered model or invent map locations.

## 6. Acceptance checks and final handoff

Model PC setup is complete when local inference works, the public endpoint lists the exact linked model, a public chat call succeeds, and the hidden sign-in task survives a restart/sign-in test. Report runtime version, model filename, context, registration name, task name, paths, peak memory, and measured latency. Include stop/start and rollback commands for the task you actually created.

NewsMap integration is complete only after an end-to-end app test and relevant tests pass. Evaluate a few hundred representative headlines against the current Claude pipeline, with manually checked examples: country and city correctness, wrong-place distance, unsupported city precision, valid JSON, throughput, and failures. Include multilingual news and ambiguous towns. Treat Claude's answers as a baseline, not unquestionable ground truth.

Do not claim Claude-equivalent quality from the model size or a few successful examples. If it falls short, report where and how often. The user wants accurate map placement on this hardware, not just a model endpoint that answers.

## Included files and provenance

The `link` folder is a snapshot of the existing `mcp-spherein-space/link` scripts and README, inspected on 2026-12-17. It contains no API key. It is reference implementation material and needs the text-model changes described above. This guide does not itself install a model or alter production routing.
