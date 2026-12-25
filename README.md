# pi-model-audio

Audio-generation support for [pi](https://github.com/earendil-works/pi) coding agent.

## What it does

A zero-dependency Node CLI (`skills/audiogen/scripts/audiogen.mjs`) bundled with a skill — **no registered tool, no provider changes**. The model sees a one-line skill description and invokes the CLI through the ordinary bash tool; the channel is picked automatically from the model id:

1. **Google Lyria** (`lyria-3.5`, `lyria-3-clip-preview`, `lyria-4`; a `models/`, `gemini/` or `vertex_ai/` prefix is accepted) through the **Google Interactions API** (`POST {geminiBaseUrl}/interactions`, `x-goog-api-key`, `Api-Revision: 2026-05-20`) — music:
   - text-to-music (`--prompt`, lyrics with `[Verse]` / `[Chorus]` tags), MP3 or 48 kHz WAV (`--format wav`)
   - music from up to 10 images (`--image`, or `--last-images N` from the current session) on `lyria-3.5` / `lyria-3-clip-preview`
   - `lyria-4`: one purely instrumental WAV/MP3 reference (`--audio`, inline base64) and **multi-turn editing** (`--previous-interaction-id <Interaction ID>`)
   - lyrics / song structure printed from the response's text blocks, `Interaction ID:` for follow-up edits
2. **ByteDance Seed-Audio 1.5** (`seed-audio-1.5` → `doubao-seed-audio-1-5-261128`; a `volcengine/`, `ark/` or `doubao/` prefix is accepted) through **Volcengine Ark** (`POST {seedAudioUrl}`, `Authorization: Bearer`) — speech, sound design and music with timeline control, in four mutually exclusive task modes:
   - **文生音频 text-to-audio** — `--prompt` only (write the complete lines to speak; the model never improvises dialogue)
   - **多模态参考生音频 multimodal reference** — `--prompt` + reference audio (`--audio <path|url>`, ≤ 6 incl. speakers, voice cloning) and/or preset voices (`--speaker <id>` → `speaker://<id>`), plus optionally one reference video (`--video`, TV2A / TAV2A), **or** one person image (`--image` / `--last-images 1`, TI2A — never together with audio / speaker / video)
   - **音频分轨 stem separation** — `--separate <path|url>` + `--prompt` (up to 6 tracks: speaker / sfx / bgm / composite)
   - **视频翻配 video dubbing** — `--dubbing-video <path|url>` + `--target-language <code>` (zh/en source → 30 target languages), optional `--dialogue-enhancement`, `--glossary "src=tgt"` (≤ 20) or `--custom-subtitle <url>`, extra outputs via `--include` (dubbed `video_url`, target + source subtitles in srt / jsonl)
   - `--format wav|mp3|pcm|ogg_opus`, `--sample-rate`, `--speech-rate` / `--loudness-rate` / `--pitch-rate` (generation tasks only), `--watermark` / `--no-watermark`

   Every temporary artifact URL in the response (`content.audios[]`, `content.video_url`, `content.subtitles`, `content.subtitles_source`) is **downloaded immediately with a bare `fetch` — never carrying the `Authorization` header** — because the URLs are pre-signed and expire after 24 h.

Common to both: `--n` (1-10 parallel requests), `--audio-dir` / `audioDir` (configurable persistent directory, default `~/.pi/audio`), `-o/--output` copies, `--timeout` (default 600 s), content-addressed storage (`<sha1-16>.<ext>`), and the stdout contract below. Cross-channel flags fail fast with the counterpart to use (Seed-Audio flags on Lyria, `--previous-interaction-id` on Seed-Audio), and every Seed-Audio task's exclusivity rules are validated before any request is sent.

On success the CLI prints a human summary and ends with one `PI_AUDIOGEN_FILE <path>` marker line per audio file — trailing placement survives shell-tool output truncation:

```
audiogen: generated 2 audio files (model doubao-seed-audio-1-5-261128)
Saved to /home/<user>/.pi/audio/3f9a1c0d7b2e4a66.wav
Saved to /home/<user>/.pi/audio/9d2c4e6f8a0b1c3d.wav
Billed duration: 27310 ms (final 27000 ms)
PI_AUDIOGEN_FILE /home/<user>/.pi/audio/3f9a1c0d7b2e4a66.wav
PI_AUDIOGEN_FILE /home/<user>/.pi/audio/9d2c4e6f8a0b1c3d.wav
```

Lyria runs add `Lyrics:` and `Interaction ID: <id>` lines; Seed-Audio runs with `--include` add `Video:` / `Subtitles (srt):` / `Subtitles (source jsonl):` lines. A failed `-o` copy never discards a successful generation: the CLI exits 0, keeps the markers and prints `Warning: ...` lines.

## Install

```bash
pi install git:github.com/hao3039032/pi-model-audio
```

Requires Node ≥ 18 (bundled with the skill; pi's runtime already satisfies this). No npm dependencies.

## audiogen CLI configuration

The CLI talks to the two official APIs directly by default, configured in its dedicated config file `~/.pi/agent/pi-model-audio.json` (the same convention as pi-model-images' `pi-model-images.json`; the agent dir honors `PI_CODING_AGENT_DIR`):

```json
{
	"model": "lyria-3.5",
	"audioDir": "~/.pi/audio",
	"geminiApiKey": "$GEMINI_API_KEY",
	"seedAudioApiKey": "$ARK_API_KEY"
}
```

Both channel URLs (`geminiBaseUrl` and `seedAudioUrl`) default to their official endpoints and are independently configurable when routing through a custom proxy, gateway, or regional endpoint (such as BytePlus).

| Field | Env override | Default | Description |
|---|---|---|---|
| `model` | `PI_AUDIOGEN_MODEL` | `lyria-3.5` | Default model. Lyria ids (optional `models/`, `gemini/`, `vertex_ai/` prefix) → Interactions API; `seed-audio-1.5` / `seed-audio-1-5` / `doubao-seed-audio-1-5-261128` (optional `volcengine/`, `ark/`, `doubao/` prefix) → Ark. Anything else fails fast with the supported patterns. |
| `audioDir` | `PI_AUDIOGEN_AUDIO_DIR` (CLI `--audio-dir`) | `~/.pi/audio` | Persistent directory for generated files (created recursively on save). `~` / `~/` and `$VAR` / `${VAR}` are expanded; relative paths resolve against the cwd. |
| `apiKey` | `PI_AUDIOGEN_API_KEY` | — | Optional shared API key fallback for both channels (handy when one gateway serves both). `$VAR` / `${VAR}` references are resolved. |
| `geminiBaseUrl` | `PI_AUDIOGEN_GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta` | Base URL for the Google Interactions API. Requests go to `POST {geminiBaseUrl}/interactions`. |
| `geminiApiKey` | `PI_AUDIOGEN_GEMINI_API_KEY` | derived | `PI_AUDIOGEN_GEMINI_API_KEY` > `geminiApiKey` > `PI_AUDIOGEN_API_KEY` / `apiKey` > `GEMINI_API_KEY` > `GOOGLE_API_KEY`. |
| `seedAudioUrl` | `PI_AUDIOGEN_SEED_AUDIO_URL` | `https://ark.cn-beijing.volces.com/api/v3/contents/generations` | Endpoint URL for ByteDance Seed-Audio 1.5 (`POST {seedAudioUrl}`). Override for BytePlus (`https://ark.ap-southeast.bytepluses.com/api/v3/contents/generations`) or a LiteLLM pass-through endpoint. |
| `seedAudioApiKey` | `PI_AUDIOGEN_SEED_AUDIO_API_KEY` | derived | `PI_AUDIOGEN_SEED_AUDIO_API_KEY` > `seedAudioApiKey` > `PI_AUDIOGEN_API_KEY` / `apiKey` > `ARK_API_KEY`. |
| `format` | `PI_AUDIOGEN_FORMAT` (CLI `--format`) | omitted | `mp3` / `wav` (Lyria; `lyria-3-clip-preview` is MP3-only) or `wav` / `mp3` / `pcm` / `ogg_opus` (Seed-Audio). Validated wherever it comes from; invalid values fail even when a flag overrides them. |
| `sampleRate` | `PI_AUDIOGEN_SAMPLE_RATE` (CLI `--sample-rate`) | omitted | Seed-Audio: `8000` / `16000` / `24000` / `32000` / `44100` / `48000` (`ogg_opus` only `48000`). Ignored for Lyria. |
| `watermark` | `PI_AUDIOGEN_WATERMARK` (CLI `--watermark` / `--no-watermark`) | omitted | Seed-Audio: `true` / `false` → the end-of-audio watermark. Ignored for Lyria. |

Precedence everywhere: **CLI flag > env var > config file > default**. Empty / whitespace-only env values count as unset and fall through. The file is re-read on every CLI call, so edits apply immediately. Keys and paths support pi's `$ENV_VAR` / `${ENV_VAR}` reference convention (`audioDir` additionally expands `~` and substitutes `$VAR` anywhere inside the path).

### Model routing

| Input | Channel | Request `model` |
|---|---|---|
| `lyria-3.5`, `lyria-3-clip-preview`, `lyria-4`, `gemini/lyria-3.5`, `vertex_ai/lyria-3-pro-preview`, `models/lyria-4` | Interactions API | only `models/` is dropped (`gemini/` / `vertex_ai/` stay for gateways that route on them) |
| `seed-audio-1.5`, `seed-audio-1-5`, `doubao-seed-audio-1.5`, `volcengine/seed-audio-1.5`, `ark/seed-audio-1-5`, `doubao/seed-audio-1.5` | Ark | `doubao-seed-audio-1-5-261128` (short aliases are normalized) |
| `doubao-seed-audio-1-5-261128`, `volcengine/doubao-seed-audio-1-5-261128`, `ark/doubao-seed-audio-1-5-261128` | Ark | `doubao-seed-audio-1-5-261128` (passed through after prefix stripping) |
| anything else | — | fails before any request, listing the supported patterns |

### Lyria protocol (Interactions API)

`POST {geminiBaseUrl}/interactions` with `Content-Type: application/json`, `x-goog-api-key: <geminiApiKey>` and `Api-Revision: 2026-05-20`; no bearer token.

```json
{
	"model": "lyria-3.5",
	"input": [
		{ "type": "text", "text": "An atmospheric ambient track inspired by the mood and colors in this image." },
		{ "type": "image", "mime_type": "image/jpeg", "data": "<base64>" }
	],
	"response_format": { "type": "audio", "mime_type": "audio/wav" },
	"previous_interaction_id": "<id of a stored lyria-4 interaction>"
}
```

- Without references `input` is the plain prompt string (Google's minimal shape). With references it is the text block followed by image blocks (`--image` / `--last-images`, up to 10, `lyria-3.5` / `lyria-3-clip-preview` only) and one audio block (`--audio`, `lyria-4` only: purely instrumental WAV/MP3, 3 s – ~5 min — vocals are rejected by the API).
- `response_format` is sent only for `--format wav` (`lyria-3-clip-preview` outputs 44.1 kHz MP3 only and rejects it); `previous_interaction_id` only for `--previous-interaction-id` (`lyria-4`).
- Response: audio is read from the `model_output` steps' `content` (`outputs` is the fallback) — `{ type: "audio", data, mime_type }`, base64 or `data:` URL — and the `text` blocks are the lyrics / song structure. `id` is printed as `Interaction ID`. A `status` of `failed` / `error`, an `error` object or a non-empty `errors` array fails with the API's message.

### Seed-Audio 1.5 protocol (Ark `contents/generations`)

`POST {seedAudioUrl}` with `Content-Type: application/json` and `Authorization: Bearer <seedAudioApiKey>`. The task is decided by the material **roles** — every material carries its role explicitly, and the four modes cannot be mixed:

```json
{
	"model": "doubao-seed-audio-1-5-261128",
	"content": [
		{ "type": "text", "text": "旁白必须绑定 @音频1 的音色……" },
		{ "type": "audio_url", "audio_url": { "url": "data:audio/wav;base64,…" }, "role": "reference_audio" },
		{ "type": "audio_url", "audio_url": { "url": "speaker://zh_female_vv_uranus_bigtts" }, "role": "reference_audio" },
		{ "type": "video_url", "video_url": { "url": "https://…" }, "role": "reference_video" },
		{ "type": "image_url", "image_url": { "url": "https://…" }, "role": "reference_image" },
		{ "type": "audio_url", "audio_url": { "url": "https://…" }, "role": "separate_audio" },
		{ "type": "video_url", "video_url": { "url": "https://…" }, "role": "dubbing_video" }
	],
	"output_format": "wav",
	"audio_config": { "sample_rate": 44100, "speech_rate": 0, "loudness_rate": 0, "pitch_rate": 0 },
	"include": ["video_url", "subtitles.srt", "subtitles.jsonl", "subtitles_source.srt", "subtitles_source.jsonl"],
	"watermark": true,
	"dubbing_config": {
		"target_language": "fr",
		"glossaries": [{ "source": "方舟", "target": "Ark" }],
		"custom_subtitle": { "format": "srt", "url": "https://…" },
		"dialogue_enhancement": "medium"
	}
}
```

(One request carries only the blocks of its own task; fields that are not set are omitted so the default request stays minimal.)

| Task | Materials | Allowed extras |
|---|---|---|
| text-to-audio | `--prompt` | `subtitles.srt` / `subtitles.jsonl`, rates |
| reference | `--prompt` + up to 6 `--audio` / `--speaker` and/or 1 `--video`, **or** 1 `--image` / `--last-images 1` | `subtitles.*`; `video_url` only with `--video`; rates |
| separate | `--prompt` + 1 `--separate` (no `speaker://`) | `--format` / `--sample-rate` only — no `--include`, no rates, no other material |
| dubbing | 1 `--dubbing-video` + `--target-language` (**no `--prompt`**) | all five `--include` items, `--glossary` xor `--custom-subtitle`, `--dialogue-enhancement`; no rates |

Materials accept public `http(s)://` URLs, `data:` URIs, `speaker://` / `file://` voice ids (reference audio only) and local file paths (converted to base64 data URIs after a size check: reference audio ≤ 15 MB, separation audio ≤ 90 MB, image ≤ 10 MB, video ≤ 200 MB; wav/mp3, jpeg/png/webp/bmp/tiff/gif/heic/heif, mp4/mov). `tos://` URIs are rejected with a clear message. The official docs recommend URLs for large videos.

Response: `content.audios[].url` (one per track), optional `content.video_url`, `content.subtitles` and `content.subtitles_source`, plus `usage.duration_ms` / `usage.final_duration_ms` (printed as `Billed duration`). All URLs are downloaded at once — without the `Authorization` header — and saved under `audioDir`; audio takes its extension from `output_format` (fallback: content type / URL), video `.mp4`, subtitles `.srt` / `.jsonl`.

## LiteLLM gateway (optional)

If you route requests through a LiteLLM gateway instead of calling the official APIs directly, configure `geminiBaseUrl`, `seedAudioUrl` and `apiKey` explicitly in `~/.pi/agent/pi-model-audio.json`:

```json
{
	"apiKey": "sk-...",
	"model": "lyria-3.5",
	"audioDir": "~/.pi/audio",
	"geminiBaseUrl": "https://your-gateway.example.com/v1beta",
	"seedAudioUrl": "https://your-gateway.example.com/volcengine/api/v3/contents/generations"
}
```

Lyria uses LiteLLM's built-in `/v1beta/interactions` route; Seed-Audio 1.5 can be exposed via a LiteLLM `pass_through_endpoints` entry forwarding `/volcengine/api/v3/contents/generations` → `https://ark.cn-beijing.volces.com/api/v3/contents/generations`. Ready-to-use `pass_through_endpoints` YAML, equivalent Admin API calls (`POST /config/pass_through_endpoint`, team `allowed_passthrough_routes`) and a smoke-test curl are in [docs/litellm-seedaudio-passthrough.yaml](docs/litellm-seedaudio-passthrough.yaml). The gateway key sent by the CLI is swapped for `ARK_API_KEY` on the upstream hop by the pass-through's `headers`; the artifact downloads go to Ark's pre-signed storage directly, so the gateway key never leaves the gateway.

## The skill

`skills/audiogen/SKILL.md` routes audio requests (music, 配乐, sound design, narration, voice cloning / 音色克隆, 音频分轨, 视频配音 / 翻配) to the CLI. The model sees only the skill's name + description at startup; full usage instructions are read on demand. Generated files can be inspected with `read_ext` (`{ "path": "<abs path>" }`) when the current model is allowed audio in `~/.pi/agent/read_ext.json`.

## Development

```bash
npm test        # node --test skills/audiogen/audiogen.test.mjs
node skills/audiogen/scripts/audiogen.mjs --help
```

The test suite runs the CLI as a subprocess against a local `node:http` stub (Interactions and Ark shapes, artifact downloads) plus in-process tests of the exported pure helpers (`loadConfig`, `resolveGeminiBaseUrl`, `resolveSeedAudioUrl`, `routeModel`, `seedAudioModelId`, `planLyria`, `planSeedAudio`, `buildLyriaBody`, `buildSeedAudioBody`, `extractInteractionAudio`, `parseSeedAudioResponse`, …). Importing the module never runs `main()` (guarded by `import.meta.url`).

## License

MIT
