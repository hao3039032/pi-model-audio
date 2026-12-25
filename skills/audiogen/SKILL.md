---
name: audiogen
description: Generate audio from text, reference material or video — text-to-music and scored clips (Google Lyria via the Interactions API), songs from images, instrumental-reference / multi-turn edits with lyria-4, and ByteDance Seed-Audio 1.5 speech & sound design with voice cloning (reference audio or preset speaker), stem separation (split vocals / music / sfx) and video dubbing / re-voicing into 30 languages. Use when the user asks for music, a soundtrack, background score, ringtone, jingle, song lyrics sung aloud, sound effects, ambience, narration / TTS-like speech, voice cloning, 音频生成, 文生音乐, 配乐, 音色克隆, 音频分轨 (人声/伴奏分离) or 视频配音/翻配 (video dubbing), or wants to re-use / iterate on previously generated audio. 生成结果落盘为本地文件（默认 ~/.pi/audio），stdout 末尾输出 PI_AUDIOGEN_FILE 标记。
---

# audiogen — audio generation CLI (Lyria + Seed-Audio 1.5)

This skill bundles a zero-dependency Node CLI (`scripts/audiogen.mjs`). The channel is picked automatically from the model id:

- **Google Lyria** (`lyria-3.5`, `lyria-3-clip-preview`, `lyria-4`; a `models/`, `gemini/` or `vertex_ai/` prefix is accepted) → Google Interactions API (`POST {geminiBaseUrl}/interactions`, `Api-Revision: 2026-05-20`). Music: text-to-music, music from images, instrumental references and multi-turn editing (`lyria-4`), lyrics in the output.
- **ByteDance Seed-Audio 1.5** (`seed-audio-1.5` / `doubao-seed-audio-1-5-261128`; a `volcengine/`, `ark/` or `doubao/` prefix is accepted) → Volcengine Ark (`POST {seedAudioUrl}`). Speech, sound design and music with timing control; voice cloning from reference audio or a preset speaker; stem separation; video dubbing.

It works with any chat model/provider because it never depends on the chat protocol.

## When to use

Use this CLI whenever the user asks to create audio: music / soundtrack / BGM / ringtone / jingle / song (Lyria), narration, dialogue, speech, sound effects, ambience, voice cloning, 音频分轨 (separating vocals / instruments), or 视频配音 / 翻配 (dubbing a video into another language — Seed-Audio). Do not use other tools for audio generation unless the user explicitly requests it.

## Invocation

One invocation submits exactly one generation request (one prompt + one option set). Never batch multiple prompts into one call — run the CLI once per prompt, or orchestrate repeated calls (e.g. codemode). Use `--n` only when the user wants several takes of the *same* request.

Resolve the script path against this skill's directory (the parent of this `SKILL.md`). Before running the examples below, change into that directory and initialize `SKILL_DIR` in the same shell:

```bash
export SKILL_DIR="$(pwd -P)"
node "$SKILL_DIR/scripts/audiogen.mjs" --help
```

For agent invocations in separate shells, set `SKILL_DIR` to the resolved absolute skill directory in each invocation, or substitute the quoted absolute script path directly.

### Lyria (music)

Text-to-music — a full song or instrumental (default model `lyria-3.5`, MP3; put `[Verse]` / `[Chorus]` tags or your own lyrics in the prompt when you want vocals):

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --prompt "A 60-second solo acoustic piano nocturne in D minor, intimate and sparse" --format wav
```

Music from images (lyria-3.5 / lyria-3-clip-preview only; up to 10 images, or the latest conversation image via `--last-images`):

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --prompt "An atmospheric ambient track inspired by the mood and colors in this image" --image "/abs/path/desert_sunset.jpg"
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --prompt "lo-fi beats matching the attached artwork" --last-images 1
```

`lyria-4`: condition on one purely instrumental WAV/MP3 reference, and continue editing a stored track with its `Interaction ID`:

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --model lyria-4 --prompt "Keep this piano progression on its exact timeline and build a warm indie-pop arrangement around it" --audio "/abs/path/piano_sketch.wav"
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --model lyria-4 --prompt "Replace the second chorus with a stripped bridge, keep the vocals" --previous-interaction-id "<Interaction ID from the previous run>"
```

### Seed-Audio 1.5 (speech, voice cloning, stems, dubbing)

Text-to-audio — **write the complete lines to speak in the prompt** (the model does not improvise dialogue), plus speaker / emotion / sfx / music cues; `[2.7s:5.7s]` timestamps and `<end_of_timestamp>` control timing:

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --model seed-audio-1.5 --prompt "雨夜的街道，远处有雷声。旁白（约40岁女性，温润自然，咬字清楚）说道：“出发那天，我只带走了一只箱子。”随后是轻柔的钢琴配乐，持续到结束。" --format mp3 --include subtitles.srt
```

