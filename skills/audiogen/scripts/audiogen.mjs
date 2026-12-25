#!/usr/bin/env node
/**
 * audiogen CLI — audio generation for pi. The channel is picked automatically
 * from the model id:
 *
 *   - Google Lyria (lyria-3.5 / lyria-3-clip-preview / lyria-4, optionally
 *     prefixed with models/, gemini/ or vertex_ai/) through the Google
 *     Interactions API: POST {geminiBaseUrl}/interactions with the x-goog-api-key
 *     header and Api-Revision 2026-05-20. Text-to-music, music from images
 *     (up to 10), instrumental audio references and multi-turn editing
 *     (lyria-4), lyrics in the text blocks.
 *   - ByteDance Seed-Audio 1.5 (doubao-seed-audio-1-5-261128, optionally
 *     prefixed with volcengine/, ark/ or doubao/; the short aliases
 *     seed-audio-1.5 / seed-audio-1-5 are normalized) through Volcengine Ark:
 *     POST {seedAudioUrl} with `Authorization: Bearer`. Four mutually exclusive
 *     task modes (text-to-audio, multimodal reference, stem separation, video
 *     dubbing) are distinguished by the material roles. Every temporary audio /
 *     video / subtitle URL in the response is downloaded immediately — never
 *     with the Authorization header — and saved content-addressed.
 *
 * Configuration lives in ~/.pi/agent/pi-model-audio.json (the agent dir honors
 * PI_CODING_AGENT_DIR) and is overridden per invocation by PI_AUDIOGEN_* env
 * vars (CLI flag > env > config file > default; "$VAR" / "${VAR}" references
 * are resolved):
 *
 *   { "model", "audioDir", "apiKey", "geminiBaseUrl", "geminiApiKey",
 *     "seedAudioUrl", "seedAudioApiKey", "format", "sampleRate", "watermark" }
 *
 *   geminiBaseUrl: PI_AUDIOGEN_GEMINI_BASE_URL > config geminiBaseUrl >
 *     https://generativelanguage.googleapis.com/v1beta (official Google default).
 *   seedAudioUrl: PI_AUDIOGEN_SEED_AUDIO_URL > config seedAudioUrl >
 *     https://ark.cn-beijing.volces.com/api/v3/contents/generations (official Ark default).
 *   geminiApiKey: PI_AUDIOGEN_GEMINI_API_KEY > geminiApiKey > PI_AUDIOGEN_API_KEY
 *     / apiKey > GEMINI_API_KEY > GOOGLE_API_KEY.
 *   seedAudioApiKey: PI_AUDIOGEN_SEED_AUDIO_API_KEY > seedAudioApiKey >
 *     PI_AUDIOGEN_API_KEY / apiKey > ARK_API_KEY.
 *   audioDir: --audio-dir > PI_AUDIOGEN_AUDIO_DIR > config audioDir > ~/.pi/audio
 *     ("~" and $VAR / ${VAR} expanded; relative paths resolve against the cwd).
 *
 * Output contract (stdout): human summary first, then one marker line per audio
 * file at the very end — trailing placement survives shell-tool truncation:
 *
 *   PI_AUDIOGEN_FILE /home/<user>/.pi/audio/<sha1-16>.mp3
 *
 * Files are content-addressed by the SHA-1 of their bytes.
 *
 * Zero dependencies: Node builtins only (requires Node >= 18 for fetch).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "PI_AUDIOGEN_FILE";
const CONFIG_FILENAME = "pi-model-audio.json";
const DEFAULT_MODEL = "lyria-3.5";
const DEFAULT_AUDIO_DIR = path.join(os.homedir(), ".pi", "audio");
// --- Google Lyria channel (Interactions API) ---
const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const GEMINI_API_REVISION = "2026-05-20";
// lyria-3.5, lyria-3-clip-preview, lyria-4, ... with or without the models/
// (Google AI Studio), gemini/ or vertex_ai/ (LiteLLM routing) prefixes.
const LYRIA_MODEL_ID = /^(?:(?:models|gemini|vertex_ai)\/)?lyria-/i;
const LYRIA_MAX_IMAGES = 10; // image-to-music: up to 10 images on lyria-3.5 / lyria-3-clip-preview
// --- ByteDance Seed-Audio 1.5 channel (Volcengine Ark) ---
const DEFAULT_SEED_AUDIO_URL = "https://ark.cn-beijing.volces.com/api/v3/contents/generations";
const SEED_AUDIO_MODEL_ID = /^(?:(?:volcengine|ark|doubao)\/)?(?:doubao-)?seed-audio/i;
const SEED_AUDIO_FULL_ID = "doubao-seed-audio-1-5-261128";
const SEED_AUDIO_SHORT_ID = /^(?:doubao-)?seed-audio-1[.-]5$/i;
const SEED_MAX_REFERENCE_AUDIO = 6; // --audio + --speaker share the quota
const SEED_MAX_GLOSSARIES = 20;
const SEED_INCLUDE_ITEMS = ["video_url", "subtitles.srt", "subtitles.jsonl", "subtitles_source.srt", "subtitles_source.jsonl"];
const SEED_INCLUDE_ERROR = `--include must be one of ${SEED_INCLUDE_ITEMS.join("|")}`;
// Per-task validity of the include items (Volcengine docs): subtitles for the
// generation and dubbing tasks, video_url only when a video is involved,
// source-language subtitles only for dubbing.
const SEED_INCLUDE_BY_TASK = {
	"text-to-audio": new Set(["subtitles.srt", "subtitles.jsonl"]),
	reference: new Set(["subtitles.srt", "subtitles.jsonl"]),
	separate: new Set(),
	dubbing: new Set(SEED_INCLUDE_ITEMS),
};
const SEED_MAX_REF_AUDIO_BYTES = 15 * 1024 * 1024;
const SEED_MAX_SEPARATE_AUDIO_BYTES = 90 * 1024 * 1024;
const SEED_MAX_REF_IMAGE_BYTES = 10 * 1024 * 1024;
const SEED_MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const SEED_RATE_RANGES = {
	speechRate: ["--speech-rate", -50, 100],
	loudnessRate: ["--loudness-rate", -50, 100],
	pitchRate: ["--pitch-rate", -12, 12],
};
const MAX_OUTPUT_AUDIOS = 10;
const DEFAULT_TIMEOUT_SEC = 600;
// Enumerated optional config fields (validated wherever they come from).
const FORMAT = { allowed: new Set(["mp3", "wav", "pcm", "ogg_opus"]), error: "format must be one of mp3|wav (Lyria) or wav|mp3|pcm|ogg_opus (Seed-Audio)", normalize: (value) => value.toLowerCase() };
const LYRIA_FORMATS = new Set(["mp3", "wav"]);
const SEED_AUDIO_FORMATS = new Set(["wav", "mp3", "pcm", "ogg_opus"]);
const SAMPLE_RATE = { allowed: new Set(["8000", "16000", "24000", "32000", "44100", "48000"]), error: "sample-rate must be one of 8000|16000|24000|32000|44100|48000", normalize: (value) => value.trim() };
const DIALOGUE_ENHANCEMENTS = new Set(["off", "low", "medium", "high"]);
const DIALOGUE_ENHANCEMENT_ERROR = "dialogue-enhancement must be one of off|low|medium|high";

const MIME_BY_EXT = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
	".tif": "image/tiff",
	".tiff": "image/tiff",
	".heic": "image/heic",
	".heif": "image/heif",
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
};
const LYRIA_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const AUDIO_EXTS = new Set([".wav", ".mp3"]);
const SEED_VIDEO_EXTS = new Set([".mp4", ".mov"]);
const AUDIO_EXT_BY_FORMAT = { wav: ".wav", mp3: ".mp3", pcm: ".pcm", ogg_opus: ".opus" };
const AUDIO_EXT_BY_MIME = { "audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/wave": ".wav", "audio/pcm": ".pcm", "audio/l16": ".pcm", "audio/ogg": ".opus", "audio/opus": ".opus" };
const VIDEO_EXT_BY_MIME = { "video/mp4": ".mp4", "video/quicktime": ".mov" };
// --last-images only considers file:// markdown saved by pi-model-images.
const IMG_DIR = path.join(os.homedir(), ".pi", "images");
const FILE_URI_IMAGE_GLOBAL = /!\[[^\]]*\]\(file:\/\/(\/[^)\s]+)\)/g;

/**
 * Control-flow sentinel: unwinds to the top-level catch, which sets
 * `process.exitCode`. Exiting synchronously instead would risk truncating
 * piped stdout/stderr on some platforms.
 */
class CliExit extends Error {
	constructor(code) {
		super(`exit ${code}`);
		this.exitCode = code;
	}
}

function fail(message) {
	console.error(`audiogen: ${message}`);
	throw new CliExit(1);
}

// =============================================================================
// Configuration
// =============================================================================

function getAgentDir() {
	const value = process.env.PI_CODING_AGENT_DIR;
	if (!value) return path.join(os.homedir(), ".pi", "agent");
	// Expand a leading `~` the way pi's host does.
	if (value === "~") return os.homedir();
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
		return path.join(os.homedir(), value.slice(2));
	}
	return value;
}

function readSettings() {
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(getAgentDir(), CONFIG_FILENAME), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch (err) {
		if (err && err.code !== "ENOENT") {
			console.error(`audiogen: failed to read ${CONFIG_FILENAME} — ${err instanceof Error ? err.message : String(err)}`);
		}
		return {};
	}
}

/** Resolves pi's `$VAR` / "${VAR}" whole-value env-reference convention (secrets). */
function resolveEnvRef(value) {
	const m = /^\$\{([^}]+)\}$/.exec(value) ?? /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
	return m ? (process.env[m[1]] ?? "") : value;
}

/** A config-file secret: `$VAR` / `${VAR}` references resolved; non-strings and empty results count as unset. */
function configSecret(value) {
	if (typeof value !== "string") return "";
	return resolveEnvRef(value.trim()).trim();
}

/**
 * Expands a directory path from the config file / env / flag: a leading `~` or
 * `~/` becomes the home directory, every `$VAR` / `${VAR}` occurrence is
 * substituted from the environment (unset → empty), and the result is resolved
 * against `cwd` so relative paths work. Returns an absolute path.
 */
function expandPath(value, cwd = process.cwd()) {
	let expanded = value.trim();
	if (expanded === "~") expanded = os.homedir();
	else if (expanded.startsWith("~/") || (process.platform === "win32" && expanded.startsWith("~\\"))) {
		expanded = path.join(os.homedir(), expanded.slice(2));
	}
	expanded = expanded.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, plain) => process.env[braced ?? plain] ?? "");
	return path.resolve(cwd, expanded);
}

/**
 * Validates an enumerated flag value (--format / --sample-rate /
 * --dialogue-enhancement): trimmed, normalized, must be in `spec.allowed` (an
 * empty value is rejected).
 */
function parseChoice(value, spec) {
	const normalized = spec.normalize(value.trim());
	if (!spec.allowed.has(normalized)) fail(`${spec.error} (got \`${normalized}\`)`);
	return normalized;
}

/**
 * Resolves an enumerated value from the env var / config file, where it is
 * optional: null, undefined, empty and whitespace-only all mean "unset"
 * (undefined, so the request omits the field). Non-string values and values
 * outside `spec.allowed` fail fast — even when a flag overrides them, so a
 * broken config file is reported rather than masked.
 */
function optionalChoice(value, spec) {
	if (value == null) return undefined;
	if (typeof value !== "string") fail(`${spec.error} (got \`${JSON.stringify(value)}\`)`);
	return value.trim() ? parseChoice(value, spec) : undefined;
}

/** `true` / `false` from a config boolean, a config string or an env var; anything else fails. */
function parseWatermark(value, source) {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	fail(`watermark must be true or false (got \`${value}\` in ${source})`);
}

/** The first non-empty watermark source (flag, env, config) parsed as a boolean; unset everywhere → undefined. */
function resolveWatermark(flagValue, envValue, configValue) {
	for (const [source, value] of [
		["--watermark", flagValue],
		["PI_AUDIOGEN_WATERMARK", envValue],
		["config watermark", configValue],
	]) {
		if (value == null || (typeof value === "string" && !value.trim())) continue;
		return parseWatermark(value, source);
	}
	return undefined;
}

/**
 * Base URL of the Google Interactions API. `geminiBaseUrl`
 * (PI_AUDIOGEN_GEMINI_BASE_URL / config geminiBaseUrl) overrides Google's
 * official default (https://generativelanguage.googleapis.com/v1beta).
 * Trailing slashes are stripped.
 */
function resolveGeminiBaseUrl(geminiBaseUrl = "") {
	const explicit = geminiBaseUrl.trim().replace(/\/+$/, "");
	return explicit || DEFAULT_GEMINI_BASE_URL;
}

/**
 * Volcengine Ark contents-generations endpoint URL. `seedAudioUrl`
 * (PI_AUDIOGEN_SEED_AUDIO_URL / config seedAudioUrl) overrides Ark's official
 * default (https://ark.cn-beijing.volces.com/api/v3/contents/generations),
 * e.g. for BytePlus or a custom gateway / pass-through.
 * Trailing slashes are stripped.
 */
function resolveSeedAudioUrl(seedAudioUrl = "") {
	const explicit = seedAudioUrl.trim().replace(/\/+$/, "");
	return explicit || DEFAULT_SEED_AUDIO_URL;
}

/**
 * Resolves audioDir: --audio-dir > PI_AUDIOGEN_AUDIO_DIR > config audioDir >
 * ~/.pi/audio. Non-string config values fail fast; every string goes through
 * expandPath.
 */
function resolveAudioDir(flagValue, envValue, configValue, cwd = process.cwd()) {
	if (configValue != null && typeof configValue !== "string") {
		fail(`audioDir must be a string (got \`${JSON.stringify(configValue)}\`)`);
	}
	const raw = [flagValue, envValue, configValue].find((value) => typeof value === "string" && value.trim());
	return raw ? expandPath(raw, cwd) : DEFAULT_AUDIO_DIR;
}

function loadConfig(overrides = {}, env = process.env) {
	const settings = readSettings();
	// An empty / whitespace-only env var counts as unset and falls through to the
	// config file, then the default.
	const str = (envVar, key, fallback) => {
		const fromEnv = typeof env[envVar] === "string" && env[envVar].trim() ? env[envVar] : undefined;
		const fromSettings = settings[key];
		const value = fromEnv ?? (typeof fromSettings === "string" && fromSettings.trim() ? fromSettings : undefined);
		return (value ?? fallback).trim();
	};
	// The config value is validated even when a flag or env var overrides it — a
	// broken config file should be reported, not masked by a per-invocation override.
	const choice = (flag, envVar, key, spec) => {
		const fromConfig = optionalChoice(settings[key], spec);
		return overrides[flag] || optionalChoice(env[envVar], spec) || fromConfig;
	};
	const envKey = (value) => (typeof value === "string" && value.trim() ? value.trim() : "");
	const sampleRate = choice("sampleRate", "PI_AUDIOGEN_SAMPLE_RATE", "sampleRate", SAMPLE_RATE);
	// watermark: --watermark / --no-watermark (flag) > PI_AUDIOGEN_WATERMARK > config;
	// empty values fall through.
	const watermark = resolveWatermark(overrides.watermark, env.PI_AUDIOGEN_WATERMARK, settings.watermark);
	return {
		model: overrides.model || str("PI_AUDIOGEN_MODEL", "model", DEFAULT_MODEL),
		apiKey: envKey(env.PI_AUDIOGEN_API_KEY) || configSecret(settings.apiKey) || "",
		audioDir: resolveAudioDir(overrides.audioDir, env.PI_AUDIOGEN_AUDIO_DIR, settings.audioDir),
		geminiBaseUrl: resolveGeminiBaseUrl(
			envKey(env.PI_AUDIOGEN_GEMINI_BASE_URL) || (typeof settings.geminiBaseUrl === "string" ? settings.geminiBaseUrl : ""),
		),
		geminiApiKey:
			envKey(env.PI_AUDIOGEN_GEMINI_API_KEY) ||
			configSecret(settings.geminiApiKey) ||
			envKey(env.PI_AUDIOGEN_API_KEY) ||
			configSecret(settings.apiKey) ||
			envKey(env.GEMINI_API_KEY) ||
			envKey(env.GOOGLE_API_KEY) ||
			"",
		seedAudioUrl: resolveSeedAudioUrl(
			envKey(env.PI_AUDIOGEN_SEED_AUDIO_URL) || (typeof settings.seedAudioUrl === "string" ? settings.seedAudioUrl : ""),
		),
		seedAudioApiKey:
			envKey(env.PI_AUDIOGEN_SEED_AUDIO_API_KEY) ||
			configSecret(settings.seedAudioApiKey) ||
			envKey(env.PI_AUDIOGEN_API_KEY) ||
			configSecret(settings.apiKey) ||
			envKey(env.ARK_API_KEY) ||
			"",
		format: choice("format", "PI_AUDIOGEN_FORMAT", "format", FORMAT),
		sampleRate: sampleRate == null ? undefined : Number(sampleRate),
		watermark,
	};
}

// =============================================================================
// Model routing
// =============================================================================

/** `lyria` for Google Lyria ids, `seed-audio` for Seed-Audio 1.5 ids, null otherwise. */
function routeModel(modelId) {
	if (LYRIA_MODEL_ID.test(modelId)) return "lyria";
	if (SEED_AUDIO_MODEL_ID.test(modelId)) return "seed-audio";
	return null;
}

/**
 * Interactions API `model` field: only the `models/` prefix is dropped; an
 * explicit `gemini/...` or `vertex_ai/...` prefix is kept for gateways (e.g.
 * LiteLLM) that route on it.
 */