Voice cloning — reference audio (≤6 with speakers, 2–30 s of clear voice each) and/or a preset speaker id; optionally one reference video (TV2A / TAV2A):

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --model seed-audio-1.5 --prompt "用 @音频1 的音色朗读：“欢迎收听本期节目。”" --audio "/abs/path/voice_sample.wav"
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --model seed-audio-1.5 --prompt "为这段视频配上轻快的广告配音与背景音乐，旁白使用 @音频1 的音色。" --video "https://example.com/clip.mp4" --audio "/abs/path/voice.wav" --include video_url,subtitles.srt
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --model seed-audio-1.5 --prompt "晚间新闻播报，语速平稳。" --speaker zh_female_vv_uranus_bigtts
```

Stem separation (音频分轨) — one audio + a prompt describing the split; every returned track is saved and marked:

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --model seed-audio-1.5 --prompt "请将这段音频分成三轨：所有人声和说话声一轨；所有背景音乐一轨；所有非音乐类音效一轨。" --separate "/abs/path/mix.wav"
```

Video dubbing (视频配音 / 翻配) — re-voices the source video's own speech in the target language (no `--prompt`; the prompt flag is rejected here). Takes minutes — use an adequate shell timeout:

```bash
node "${SKILL_DIR:?Set SKILL_DIR to the skill directory first}/scripts/audiogen.mjs" --model seed-audio-1.5 --dubbing-video "/abs/path/clip.mp4" --target-language fr --dialogue-enhancement medium --glossary "方舟=Ark" --include video_url,subtitles.srt,subtitles_source.srt
```

## Flags

| Flag | Description |
|---|---|
| `--prompt <text>` | Required for every task except `--dubbing-video`. Lyria: style / genre / instrumentation / lyrics. Seed-Audio speech: **write the full lines to speak** — the model never adds dialogue itself; reference voices as `@音频1`, `@音频2` in `--audio` order. |
| `--model <id>` | One-off override (default from config, `lyria-3.5`). `lyria-*` → Google Interactions API; `seed-audio-1.5` / `doubao-seed-audio-1-5-261128` (optional `volcengine/` `ark/` `doubao/` prefix) → Ark. |
| `--image <path>` | Lyria: local image (repeat, up to 10; lyria-3.5 / lyria-3-clip-preview only). Seed-Audio: **one** person image (path or URL, `reference_image`) — not together with `--audio` / `--speaker` / `--video`. |
| `--last-images <N>` | Use the last N conversation images (`PI_SESSION_FILE`). Lyria 1-10; Seed-Audio must be `1`. Not with `--image`. |
| `--audio <path>` | Lyria: **one** purely instrumental WAV/MP3 reference (lyria-4 only). |
| `--audio <path\|url>` | Seed-Audio: reference audio to clone (repeat; with `--speaker` at most 6, `reference_audio`). Local files ≤ 15 MB become base64 data URIs; `http(s)://` and `data:` pass through. |
| `--speaker <id>` | Seed-Audio: preset speaker id — `speaker://` is added automatically (repeat; shares the 6-audio quota). |
| `--video <path\|url>` | Seed-Audio: one reference video (`reference_video`, ≤ 200 MB local; URLs preferred). |
| `--separate <path\|url>` | Seed-Audio: the audio to split (`separate_audio`, ≤ 90 MB local) — needs `--prompt`; no other material, `--include` or rates. |
| `--dubbing-video <path\|url>` | Seed-Audio: the video to re-voice (`dubbing_video`) — needs `--target-language`; no `--prompt`, other material or rates. |
| `--target-language <code>` | Dubbing: `zh` `en` `ja` `ko` `de` `fr` `es-MX` `pt-BR` `th` `id` `vi` `ms` `fil` `it` `ru` `nl` `pl` `tr` `sv` `fi` `da` `no` `cs` `hu` `el` `ro` `hi` (source must be zh or en). |
| `--dialogue-enhancement <lvl>` | Dubbing: `off` / `low` / `medium` / `high` (default `off`). |
| `--glossary "src=tgt"` | Dubbing: term (`方舟=Ark`) or hotword (`方舟=方舟`) pairs, repeat up to 20. Exclusive with `--custom-subtitle`. |
| `--custom-subtitle <url>` | Dubbing: UTF-8 SRT URL in the target language to voice verbatim (no translation). |
| `--previous-interaction-id <id>` | Lyria: continue a stored `lyria-4` interaction (the `Interaction ID` the CLI printed). |
| `--format <fmt>` | Lyria: `mp3` (default) / `wav` (`lyria-3-clip-preview` is MP3-only). Seed-Audio: `wav` (default) / `mp3` / `pcm` / `ogg_opus`. Also via `PI_AUDIOGEN_FORMAT` / config `format`. |
| `--sample-rate <hz>` | Seed-Audio: `8000` `16000` `24000` `32000` `44100` `48000` (`ogg_opus`: 48000 only). Also via `PI_AUDIOGEN_SAMPLE_RATE` / config `sampleRate`. |
| `--speech-rate <n>` / `--loudness-rate <n>` / `--pitch-rate <n>` | Seed-Audio text / reference tasks: `-50..100` / `-50..100` / `-12..12`. Rejected for `--separate` and `--dubbing-video`. |
| `--include <item>` | Seed-Audio extra outputs (repeat or comma-separated): `video_url` (only with a video), `subtitles.srt`, `subtitles.jsonl`, `subtitles_source.srt`, `subtitles_source.jsonl` (dubbing only). None for `--separate`. |
| `--watermark` / `--no-watermark` | Seed-Audio: add / skip the end-of-audio watermark. Also via `PI_AUDIOGEN_WATERMARK` / config `watermark` (`true` / `false`). |
| `--n <count>` | Run this many parallel requests of the same prompt (1-10, default 1); every audio file is saved and marked. |
| `--audio-dir <dir>` | Where generated files are stored (default `~/.pi/audio`; also via `PI_AUDIOGEN_AUDIO_DIR` or config `audioDir`; `~` and `$VAR` expanded, relative to the cwd). Created if missing. |
| `-o, --output <path>` | Additionally copy the result to this path (file for a single audio file; directory otherwise, created if missing). Overwrites existing files. The canonical content-addressed copy stays in the audio dir. |
| `--timeout <sec>` | Request timeout (default 600 — dubbing and long songs are 10-minute-class jobs). |