function lyriaModelId(modelId) {
	return modelId.replace(/^models\//i, "");
}

function isLyria4Model(modelId) {
	return /^lyria-4/i.test(lyriaModelId(modelId));
}

/** lyria-3-clip-preview and friends: 30-second clips, 44.1 kHz MP3 output only. */
function isLyriaClipModel(modelId) {
	return /lyria-[0-9.]*-?clip/i.test(lyriaModelId(modelId));
}

/**
 * Ark `model` field: the volcengine/ ark/ doubao/ routing prefixes are
 * dropped, the short aliases seed-audio-1.5 / seed-audio-1-5 (with or without
 * the doubao- prefix) become the full versioned id, and a complete id is
 * passed through as-is (a `doubao-` prefix is restored when it was lost to
 * the routing prefix, since Ark requires it).
 */
function seedAudioModelId(modelId) {
	const bare = modelId.replace(/^(?:volcengine|ark|doubao)\//i, "");
	if (SEED_AUDIO_SHORT_ID.test(bare)) return SEED_AUDIO_FULL_ID;
	return /^doubao-/i.test(bare) || !/^seed-audio/i.test(bare) ? bare : `doubao-${bare}`;
}

// =============================================================================
// Persistence (content-addressed)
// =============================================================================

/** Writes `bytes` to `<audioDir>/<sha1-16><ext>` (directory created recursively) and returns the path. */
function saveBytes(bytes, ext, audioDir) {
	const name = `${createHash("sha1").update(bytes).digest("hex").slice(0, 16)}${ext}`;
	fs.mkdirSync(audioDir, { recursive: true });
	const filePath = path.join(audioDir, name);
	fs.writeFileSync(filePath, bytes);
	return filePath;
}

function formatBytes(bytes) {
	const mib = bytes / (1024 * 1024);
	return `${Number.isInteger(mib) ? mib : mib.toFixed(1)}MB`;
}

function mimeFromFilePath(filePath) {
	return MIME_BY_EXT[path.extname(filePath).toLowerCase()];
}

function readLocalFile(rawPath, { cwd, exts, kind, maxBytes, limitLabel }) {
	const filePath = path.resolve(cwd, rawPath.trim());
	const mimeType = mimeFromFilePath(filePath);
	if (!mimeType || (exts && !exts.has(path.extname(filePath).toLowerCase()))) {
		const expected = exts ? [...exts].map((ext) => ext.replace(/^\./, "")).join("/") : Object.keys(MIME_BY_EXT).join("/");
		throw new Error(`unsupported ${kind} type for \`${filePath}\` (expected ${expected})`);
	}
	let size;
	try {
		size = fs.statSync(filePath).size;
	} catch (err) {
		throw new Error(`unable to read referenced ${kind} \`${filePath}\` — ${err instanceof Error ? err.message : String(err)}`);
	}
	// Reject oversized references before reading them into memory.
	if (maxBytes && size > maxBytes) {
		throw new Error(`referenced ${kind} \`${filePath}\` is ${formatBytes(size)}, over the ${formatBytes(maxBytes)} ${limitLabel} limit — use a smaller file or pass an http(s):// URL`);
	}
	try {
		return { bytes: fs.readFileSync(filePath), mimeType, filePath };
	} catch (err) {
		throw new Error(`unable to read referenced ${kind} \`${filePath}\` — ${err instanceof Error ? err.message : String(err)}`);
	}
}

// =============================================================================
// --last-images: recent conversation images from the current session file
// =============================================================================

/**
 * Reads the session JSONL and reconstructs the ACTIVE branch by walking the
 * parentId chain from the newest entry (plain file order could pick up
 * abandoned branch entries after a rewind). Returns entries newest-first.
 */
function readSessionBranch(sessionFile) {
	let raw;
	try {
		raw = fs.readFileSync(sessionFile, "utf8");
	} catch (err) {
		throw new Error(`unable to read session file \`${sessionFile}\` — ${err instanceof Error ? err.message : String(err)}`);
	}
	const entries = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {
			// tolerate a partially written trailing line
		}
	}
	const byId = new Map();
	for (const entry of entries) {
		if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
	}
	const branch = [];
	const visited = new Set();
	let cursor = entries.length ? entries[entries.length - 1] : null;
	while (cursor && !visited.has(cursor)) {
		visited.add(cursor);
		branch.push(cursor);
		const parentId = typeof cursor.parentId === "string" ? cursor.parentId : null;
		cursor = parentId ? (byId.get(parentId) ?? null) : null;
	}
	return branch;
}

/**
 * Newest-first scan for conversation images — image blocks in
 * user/assistant/toolResult messages plus file:// markdown saved by
 * pi-model-images (restricted to IMG_DIR). Returns the last `count` images
 * oldest-first as base64 + mime type.
 */
function collectRecentImages(count, sessionFile) {
	const collected = [];
	const seen = new Set();
	const push = (data, mimeType) => {
		if (!data || seen.has(data)) return;
		seen.add(data);
		collected.push({ data, mimeType });
	};
	for (const entry of readSessionBranch(sessionFile)) {
		if (collected.length >= count) break;
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (message?.role !== "user" && message?.role !== "assistant" && message?.role !== "toolResult") continue;
		const blocks = Array.isArray(message?.content) ? message.content : [];
		for (let j = blocks.length - 1; j >= 0 && collected.length < count; j--) {
			const block = blocks[j];
			if (block?.type === "image" && typeof block.data === "string") {
				push(block.data, typeof block.mimeType === "string" ? block.mimeType : "image/png");
			} else if (block?.type === "text" && typeof block.text === "string" && block.text.includes("](file://")) {
				const matches = [...block.text.matchAll(FILE_URI_IMAGE_GLOBAL)];
				for (let k = matches.length - 1; k >= 0 && collected.length < count; k--) {
					const filePath = matches[k][1];
					if (!filePath.startsWith(IMG_DIR + path.sep)) continue; // only package-saved images
					const mimeType = mimeFromFilePath(filePath);
					if (!mimeType) continue;
					try {
						push(fs.readFileSync(filePath).toString("base64"), mimeType);
					} catch {
						// best effort — skip unreadable files
					}
				}
			}
		}
	}
	if (collected.length !== count) {
		throw new Error(`requested the last ${count} conversation image${count > 1 ? "s" : ""}, but only ${collected.length} were available`);
	}
	collected.reverse(); // oldest-first input order
	return collected;
}

function requireSessionFile(flag) {
	const sessionFile = process.env.PI_SESSION_FILE;
	if (!sessionFile) {
		fail(`${flag} requires PI_SESSION_FILE; run inside pi's shell tool, or pass explicit paths with --image`);
	}
	return sessionFile;
}

// =============================================================================
// CLI argument parsing
// =============================================================================

const USAGE = `audiogen — generate audio via Google Lyria (music; Interactions
API) or ByteDance Seed-Audio 1.5 (speech, voice cloning, stem separation,
video dubbing; Volcengine Ark). The channel is picked from the model id.

Usage:
  audiogen.mjs --prompt "<text>" [options]                  # text-to-music (Lyria) / text-to-audio (Seed-Audio)
  audiogen.mjs --prompt "<text>" --image <p> [--image <p>]  # Lyria: music from up to 10 images (lyria-3.5 / lyria-3-clip-preview)
  audiogen.mjs --prompt "<text>" --audio <instrumental.wav> # lyria-4: instrumental reference / multi-turn edit
  audiogen.mjs --prompt "<text>" --audio <ref.wav> --speaker <id> [--video <v>]  # Seed-Audio: multimodal reference
  audiogen.mjs --prompt "<text>" --separate <mix.wav>       # Seed-Audio: stem separation
  audiogen.mjs --dubbing-video <clip.mp4> --target-language fr                # Seed-Audio: video dubbing

  --flag=value spelling is accepted for every value flag.

Options:
  --prompt <text>              Text description of the audio to generate. Required
                               except for --dubbing-video. Seed-Audio speech:
                               write the complete lines to speak — the model
                               does not improvise dialogue.
  --model <id>                 One-off model override (default from config).
                               lyria-* (models/, gemini/, vertex_ai/ prefix
                               allowed) → Google Interactions API;
                               seed-audio-1.5 / doubao-seed-audio-1-5-261128
                               (volcengine/, ark/, doubao/ prefix allowed) → Ark.
  --image <path>               Lyria: local image to compose from (repeat, up
                               to 10; lyria-3.5 / lyria-3-clip-preview only).
  --image <path|url>           Seed-Audio: ONE person image (reference_image);
                               not together with --audio / --speaker / --video.
  --last-images <N>            Lyria: last N conversation images (1-10, via
                               PI_SESSION_FILE). Seed-Audio: must be 1.
  --audio <path>               Lyria: ONE purely instrumental WAV/MP3 reference
                               (lyria-4 only).
  --audio <path|url>           Seed-Audio: reference audio (repeat; with
                               --speaker at most 6, role reference_audio).
  --speaker <speaker_id>       Seed-Audio: preset voice id (speaker:// is added;
                               repeat; shares the 6-audio quota).
  --video <path|url>           Seed-Audio: ONE reference video (TV2A / TAV2A).
  --separate <path|url>        Seed-Audio: the audio to split into stems
                               (separate_audio) — needs --prompt, excludes
                               every other material, --include and the rates.
  --dubbing-video <path|url>   Seed-Audio: the video to re-voice
                               (dubbing_video) — needs --target-language,
                               excludes --prompt and every other material.
  --target-language <code>     Seed-Audio dubbing: target language (zh, en,
                               ja, ko, de, fr, es-MX, pt-BR, ...).
  --dialogue-enhancement <lvl> Dubbing: off|low|medium|high (default off).
  --glossary "src=tgt"         Dubbing: term / hotword pair (repeat, up to 20).
  --custom-subtitle <url>      Dubbing: target-language SRT URL to voice
                               (exclusive with --glossary).
  --previous-interaction-id <id>  Lyria: continue a stored lyria-4 interaction.
  --format <fmt>               Lyria: mp3|wav (lyria-3-clip-preview: mp3 only).
                               Seed-Audio: wav|mp3|pcm|ogg_opus. Also settable
                               via PI_AUDIOGEN_FORMAT or the config file.
  --sample-rate <hz>           Seed-Audio: 8000|16000|24000|32000|44100|48000
                               (ogg_opus: 48000 only). Also via
                               PI_AUDIOGEN_SAMPLE_RATE / config.
  --speech-rate <n>            Seed-Audio: -50..100 (not for --separate /
                               --dubbing-video).
  --loudness-rate <n>          Seed-Audio: -50..100 (same restriction).
  --pitch-rate <n>             Seed-Audio: -12..12 (same restriction).
  --include <item>             Seed-Audio extra outputs (repeat or comma-
                               separated): video_url|subtitles.srt|subtitles.jsonl|
                               subtitles_source.srt|subtitles_source.jsonl
                               (validated per task; none for --separate).
  --watermark / --no-watermark Seed-Audio: add / skip the audio watermark
                               (also via PI_AUDIOGEN_WATERMARK / config).
  --n <count>                  Run this many parallel requests (1-10, default 1).
  --audio-dir <dir>            Where generated files are stored (default
                               ~/.pi/audio; also via PI_AUDIOGEN_AUDIO_DIR /
                               config audioDir). Created if missing.
  -o, --output <path>          Additionally copy the result(s) to this path: a
                               file for a single audio file, or a directory
                               (created if missing) otherwise. Overwrites
                               existing files. The canonical content-addressed
                               copies stay in the audio dir.
  --timeout <seconds>          Request timeout (default ${DEFAULT_TIMEOUT_SEC}).
  -h, --help                   Show this help.

Config: ~/.pi/agent/${CONFIG_FILENAME} (model / audioDir / apiKey /
geminiBaseUrl / geminiApiKey / seedAudioUrl / seedAudioApiKey / format /
sampleRate / watermark) with PI_AUDIOGEN_* env overrides
(PI_AUDIOGEN_MODEL, PI_AUDIOGEN_AUDIO_DIR, PI_AUDIOGEN_API_KEY,
PI_AUDIOGEN_GEMINI_BASE_URL, PI_AUDIOGEN_GEMINI_API_KEY,
PI_AUDIOGEN_SEED_AUDIO_URL, PI_AUDIOGEN_SEED_AUDIO_API_KEY, PI_AUDIOGEN_FORMAT,
PI_AUDIOGEN_SAMPLE_RATE, PI_AUDIOGEN_WATERMARK; CLI flag > env > config >
default). Both channels default to their official endpoints:
geminiBaseUrl: PI_AUDIOGEN_GEMINI_BASE_URL > geminiBaseUrl >
${DEFAULT_GEMINI_BASE_URL} (POST {geminiBaseUrl}/interactions,
Api-Revision ${GEMINI_API_REVISION}).
seedAudioUrl: PI_AUDIOGEN_SEED_AUDIO_URL > seedAudioUrl >
${DEFAULT_SEED_AUDIO_URL}.
geminiApiKey falls back to PI_AUDIOGEN_GEMINI_API_KEY > geminiApiKey >
PI_AUDIOGEN_API_KEY / apiKey > GEMINI_API_KEY > GOOGLE_API_KEY;
seedAudioApiKey to PI_AUDIOGEN_SEED_AUDIO_API_KEY > seedAudioApiKey >
PI_AUDIOGEN_API_KEY / apiKey > ARK_API_KEY.

Output: a summary, then one "PI_AUDIOGEN_FILE <path>" marker line per audio
file.`;

function parseArgs(argv) {
	const opts = {
		images: [],
		lastImages: undefined,
		audio: [], // Seed-Audio reference audios in CLI order: { source, speaker }
		videos: [],
		separate: undefined,
		dubbingVideo: undefined,
		targetLanguage: undefined,
		dialogueEnhancement: undefined,
		glossaries: [],
		customSubtitle: undefined,
		previousInteractionId: undefined,
		speechRate: undefined,
		loudnessRate: undefined,
		pitchRate: undefined,
		include: [],
		overrides: {},
	};
	// Normalize `--flag=value` to `--flag value` so both spellings work.
	const normalized = [];
	for (const arg of argv) {
		const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
		if (eq > 2) normalized.push(arg.slice(0, eq), arg.slice(eq + 1));
		else normalized.push(arg);
	}
	argv = normalized;
	let i = 0;
	const next = (flag) => {
		const value = argv[++i];
		if (value === undefined) fail(`${flag} requires a value`);
		return value;
	};
	const integer = (flag, raw, min, max) => {
		const n = Number(raw);
		if (!Number.isInteger(n) || n < min || n > max) fail(`${flag} must be an integer between ${min} and ${max} (got \`${raw}\`)`);
		return n;
	};
	for (; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case "--prompt":
				opts.prompt = next(arg);
				break;
			case "--image":
				opts.images.push(next(arg));
				break;
			case "--last-images":
				opts.lastImages = integer("--last-images", next(arg), 1, LYRIA_MAX_IMAGES);
				break;
			case "--audio":
				opts.audio.push({ source: next(arg), speaker: false });
				break;
			case "--speaker":
				opts.audio.push({ source: next(arg), speaker: true });
				break;
			case "--video":
				opts.videos.push(next(arg));
				break;
			case "--separate":
				opts.separate = next(arg);
				break;
			case "--dubbing-video":
				opts.dubbingVideo = next(arg);
				break;
			case "--target-language":
				opts.targetLanguage = next(arg).trim();
				break;
			case "--dialogue-enhancement": {
				const value = next(arg).trim().toLowerCase();
				if (!DIALOGUE_ENHANCEMENTS.has(value)) fail(`${DIALOGUE_ENHANCEMENT_ERROR} (got \`${value}\`)`);
				opts.dialogueEnhancement = value;
				break;
			}
			case "--glossary": {
				const raw = next(arg);
				const eq = raw.indexOf("=");
				const source = eq >= 0 ? raw.slice(0, eq).trim() : "";
				const target = eq >= 0 ? raw.slice(eq + 1).trim() : "";
				if (!source || !target) fail(`--glossary must be a "source=target" pair (got \`${raw}\`)`);
				opts.glossaries.push({ source, target });
				if (opts.glossaries.length > SEED_MAX_GLOSSARIES) fail(`--glossary may be given at most ${SEED_MAX_GLOSSARIES} times`);
				break;
			}
			case "--custom-subtitle":
				opts.customSubtitle = next(arg).trim();
				break;
			case "--previous-interaction-id":
				opts.previousInteractionId = next(arg).trim();
				break;
			case "--format":
				opts.overrides.format = parseChoice(next(arg), FORMAT);
				break;
			case "--sample-rate":
				opts.overrides.sampleRate = parseChoice(next(arg), SAMPLE_RATE);
				break;
			case "--speech-rate":
				opts.speechRate = integer("--speech-rate", next(arg), -50, 100);
				break;
			case "--loudness-rate":
				opts.loudnessRate = integer("--loudness-rate", next(arg), -50, 100);
				break;
			case "--pitch-rate":
				opts.pitchRate = integer("--pitch-rate", next(arg), -12, 12);
				break;
			case "--include":
				for (const item of next(arg).split(",")) {
					const value = item.trim();
					if (!SEED_INCLUDE_ITEMS.includes(value)) fail(`${SEED_INCLUDE_ERROR} (got \`${value}\`)`);
					if (!opts.include.includes(value)) opts.include.push(value);
				}
				break;
			case "--watermark":
				if (opts.overrides.watermark === false) fail("provide only one of --watermark or --no-watermark");
				opts.overrides.watermark = true;
				break;
			case "--no-watermark":
				if (opts.overrides.watermark === true) fail("provide only one of --watermark or --no-watermark");
				opts.overrides.watermark = false;
				break;
			case "--n":
				opts.n = integer("--n", next(arg), 1, MAX_OUTPUT_AUDIOS);
				break;
			case "--model":
				opts.overrides.model = next(arg);
				break;
			case "--audio-dir":
				opts.overrides.audioDir = next(arg);
				break;
			case "--output":
			case "-o":
				opts.output = next(arg);
				break;
			case "--timeout": {
				const raw = next(arg);
				const n = Number(raw);
				if (!Number.isFinite(n) || n <= 0) fail("--timeout must be a positive number of seconds");
				opts.timeoutSec = n;
				break;
			}
			case "--help":
			case "-h":
				console.log(USAGE);
				throw new CliExit(0);
			default:
				fail(`unknown argument \`${arg}\` (see --help)`);
		}
	}
	return opts;
}