Flags of the other channel (`--speaker` / `--separate` / `--sample-rate` / `--watermark` … on Lyria, `--previous-interaction-id` on Seed-Audio) fail fast with the counterpart to use, so a leftover flag never reaches the API silently. Seed-Audio's four task modes are mutually exclusive and validated before any request.

## Configuration

Read from `~/.pi/agent/pi-model-audio.json` (`model` / `audioDir` / `apiKey` / `geminiBaseUrl` / `geminiApiKey` / `seedAudioUrl` / `seedAudioApiKey` / `format` / `sampleRate` / `watermark`; the agent dir honors `PI_CODING_AGENT_DIR`), overridable via `PI_AUDIOGEN_*` env vars — CLI flag > env > config file > default, `$VAR` / `${VAR}` references resolved. Both channels default to their official endpoints and can be pointed at any compatible proxy/gateway via `geminiBaseUrl` / `seedAudioUrl`:

| Field | Env | Default |
|---|---|---|
| `model` | `PI_AUDIOGEN_MODEL` | `lyria-3.5` |
| `audioDir` | `PI_AUDIOGEN_AUDIO_DIR` | `~/.pi/audio` |
| `apiKey` | `PI_AUDIOGEN_API_KEY` | — (shared fallback key for gateways serving both channels) |
| `geminiBaseUrl` | `PI_AUDIOGEN_GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta` |
| `geminiApiKey` | `PI_AUDIOGEN_GEMINI_API_KEY` | `geminiApiKey` > `apiKey` / `PI_AUDIOGEN_API_KEY` > `GEMINI_API_KEY` > `GOOGLE_API_KEY` |
| `seedAudioUrl` | `PI_AUDIOGEN_SEED_AUDIO_URL` | `https://ark.cn-beijing.volces.com/api/v3/contents/generations` |
| `seedAudioApiKey` | `PI_AUDIOGEN_SEED_AUDIO_API_KEY` | `seedAudioApiKey` > `apiKey` / `PI_AUDIOGEN_API_KEY` > `ARK_API_KEY` |
| `format` / `sampleRate` / `watermark` | `PI_AUDIOGEN_FORMAT` / `PI_AUDIOGEN_SAMPLE_RATE` / `PI_AUDIOGEN_WATERMARK` | unset (omitted from the request) |

If the CLI reports a missing API key, tell the user to set `apiKey` (or `geminiApiKey` / `seedAudioApiKey`) in that file. The file is re-read on every call, so edits apply immediately.

## Output & behavior

- On success stdout ends with one `PI_AUDIOGEN_FILE <path>` marker line per audio file, preceded by the summary: `Saved to` paths, `Lyrics:` (Lyria), `Interaction ID:` (Lyria — needed for `--previous-interaction-id`), `Billed duration:` (Seed-Audio), and `Video:` / `Subtitles (...)` paths for the extra outputs requested via `--include`. Report the paths to the user; do not re-embed the audio.
- Files are content-addressed (`<sha1-16>.<ext>`) and never overwritten; identical generations share one file.
- To check a result, read its metadata or listen with the `read_ext` tool (`{ "path": "<abs path>" }` — requires the current model to be allowed `audio` in `~/.pi/agent/read_ext.json`), or describe it to the user and iterate with a follow-up request (`--previous-interaction-id` for lyria-4).
- Generation can take minutes (Lyria ~45 s to several minutes; Seed-Audio dubbing is a 10-minute-class job) — run it once with an adequate shell-tool timeout (e.g. 660 seconds) and wait; avoid duplicate parallel calls.
- If you need the audio at another path, use `--output <path>` and leave the canonical copy in the audio dir unless the user explicitly asks to delete it. A failed `--output` copy is not a generation failure: the CLI still exits 0 and prints the markers, preceded by `Warning: ...` lines.
- On failure the CLI exits non-zero with an `audiogen: ...` message on stderr; report it to the user.