// =============================================================================
// Lyria channel
// =============================================================================

/** Seed-Audio-only flags: rejected on a Lyria model so a leftover flag never reaches the API silently. */
const SEED_AUDIO_ONLY_FLAGS = [
	["videos", "--video"],
	["separate", "--separate"],
	["dubbingVideo", "--dubbing-video"],
	["targetLanguage", "--target-language"],
	["dialogueEnhancement", "--dialogue-enhancement"],
	["glossaries", "--glossary"],
	["customSubtitle", "--custom-subtitle"],
	["speechRate", "--speech-rate"],
	["loudnessRate", "--loudness-rate"],
	["pitchRate", "--pitch-rate"],
	["include", "--include"],
];

function flagGiven(value) {
	return Array.isArray(value) ? value.length > 0 : value != null;
}

/**
 * Flags of the other protocol passed explicitly on the command line are a
 * mistake (e.g. a leftover `--speaker` on a Lyria invocation) and fail fast
 * with the counterpart to use. Config file / env values meant for the other
 * protocol are ignored instead, so `--model seed-audio-1.5` switches channels
 * without touching a Lyria-oriented config file.
 */
function checkLyriaFlags(opts) {
	for (const [key, flag] of SEED_AUDIO_ONLY_FLAGS) {
		if (flagGiven(opts[key])) fail(`${flag} applies to Seed-Audio 1.5 models only (e.g. --model seed-audio-1.5)`);
	}
	if (opts.audio.some((ref) => ref.speaker)) fail("--speaker applies to Seed-Audio 1.5 models only (e.g. --model seed-audio-1.5)");
	if (opts.overrides.sampleRate != null) fail("--sample-rate applies to Seed-Audio 1.5 models only (e.g. --model seed-audio-1.5)");
	if (opts.overrides.watermark != null) fail("--watermark / --no-watermark applies to Seed-Audio 1.5 models only (e.g. --model seed-audio-1.5)");
}

function checkSeedAudioFlags(opts) {
	if (opts.previousInteractionId != null) fail("--previous-interaction-id applies to lyria-4 only");
}

/**
 * Validates the Lyria options against the model's capabilities and the
 * resolved format; returns the plan (model id without models/, flags, the
 * image paths, --last-images, the single --audio path).
 */
function planLyria(cfg, opts) {
	const model = lyriaModelId(cfg.model);
	const lyria4 = isLyria4Model(model);
	const format = cfg.format;
	if (format && !LYRIA_FORMATS.has(format)) fail(`--format must be one of mp3|wav for Lyria models (got \`${format}\`)`);
	if (format === "wav" && isLyriaClipModel(model)) {
		fail(`\`${model}\` outputs MP3 only — --format wav is not supported (use lyria-3.5 or lyria-4)`);
	}
	const images = opts.images.filter((p) => typeof p === "string" && p.trim());
	if (images.length > LYRIA_MAX_IMAGES) fail(`--image may be given at most ${LYRIA_MAX_IMAGES} times for Lyria models`);
	if (images.length > 0 && opts.lastImages != null) fail("provide only one of --image or --last-images");
	if ((images.length > 0 || opts.lastImages != null) && lyria4) {
		fail(`--image / --last-images are supported on lyria-3.5 and lyria-3-clip-preview only; ${model} accepts text and one instrumental --audio reference`);
	}
	const audio = opts.audio.filter((ref) => typeof ref.source === "string" && ref.source.trim());
	if (audio.length > 1) fail("--audio may be given at most once for Lyria models (one instrumental WAV/MP3 reference)");
	if (audio.length > 0 && !lyria4) fail(`--audio instrumental references are supported on lyria-4 only (got \`${model}\`)`);
	if (opts.previousInteractionId != null && !lyria4) fail("--previous-interaction-id applies to lyria-4 only");
	return { model, lyria4, format, imagePaths: images, lastImages: opts.lastImages, audioPath: audio[0]?.source };
}

/** Reads the plan's reference files: images as base64 blocks, the instrumental audio as one audio block. */
function readLyriaReferences(plan, cwd = process.cwd()) {
	const images = [];
	for (const rawPath of plan.imagePaths) {
		const { bytes, mimeType } = readLocalFile(rawPath, { cwd, exts: LYRIA_IMAGE_EXTS, kind: "image" });
		images.push({ mimeType, data: bytes.toString("base64") });
	}
	if (plan.lastImages != null) {
		for (const image of collectRecentImages(plan.lastImages, requireSessionFile("--last-images"))) {
			images.push({ mimeType: image.mimeType, data: image.data });
		}
	}
	let audio;
	if (plan.audioPath) {
		const { bytes, mimeType } = readLocalFile(plan.audioPath, { cwd, exts: AUDIO_EXTS, kind: "audio" });
		audio = { mimeType, data: bytes.toString("base64") };
	}
	return { images, audio };
}

/**
 * Interactions API request body. Without references the prompt is the plain
 * string `input` (Google's minimal shape); with references `input` is the text
 * block followed by the image blocks and the instrumental audio block, as in
 * Google's examples. `response_format` asks for WAV only when requested (the
 * default MP3 needs no field) and `previous_interaction_id` is sent only for
 * a multi-turn lyria-4 edit.
 */
function buildLyriaBody(model, opts, format, references) {
	const hasReferences = references.images.length > 0 || references.audio;
	const body = { model, input: hasReferences ? [{ type: "text", text: opts.prompt }] : opts.prompt };
	if (hasReferences) {
		for (const image of references.images) body.input.push({ type: "image", mime_type: image.mimeType, data: image.data });
		if (references.audio) body.input.push({ type: "audio", mime_type: references.audio.mimeType, data: references.audio.data });
	}
	if (format === "wav") body.response_format = { type: "audio", mime_type: "audio/wav" };
	if (opts.previousInteractionId) body.previous_interaction_id = opts.previousInteractionId;
	return body;
}

async function callInteractionsApi(cfg, body, signal) {
	let response;
	try {
		response = await fetch(`${cfg.geminiBaseUrl}/interactions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-goog-api-key": cfg.geminiApiKey,
				"Api-Revision": GEMINI_API_REVISION,
			},
			body: JSON.stringify(body),
			signal,
		});
	} catch (err) {
		if (signal?.aborted) fail(`request aborted or timed out after ${cfg.timeoutSec}s`);
		fail(`request failed — ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!response.ok) {
		fail(`Lyria request failed (${await httpErrorMessage(response)})`);
	}
	const json = await decodeJson(response);
	if (json?.status === "failed" || json?.status === "error" || json?.error?.message || (Array.isArray(json?.errors) && json.errors.length > 0)) {
		const detail =
			json?.error?.message ??
			(Array.isArray(json?.errors) && json.errors.length > 0
				? json.errors.map((item) => item?.message ?? item?.code ?? JSON.stringify(item)).join("; ")
				: typeof json?.error === "string"
					? json.error
					: json?.error != null
						? JSON.stringify(json.error)
						: "no error details");
		fail(`Lyria interaction failed (status ${json?.status ?? "error"}) — ${String(detail).slice(0, 500)}`);
	}
	return json;
}

/** Content blocks of one type from the model_output steps (`outputs` is the fallback when none carry that type). */
function interactionBlocks(json, type) {
	const blocks = [];
	const push = (block) => {
		if (block?.type === type) blocks.push(block);
	};
	for (const step of Array.isArray(json?.steps) ? json.steps : []) {
		if (step?.type !== "model_output") continue;
		for (const block of Array.isArray(step.content) ? step.content : []) push(block);
	}
	if (blocks.length === 0) {
		for (const block of Array.isArray(json?.outputs) ? json.outputs : []) push(block);
	}
	return blocks;
}

/**
 * Audio blocks of an Interactions API response: only `model_output` steps
 * count (`thought` steps may embed previews); `outputs` is the fallback when
 * no step carried audio. The core shape is a base64 `data` field; a data: URL
 * and the mimeType spelling are tolerated.
 */
function extractInteractionAudio(json) {
	const audio = [];
	for (const block of interactionBlocks(json, "audio")) {
		if (typeof block.data !== "string" || !block.data) continue;
		let data = block.data;
		let mimeType = block.mime_type || block.mimeType || "audio/mpeg";
		const dataUrl = /^data:([^;]+);base64,(.+)$/s.exec(data);
		if (dataUrl) {
			mimeType = dataUrl[1];
			data = dataUrl[2];
		}
		audio.push({ data, mimeType: String(mimeType).split(";")[0].trim().toLowerCase() });
	}
	return audio;
}

/** Text blocks of the model output — the lyrics / song structure Lyria returns alongside the audio. */
function extractInteractionText(json) {
	return interactionBlocks(json, "text")
		.map((block) => (typeof block.text === "string" ? block.text : ""))
		.filter(Boolean)
		.join("\n");
}

async function processLyriaResponse(cfg, json) {
	const audio = extractInteractionAudio(json);
	if (audio.length === 0) {
		const text = extractInteractionText(json);
		fail(`response contained no audio data (status ${json?.status ?? "unknown"}${text ? `; model text: ${text.slice(0, 300)}` : ""})`);
	}
	const saved = audio.map(({ data, mimeType }) => ({
		kind: "audio",
		filePath: saveBytes(Buffer.from(data, "base64"), AUDIO_EXT_BY_MIME[mimeType] ?? (cfg.format === "wav" ? ".wav" : ".mp3"), cfg.audioDir),
		outputPath: undefined,
	}));
	return {
		saved,
		attachments: [],
		lyrics: extractInteractionText(json) || undefined,
		interactionId: typeof json?.id === "string" ? json.id : undefined,
		durationMs: undefined,
		finalDurationMs: undefined,
	};
}

async function runLyria(cfg, opts, signal) {
	const plan = planLyria(cfg, opts);
	const body = buildLyriaBody(plan.model, opts, plan.format, readLyriaReferences(plan));
	const results = await Promise.allSettled(Array.from({ length: opts.n ?? 1 }, () => callInteractionsApi(cfg, body, signal)));
	// Every request settles before the outcome is decided, so a failure is
	// reported once and no request is left keeping the process alive after it.
	const failed = results.find((result) => result.status === "rejected");
	if (failed) throw failed.reason;
	const processed = [];
	for (const { value: json } of results) processed.push(await processLyriaResponse(cfg, json));
	return processed;
}

// =============================================================================
// Seed-Audio 1.5 channel
// =============================================================================

/** Which of the four Ark task modes the options describe (materials decide; text-only is text-to-audio). */
function detectSeedAudioTask(opts) {
	if (opts.dubbingVideo) return "dubbing";
	if (opts.separate) return "separate";
	if (opts.audio.length > 0 || opts.videos.length > 0 || opts.images.length > 0 || opts.lastImages != null) return "reference";
	return "text-to-audio";
}

/**
 * include items the task returns: subtitles for the generation and dubbing
 * tasks, video_url only when a video is involved (TV2A / TAV2A / dubbing),
 * source-language subtitles only for dubbing, nothing for stem separation.
 */
function validateSeedAudioInclude(include, task, hasVideo) {
	const allowed = new Set(SEED_INCLUDE_BY_TASK[task]);
	if (task === "reference" && hasVideo) allowed.add("video_url");
	for (const item of include) {
		if (allowed.has(item)) continue;
		const why =
			task === "separate"
				? "stem separation returns audio tracks only (no video, no subtitles)"
				: item === "video_url"
					? "video_url is only returned for a task that involves a video (--video for the reference task, or --dubbing-video)"
					: "source-language subtitles are only returned for --dubbing-video";
		fail(`--include ${item} is not valid for the ${task} task: ${why}`);
	}
}

/**
 * Validates the Seed-Audio options for the detected task mode (the four modes
 * are mutually exclusive) and returns the material plan: an ordered list of
 * `{ kind, role, source }` / `{ kind, role, lastImages }` specs plus the
 * resolved format. Local files are read later by resolveSeedAudioMaterials.
 */
function planSeedAudio(cfg, opts) {
	const task = detectSeedAudioTask(opts);
	const format = cfg.format;
	if (format && !SEED_AUDIO_FORMATS.has(format)) fail(`--format must be one of wav|mp3|pcm|ogg_opus for Seed-Audio 1.5 (got \`${format}\`)`);
	if (cfg.sampleRate != null && format === "ogg_opus" && cfg.sampleRate !== 48000) {
		fail(`ogg_opus output only supports --sample-rate 48000 (got \`${cfg.sampleRate}\`)`);
	}
	const images = opts.images.filter((p) => typeof p === "string" && p.trim());
	const videos = opts.videos.filter((p) => typeof p === "string" && p.trim());
	const audios = opts.audio.filter((ref) => typeof ref.source === "string" && ref.source.trim());
	if (images.length > 1) fail("--image may be given at most once for Seed-Audio 1.5 (one reference image)");
	if (videos.length > 1) fail("--video may be given at most once for Seed-Audio 1.5 (one reference video)");
	if (images.length > 0 && opts.lastImages != null) fail("provide only one of --image or --last-images");
	if (opts.lastImages != null && opts.lastImages !== 1) fail("--last-images must be 1 for Seed-Audio 1.5 (at most one reference image)");
	const forbid = (keys, why) => {
		for (const [key, flag] of keys) {
			if (flagGiven(opts[key])) fail(`${flag} cannot be combined with ${why}`);
		}
	};
	const rates = [["speechRate", "--speech-rate"], ["loudnessRate", "--loudness-rate"], ["pitchRate", "--pitch-rate"]];
	const materials = [];
	switch (task) {
		case "text-to-audio":
			validateSeedAudioInclude(opts.include, task, false);
			break;
		case "reference": {
			if (audios.length > SEED_MAX_REFERENCE_AUDIO) {
				fail(`at most ${SEED_MAX_REFERENCE_AUDIO} reference audios (--audio + --speaker, voices included) per request (got ${audios.length})`);
			}
			const hasImage = images.length > 0 || opts.lastImages != null;
			if (hasImage && (audios.length > 0 || videos.length > 0)) {
				fail("--image / --last-images cannot be combined with --audio / --speaker / --video: Seed-Audio 1.5 accepts one person image OR up to 6 audios and/or 1 video per request");
			}
			validateSeedAudioInclude(opts.include, task, videos.length > 0);
			for (const ref of audios) materials.push({ kind: "audio", role: "reference_audio", source: ref.source, speaker: ref.speaker });
			if (videos.length > 0) materials.push({ kind: "video", role: "reference_video", source: videos[0] });
			if (opts.lastImages != null) materials.push({ kind: "image", role: "reference_image", lastImages: opts.lastImages });
			else if (images.length > 0) materials.push({ kind: "image", role: "reference_image", source: images[0] });
			break;
		}
		case "separate": {
			if (/^speaker:\/\//i.test(opts.separate.trim())) fail("--separate takes an audio file or URL; speaker:// voice ids are not supported for stem separation");
			forbid(
				[
					["dubbingVideo", "--dubbing-video"],
					["videos", "--video"],
					["images", "--image"],
					["targetLanguage", "--target-language"],
					["dialogueEnhancement", "--dialogue-enhancement"],
					["glossaries", "--glossary"],
					["customSubtitle", "--custom-subtitle"],
					["include", "--include"],
					...rates,
				],
				"--separate (stem separation takes one audio + --prompt only: no video, image, subtitles or speech/loudness/pitch rates)",
			);
			if (opts.audio.some((ref) => ref.speaker)) fail("--speaker cannot be combined with --separate (stem separation takes one audio + --prompt only; voice ids are not supported)");
			if (opts.audio.length > 0) fail("--audio cannot be combined with --separate (stem separation takes one audio + --prompt only)");
			if (opts.lastImages != null) fail("--last-images cannot be combined with --separate (stem separation takes one audio + --prompt only)");
			materials.push({ kind: "audio", role: "separate_audio", source: opts.separate });
			break;
		}
		case "dubbing": {
			if (!opts.targetLanguage) fail("--dubbing-video requires --target-language <code> (e.g. en, fr, ja, es-MX)");
			forbid(
				[
					["separate", "--separate"],
					["videos", "--video"],
					["images", "--image"],
					...rates,
				],
				"--dubbing-video (video dubbing takes one video + --target-language, optional --glossary / --custom-subtitle / --dialogue-enhancement only)",
			);
			if (opts.audio.some((ref) => ref.speaker)) fail("--speaker cannot be combined with --dubbing-video (video dubbing clones the source speakers itself)");
			if (opts.audio.length > 0) fail("--audio cannot be combined with --dubbing-video (video dubbing clones the source speakers itself)");
			if (opts.prompt != null) fail("--prompt cannot be combined with --dubbing-video: dubbing re-voices the source video's own speech in --target-language");
			if (opts.lastImages != null) fail("--last-images cannot be combined with --dubbing-video");
			if (opts.glossaries.length > 0 && opts.customSubtitle) fail("provide only one of --glossary or --custom-subtitle");
			validateSeedAudioInclude(opts.include, task, true);
			materials.push({ kind: "video", role: "dubbing_video", source: opts.dubbingVideo });
			break;
		}
	}
	return { task, format, materials };
}

const SEED_MATERIAL_LIMITS = {
	reference_audio: { exts: AUDIO_EXTS, kind: "audio", maxBytes: SEED_MAX_REF_AUDIO_BYTES, label: "reference audio" },
	separate_audio: { exts: AUDIO_EXTS, kind: "audio", maxBytes: SEED_MAX_SEPARATE_AUDIO_BYTES, label: "separate audio" },
	reference_image: { exts: new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif", ".heic", ".heif"]), kind: "image", maxBytes: SEED_MAX_REF_IMAGE_BYTES, label: "reference image" },
	reference_video: { exts: SEED_VIDEO_EXTS, kind: "video", maxBytes: SEED_MAX_VIDEO_BYTES, label: "reference video" },
	dubbing_video: { exts: SEED_VIDEO_EXTS, kind: "video", maxBytes: SEED_MAX_VIDEO_BYTES, label: "dubbing video" },
};

/**
 * Turns the material specs into request URLs: speaker ids get the speaker://
 * prefix, http(s):// / data: / file: references pass through, `tos://` is
 * rejected with a clear message, and local files become base64 data URIs after
 * the per-kind size check. `--last-images` reads the latest conversation image
 * from the session file.
 */
function resolveSeedAudioMaterials(specs, { cwd = process.cwd(), sessionFile = process.env.PI_SESSION_FILE } = {}) {
	return specs.map((spec) => {
		if (spec.lastImages != null) {
			if (!sessionFile) fail("--last-images requires PI_SESSION_FILE; run inside pi's shell tool, or pass an explicit path with --image");
			const [image] = collectRecentImages(spec.lastImages, sessionFile);
			return { kind: "image", role: spec.role, url: `data:${image.mimeType};base64,${image.data}` };
		}
		const source = spec.source.trim();
		if (spec.speaker) {
			// speaker:// (preset) and file:// (Files API) voice ids pass through; a bare
			// speaker id gets the speaker:// prefix.
			const url = /^(?:speaker|file):\/\//i.test(source) ? source : `speaker://${source}`;
			return { kind: "audio", role: spec.role, url };
		}
		if (/^tos:\/\//i.test(source)) {
			fail(`\`${source}\`: tos:// URIs are not supported — pass an http(s):// URL or a local file path instead (TOS buckets need same-project authorization)`);
		}
		if (/^(?:https?|data|file):/i.test(source)) return { kind: spec.kind, role: spec.role, url: source };
		const limits = SEED_MATERIAL_LIMITS[spec.role];
		const { bytes, mimeType } = readLocalFile(source, { cwd, exts: limits.exts, kind: limits.kind, maxBytes: limits.maxBytes, limitLabel: limits.label });
		return { kind: spec.kind, role: spec.role, url: `data:${mimeType};base64,${bytes.toString("base64")}` };
	});
}

/**
 * Ark request body: `content` carries the text (every task but dubbing) and
 * the materials with their explicit roles, followed by the optional
 * output_format, audio_config (sample_rate / speech / loudness / pitch), the
 * include list, the watermark flag and — for dubbing — dubbing_config.
 * Fields the user did not set are left out so the default request stays minimal.
 */
function buildSeedAudioBody(model, cfg, opts, task, materials) {
	const content = [];
	if (task !== "dubbing") content.push({ type: "text", text: opts.prompt });
	for (const material of materials) {
		if (material.kind === "audio") content.push({ type: "audio_url", audio_url: { url: material.url }, role: material.role });
		else if (material.kind === "image") content.push({ type: "image_url", image_url: { url: material.url }, role: material.role });
		else content.push({ type: "video_url", video_url: { url: material.url }, role: material.role });
	}
	const body = { model, content };
	if (cfg.format) body.output_format = cfg.format;
	const audioConfig = {};
	if (cfg.sampleRate != null) audioConfig.sample_rate = cfg.sampleRate;
	if (opts.speechRate != null) audioConfig.speech_rate = opts.speechRate;
	if (opts.loudnessRate != null) audioConfig.loudness_rate = opts.loudnessRate;
	if (opts.pitchRate != null) audioConfig.pitch_rate = opts.pitchRate;
	if (Object.keys(audioConfig).length > 0) body.audio_config = audioConfig;
	if (opts.include.length > 0) body.include = [...opts.include];
	if (cfg.watermark != null) body.watermark = cfg.watermark;
	if (task === "dubbing") {
		const dubbingConfig = { target_language: opts.targetLanguage };
		if (opts.glossaries.length > 0) dubbingConfig.glossaries = opts.glossaries.map(({ source, target }) => ({ source, target }));
		if (opts.customSubtitle) dubbingConfig.custom_subtitle = { format: "srt", url: opts.customSubtitle };
		if (opts.dialogueEnhancement) dubbingConfig.dialogue_enhancement = opts.dialogueEnhancement;
		body.dubbing_config = dubbingConfig;
	}
	return body;
}

async function callSeedAudioApi(cfg, body, signal) {
	let response;
	try {
		response = await fetch(cfg.seedAudioUrl, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${cfg.seedAudioApiKey}` },
			body: JSON.stringify(body),
			signal,
		});
	} catch (err) {
		if (signal?.aborted) fail(`request aborted or timed out after ${cfg.timeoutSec}s`);
		fail(`request failed — ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!response.ok) {
		fail(`Seed-Audio request failed (${await httpErrorMessage(response)})`);
	}
	const json = await decodeJson(response);
	if (json?.error) {
		const error = json.error;
		const detail = typeof error === "string" ? error : [error.code, error.message ?? JSON.stringify(error)].filter(Boolean).join(": ");
		fail(`Seed-Audio request failed — ${String(detail).slice(0, 500)}`);
	}
	return json;
}

/**
 * Walks a subtitles node of the response and collects every URL with a label
 * (the key / format it was stored under, e.g. "srt" or "jsonl"). Tolerates the
 * `{ "srt": "url", "jsonl": "url" }`, `{ srt: { url }, jsonl: { url } }` and
 * `[{ format, url }]` spellings.
 */
function collectSubtitleUrls(node, out, label = "") {
	if (typeof node === "string") {
		if (node) out.push({ label, url: node });
		return;
	}
	if (Array.isArray(node)) {
		node.forEach((item, index) => collectSubtitleUrls(item, out, item?.format ? String(item.format) : `${label}.${index + 1}`));
		return;
	}
	if (node && typeof node === "object") {
		if (typeof node.url === "string" && node.url) {
			out.push({ label: node.format ? String(node.format) : label, url: node.url });
			return;
		}
		for (const [key, value] of Object.entries(node)) collectSubtitleUrls(value, out, label ? `${label}.${key}` : key);
	}
}

function subtitleExtension(label, url) {
	const text = `${label} ${url}`.toLowerCase();
	if (/\.jsonl(\?|$)|jsonl/.test(text)) return ".jsonl";
	if (/\.srt(\?|$)|\bsrt\b/.test(text)) return ".srt";
	const ext = path.extname(url.split(/[?#]/)[0]);
	return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : ".txt";
}

/** `content.video_url` / `content.subtitles` / `content.subtitles_source` of an Ark response, as plain URLs. */
function parseSeedAudioResponse(json) {
	const content = (json && typeof json.content === "object" && json.content) || {};
	const audios = (Array.isArray(content.audios) ? content.audios : [])
		.map((item) => (typeof item === "string" ? item : item?.url))
		.filter((url) => typeof url === "string" && url);
	const videoUrl = typeof content.video_url === "string" ? content.video_url : content.video_url?.url;
	const subtitles = [];
	collectSubtitleUrls(content.subtitles, subtitles);
	const subtitlesSource = [];
	collectSubtitleUrls(content.subtitles_source, subtitlesSource);
	const usage = json?.usage && typeof json.usage === "object" ? json.usage : {};
	return {
		audios,
		video: typeof videoUrl === "string" && videoUrl ? videoUrl : null,
		subtitles: subtitles.map(({ label, url }) => ({ label, url, ext: subtitleExtension(label, url) })),
		subtitlesSource: subtitlesSource.map(({ label, url }) => ({ label: `source ${label}`, url, ext: subtitleExtension(label, url) })),
		durationMs: typeof usage.duration_ms === "number" ? usage.duration_ms : undefined,
		finalDurationMs: typeof usage.final_duration_ms === "number" ? usage.final_duration_ms : undefined,
		outputFormat: typeof json?.output_format === "string" ? json.output_format : undefined,
	};
}

async function decodeJson(response) {
	try {
		return await response.json();
	} catch (err) {
		fail(`failed to decode response — ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** `HTTP <status> — <the server's error message or raw body>` for a non-2xx JSON response. */
async function httpErrorMessage(response) {
	let message = `HTTP ${response.status}`;
	try {
		const text = await response.text();
		try {
			const parsed = JSON.parse(text);
			message += ` — ${String(parsed?.error?.message ?? text).slice(0, 500)}`;
		} catch {
			if (text) message += ` — ${text.slice(0, 500)}`;
		}
	} catch {
		// status-only error
	}
	return message;
}

function extFromUrl(url) {
	const ext = path.extname(url.split(/[?#]/)[0]);
	return /^\.[a-z0-9]{1,5}$/i.test(ext) ? ext.toLowerCase() : undefined;
}

/**
 * Downloads one temporary artifact URL from the response — with a bare fetch
 * and never the Authorization header, since the URLs are pre-signed and the
 * key must not leak to the storage host — and saves it content-addressed.
 */
async function downloadArtifact(url, { kind, label, ext, audioDir, signal, timeoutSec }) {
	let response;
	try {
		response = await fetch(url, { signal });
	} catch (err) {
		if (signal?.aborted) fail(`${kind} download aborted or timed out after ${timeoutSec}s`);
		fail(`failed to download generated ${kind} — ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!response.ok) fail(`failed to download generated ${kind} (HTTP ${response.status})`);
	const bytes = Buffer.from(await response.arrayBuffer());
	const mimeType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
	let resolvedExt = ext;
	if (kind === "audio") {
		resolvedExt = ext ?? AUDIO_EXT_BY_MIME[mimeType] ?? extFromUrl(url) ?? ".wav";
	} else if (kind === "video") {
		resolvedExt = VIDEO_EXT_BY_MIME[mimeType] ?? extFromUrl(url) ?? ext ?? ".mp4";
	}
	return { kind, label, filePath: saveBytes(bytes, resolvedExt, audioDir), outputPath: undefined, bytes: bytes.length };
}

async function processSeedAudioResponse(cfg, json, signal) {
	const parsed = parseSeedAudioResponse(json);
	if (parsed.audios.length === 0) fail("response contained no audio URLs (content.audios)");
	const options = { audioDir: cfg.audioDir, signal, timeoutSec: cfg.timeoutSec };
	const audioExt = AUDIO_EXT_BY_FORMAT[parsed.outputFormat ?? cfg.format] ?? undefined;
	const saved = [];
	for (const url of parsed.audios) {
		saved.push(await downloadArtifact(url, { ...options, kind: "audio", label: "audio", ext: audioExt }));
	}
	const attachments = [];
	if (parsed.video) {
		attachments.push(await downloadArtifact(parsed.video, { ...options, kind: "video", label: "video", ext: ".mp4" }));
	}
	for (const subtitle of [...parsed.subtitles, ...parsed.subtitlesSource]) {
		attachments.push(await downloadArtifact(subtitle.url, { ...options, kind: "subtitle", label: subtitle.label, ext: subtitle.ext }));
	}
	return { saved, attachments, lyrics: undefined, interactionId: undefined, durationMs: parsed.durationMs, finalDurationMs: parsed.finalDurationMs };
}

async function runSeedAudio(cfg, opts, signal) {
	const plan = planSeedAudio(cfg, opts);
	const materials = resolveSeedAudioMaterials(plan.materials);
	const body = buildSeedAudioBody(seedAudioModelId(cfg.model), cfg, opts, plan.task, materials);
	const results = await Promise.allSettled(Array.from({ length: opts.n ?? 1 }, () => callSeedAudioApi(cfg, body, signal)));
	const failed = results.find((result) => result.status === "rejected");
	if (failed) throw failed.reason;
	const processed = [];
	for (const { value: json } of results) processed.push(await processSeedAudioResponse(cfg, json, signal));
	return processed;
}

// =============================================================================
// Output
// =============================================================================

/**
 * Copies the saved files to the user-requested --output path. A single
 * artifact: the path may be a file (created, parents auto-created) or an
 * existing/trailing-slash directory. Several artifacts (several audio files
 * and/or a video / subtitles): the path must be a directory (created if
 * missing); pointing at an existing file only warns. A path identical to the
 * audio dir is the no-op of copying onto itself and is skipped silently.
 * Existing files at the targets are overwritten. Copy problems never abort the
 * run: the generation already succeeded and the canonical files exist, so they
 * are collected as warnings instead of discarding the marker lines.
 */
function copyToOutput(artifacts, rawOutput, audioDir) {
	const warnings = [];
	const outPath = expandPath(rawOutput);
	if (outPath === audioDir) return warnings;
	const copy = (artifact, target) => {
		if (path.resolve(target) === path.resolve(artifact.filePath)) return;
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(artifact.filePath, target);
		artifact.outputPath = target;
	};
	if (artifacts.length === 1) {
		let target = outPath;
		let isDir = false;
		try {
			isDir = fs.statSync(outPath).isDirectory();
		} catch {
			// not there yet — that's fine, we may create it
		}
		const wantsDir = isDir || /[\\/]$/.test(rawOutput.trim());
		if (wantsDir) target = path.join(outPath, path.basename(artifacts[0].filePath));
		try {
			copy(artifacts[0], target);
		} catch (err) {
			warnings.push(`--output copy to \`${target}\` failed — ${err instanceof Error ? err.message : String(err)}`);
		}
		return warnings;
	}
	let isFile = false;
	try {
		isFile = fs.statSync(outPath).isFile();
	} catch {
		// not there yet
	}
	if (isFile) {
		warnings.push("--output points to an existing file but the request produced several files; pass a directory instead");
		return warnings;
	}
	try {
		fs.mkdirSync(outPath, { recursive: true });
		for (const artifact of artifacts) copy(artifact, path.join(outPath, path.basename(artifact.filePath)));
	} catch (err) {
		warnings.push(`--output copy to \`${outPath}\` failed — ${err instanceof Error ? err.message : String(err)}`);
	}
	return warnings;
}

/**
 * Human summary first (model, paths, lyrics / interaction id / billed
 * duration, attached video and subtitles, warnings), then one marker line per
 * audio file at the very end so the lines survive shell-tool truncation.
 */
function printReport(cfg, results, warnings) {
	const audios = results.flatMap((result) => result.saved);
	const attachments = results.flatMap((result) => result.attachments);
	console.log(`audiogen: generated ${audios.length} audio file${audios.length === 1 ? "" : "s"} (model ${cfg.model})`);
	for (const audio of audios) {
		console.log(`Saved to ${audio.filePath}`);
		if (audio.outputPath) console.log(`Also saved to ${audio.outputPath}`);
	}
	for (const attachment of attachments) {
		console.log(`${attachment.kind === "video" ? "Video" : `Subtitles (${attachment.label})`}: ${attachment.filePath}`);
		if (attachment.outputPath) console.log(`Also saved to ${attachment.outputPath}`);
	}
	results.forEach((result, index) => {
		const prefix = results.length > 1 ? ` (${index + 1})` : "";
		if (result.interactionId) console.log(`Interaction ID${prefix}: ${result.interactionId}`);
		if (result.durationMs != null) {
			const final = result.finalDurationMs != null && result.finalDurationMs !== result.durationMs ? ` (final ${result.finalDurationMs} ms)` : "";
			console.log(`Billed duration${prefix}: ${result.durationMs} ms${final}`);
		} else if (result.finalDurationMs != null) {
			console.log(`Billed duration${prefix}: ${result.finalDurationMs} ms`);
		}
		if (result.lyrics) console.log(`Lyrics${prefix}:\n${result.lyrics}`);
	});
	// A failed --output copy must not discard the markers of an already-
	// successful generation — report it as a warning instead.
	for (const message of warnings) {
		console.error(`audiogen: warning: ${message}`);
		console.log(`Warning: ${message}`);
	}
	// Markers reference the canonical audio-dir copies only, so the same
	// audio is never announced twice.
	for (const audio of audios) console.log(`${MARKER} ${audio.filePath}`);
}

// =============================================================================
// CLI
// =============================================================================

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const cfg = loadConfig(opts.overrides);
	cfg.timeoutSec = opts.timeoutSec ?? DEFAULT_TIMEOUT_SEC;

	const dubbing = typeof opts.dubbingVideo === "string" && opts.dubbingVideo.trim();
	if (!dubbing && (typeof opts.prompt !== "string" || !opts.prompt.trim())) {
		fail(detectSeedAudioTask(opts) === "separate" ? "prompt is required with --separate (describe how to split the audio)" : "prompt is required (see --help)");
	}

	// Model routing: lyria-* ids take the Interactions API, seed-audio-* the
	// Ark contents-generations API; anything else fails fast.
	const route = routeModel(cfg.model);
	if (!route) {
		fail(
			`unsupported model \`${cfg.model}\` — expected a Lyria id (lyria-3.5, lyria-3-clip-preview, lyria-4; optional models/, gemini/ or vertex_ai/ prefix) or a Seed-Audio 1.5 id (seed-audio-1.5 / doubao-seed-audio-1-5-261128; optional volcengine/, ark/ or doubao/ prefix)`,
		);
	}
	if (route === "lyria") checkLyriaFlags(opts);
	else checkSeedAudioFlags(opts);
	const apiKey = route === "lyria" ? cfg.geminiApiKey : cfg.seedAudioApiKey;
	if (!apiKey) {
		fail(
			route === "lyria"
				? `no Gemini API key configured — set geminiApiKey or apiKey in ~/.pi/agent/${CONFIG_FILENAME} (or PI_AUDIOGEN_GEMINI_API_KEY / PI_AUDIOGEN_API_KEY / GEMINI_API_KEY / GOOGLE_API_KEY)`
				: `no Ark API key configured — set seedAudioApiKey or apiKey in ~/.pi/agent/${CONFIG_FILENAME} (or PI_AUDIOGEN_SEED_AUDIO_API_KEY / PI_AUDIOGEN_API_KEY / ARK_API_KEY)`,
		);
	}

	const signal = AbortSignal.timeout(cfg.timeoutSec * 1000);
	const results = route === "lyria" ? await runLyria(cfg, opts, signal) : await runSeedAudio(cfg, opts, signal);

	const warnings = [];
	if (typeof opts.output === "string" && opts.output.trim()) {
		const artifacts = [...results.flatMap((result) => result.saved), ...results.flatMap((result) => result.attachments)];
		warnings.push(...copyToOutput(artifacts, opts.output, cfg.audioDir));
	}
	printReport(cfg, results, warnings);
}

function isMainModule() {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		// realpath on both sides: node resolves the main module through
		// symlinks, and pi may install the package through one.
		return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMainModule()) {
	main().catch((err) => {
		if (err instanceof CliExit) {
			// fail()/--help already printed; just carry the exit code.
			process.exitCode = err.exitCode;
			return;
		}
		console.error(`audiogen: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	});
}

// Pure helpers exported for the test suite (importing the module never runs main()).
export {
	buildLyriaBody,
	buildSeedAudioBody,
	collectRecentImages,
	detectSeedAudioTask,
	expandPath,
	extractInteractionAudio,
	extractInteractionText,
	isLyria4Model,
	isLyriaClipModel,
	loadConfig,
	lyriaModelId,
	parseArgs,
	parseSeedAudioResponse,
	planLyria,
	planSeedAudio,
	resolveAudioDir,
	resolveGeminiBaseUrl,
	resolveSeedAudioUrl,
	routeModel,
	saveBytes,
	seedAudioModelId,
	subtitleExtension,
	USAGE,
};
