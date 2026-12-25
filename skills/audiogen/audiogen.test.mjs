import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The CLI never runs main() on import (import.meta.url guard), so its pure
// helpers are imported directly; the end-to-end paths run it as a subprocess.
// fileURLToPath instead of import.meta.dirname keeps the suite on Node >= 18.
import * as audiogen from "./scripts/audiogen.mjs";

const CLI_PATH = fileURLToPath(new URL("./scripts/audiogen.mjs", import.meta.url));
const MP3_BLOCK = { type: "audio", mime_type: "audio/mpeg", data: "SUQzAAAAAAA=" }; // "ID3" header bytes (9 bytes decoded)
const WAV_BLOCK = { type: "audio", mime_type: "audio/wav", data: "UklGRg==" }; // "RIFF" (4 bytes)
const TINY_PNG_B64 = "iVBORw0KGgo="; // PNG signature bytes — enough for the reference paths (8 bytes decoded)
const TINY_WAV_B64 = "UklGRg==";
const DOWNLOAD_BYTES = Buffer.from("downloaded-artifact-bytes");
const UNREACHABLE_GEMINI_BASE_URL = "http://127.0.0.1:1/v1beta"; // fail-fast paths never reach fetch; this guarantees no real API traffic if one ever does
const UNREACHABLE_SEED_AUDIO_URL = "http://127.0.0.1:1/api/v3/contents/generations";
const CLI_WATCHDOG_MS = 30_000;
const LYRIA_MODEL = "lyria-3.5";
const SEED_MODEL = "doubao-seed-audio-1-5-261128";
const MARKER = /^PI_AUDIOGEN_FILE (.+)$/gm;

/**
 * Env for a CLI run: every inherited PI_AUDIOGEN_* var, vendor key and session
 * var is stripped so the developer's shell cannot leak into the assertions, and
 * HOME is redirected into the temp workspace so the CLI never touches the real
 * ~/.pi. os.homedir() reads USERPROFILE on Windows and ignores HOME, so both are
 * redirected.
 */
function cleanEnv(dir, extra = {}) {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (
			key.startsWith("PI_AUDIOGEN_") ||
			key === "GEMINI_API_KEY" ||
			key === "GOOGLE_API_KEY" ||
			key === "ARK_API_KEY" ||
			key === "PI_SESSION_FILE" ||
			key === "PI_CODING_AGENT_DIR"
		) {
			delete env[key];
		}
	}
	return {
		...env,
		HOME: dir,
		USERPROFILE: dir,
		PI_CODING_AGENT_DIR: dir,
		PI_AUDIOGEN_API_KEY: "test-key",
		PI_AUDIOGEN_GEMINI_BASE_URL: UNREACHABLE_GEMINI_BASE_URL,
		PI_AUDIOGEN_SEED_AUDIO_URL: UNREACHABLE_SEED_AUDIO_URL,
		...extra,
	};
}

/** Isolated agent dir (config file lives at its root); caller removes it. */
function makeWorkspace(config) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audiogen-test-"));
	if (config) fs.writeFileSync(path.join(dir, "pi-model-audio.json"), JSON.stringify(config));
	return dir;
}

function removeWorkspace(dir) {
	fs.rmSync(dir, { recursive: true, force: true });
}

function runNode(args, env, cwd = env.PI_CODING_AGENT_DIR) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { cwd, env });
		let stdout = "";
		let stderr = "";
		// A hung CLI must not hang the suite forever. unref() keeps the timer
		// from holding the process open on its own.
		const watchdog = setTimeout(() => child.kill("SIGKILL"), CLI_WATCHDOG_MS);
		watchdog.unref();
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", (err) => {
			clearTimeout(watchdog);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(watchdog);
			resolve({ code, stdout, stderr });
		});
	});
}

function runCli(args, env, cwd) {
	return runNode([CLI_PATH, ...args], env, cwd);
}

const DOWNLOAD_TYPES = {
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".opus": "audio/ogg",
	".pcm": "application/octet-stream",
	".mp4": "video/mp4",
	".srt": "application/x-subrip",
	".jsonl": "application/jsonl",
};

/**
 * Records every request. GET /files/<name> serves DOWNLOAD_BYTES so response
 * URLs can point back at the stub (the download headers are recorded to prove
 * no Authorization header is sent). POSTs ending in /interactions get the
 * Interactions API shape, everything else the Ark shape; either may be
 * overridden with a body, or a function `(request, origin)` returning a body
 * or `{ status, body }`.
 */
async function startStubServer({ interactions, seedAudio } = {}) {
	const requests = [];
	const downloads = [];
	const server = http.createServer((req, res) => {
		if (req.method === "GET") {
			downloads.push({ path: req.url, headers: req.headers });
			const ext = path.extname(req.url.split("?")[0]);
			const body = Buffer.from(DOWNLOAD_BYTES);
			res.writeHead(200, { "content-type": DOWNLOAD_TYPES[ext] ?? "application/octet-stream", "content-length": String(body.length) });
			res.end(body);
			return;
		}
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", () => {
			let body = null;
			try {
				body = JSON.parse(raw);
			} catch {
				body = null;
			}
			const request = { method: req.method, path: req.url, headers: req.headers, body, raw };
			requests.push(request);
			const reply = resolveReply(req.url.endsWith("/interactions") ? interactions : seedAudio, request, origin);
			res.writeHead(reply.status, { "content-type": "application/json" });
			res.end(JSON.stringify(reply.body));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${server.address().port}`;
	return {
		geminiBaseUrl: `${origin}/v1beta`,
		seedAudioUrl: `${origin}/api/v3/contents/generations`,
		origin,
		requests,
		downloads,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

function resolveReply(handler, request, origin) {
	if (typeof handler === "function") {
		const reply = handler(request, origin);
		return reply && typeof reply === "object" && Object.hasOwn(reply, "body") ? reply : { status: 200, body: reply };
	}
	return { status: 200, body: handler ?? (request.path.endsWith("/interactions") ? lyriaJson() : seedAudioJson(origin)) };
}

/** A minimal Interactions API (Api-Revision 2026-05-20) response: one model_output step with `content`, empty outputs. */
function lyriaJson(content = [MP3_BLOCK], extra = {}) {
	return { id: "interaction-1", model: LYRIA_MODEL, status: "completed", steps: [{ type: "model_output", content }], outputs: [], ...extra };
}

/**
 * An Ark contents-generations response: `audios` (one URL per requested track),
 * an optional dubbed video, target-language subtitles and source-language
 * subtitles — every URL points at the stub's /files/ handler.
 */
function seedAudioJson(origin, { audios = ["a1.wav"], video = false, subtitles = [], subtitlesSource = [], extra = {} } = {}) {
	const file = (name) => `${origin}/files/${name}`;
	const content = { audios: audios.map((name) => ({ url: file(name) })) };
	if (video) content.video_url = file("dubbed.mp4");
	if (subtitles.length > 0) content.subtitles = Object.fromEntries(subtitles.map((ext) => [ext === "srt" ? "srt" : "jsonl", { url: file(`subs.${ext}`) }]));
	if (subtitlesSource.length > 0) content.subtitles_source = Object.fromEntries(subtitlesSource.map((ext) => [ext, file(`subs-source.${ext}`)]));
	return {
		id: "req-1",
		model: SEED_MODEL,
		content,
		output_format: "wav",
		audio_config: { sample_rate: 44100 },
		created: 1779348818,
		usage: { duration_ms: 5000, final_duration_ms: 4800 },
		...extra,
	};
}

/** Resolves a `config` / `env` test option: a plain value, or a function of the stub's origin. */
function resolveAgainst(value, stubBaseUrl) {
	return typeof value === "function" ? value(stubBaseUrl) : value;
}

/**
 * Runs one generation against a fresh stub server; returns the result, the raw
 * requests, the parsed bodies, the downloads and whatever `inspect` returned.
 * `inspect` runs after the CLI exits but before the temp workspace is deleted,
 * so on-disk assertions (the saved audio) have to happen inside it.
 */
async function generate({
	args = [],
	prompt = "a calm piano piece",
	config,
	env = {},
	geminiBasePath = "/v1beta",
	seedAudioPath = "/api/v3/contents/generations",
	interactions,
	seedAudio,
	inspect,
	output,
} = {}) {
	const server = await startStubServer({ interactions, seedAudio });
	const dir = makeWorkspace(resolveAgainst(config, server.origin));
	try {
		const argv = prompt == null ? [...args] : ["--prompt", prompt, ...args];
		if (output) argv.push("--output", output);
		const result = await runCli(
			argv,
			cleanEnv(dir, {
				PI_AUDIOGEN_GEMINI_BASE_URL: `${server.origin}${geminiBasePath}`,
				PI_AUDIOGEN_SEED_AUDIO_URL: `${server.origin}${seedAudioPath}`,
				...resolveAgainst(env, server.origin),
			}),
		);
		return {
			result,
			dir,
			requests: server.requests,
			sent: server.requests.map((request) => request.body),
			downloads: server.downloads,
			inspected: inspect ? inspect({ dir, result }) : undefined,
		};
	} finally {
		await server.close();
		removeWorkspace(dir);
	}
}

/** One Lyria generation against the stub (Interactions responder by default). */
function lyria({ args = [], env = {}, ...rest } = {}) {
	return generate({
		...rest,
		args: ["--model", LYRIA_MODEL, ...args],
		// Pinned so x-goog-api-key assertions are deterministic; pass an empty
		// PI_AUDIOGEN_GEMINI_API_KEY to exercise the fallback chain.
		env: (stub) => ({ PI_AUDIOGEN_GEMINI_API_KEY: "gemini-test-key", ...resolveAgainst(env, stub) }),
	});
}

/** One Seed-Audio 1.5 generation against the stub (Ark responder by default). */
function seed({ args = [], env = {}, ...rest } = {}) {
	return generate({
		...rest,
		args: ["--model", "seed-audio-1.5", ...args],
		env: (stub) => ({ PI_AUDIOGEN_SEED_AUDIO_API_KEY: "ark-test-key", ...resolveAgainst(env, stub) }),
	});
}

/** Runs a path that must fail (or exit) before any request is made. */
async function runWithoutServer(args, extraEnv = {}, config) {
	const dir = makeWorkspace(config);
	try {
		return await runCli(args, cleanEnv(dir, extraEnv));
	} finally {
		removeWorkspace(dir);
	}
}

/** Every PI_AUDIOGEN_FILE marker path in a stdout, in order. */
function markerFilePaths(stdout) {
	return [...stdout.matchAll(MARKER)].map((match) => match[1]);
}

/** A readable .wav / .png for --audio / --image — the CLI does not decode them. Caller must run cleanup. */
function makeRefFile(name, content = Buffer.from(TINY_WAV_B64, "base64")) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audiogen-ref-"));
	const refPath = path.join(dir, name);
	fs.writeFileSync(refPath, content);
	return { refPath, dir, cleanup: () => removeWorkspace(dir) };
}

/** A session JSONL with one user image block, for --last-images. Caller must run cleanup. */
function makeSessionFile(mimeType = "image/jpeg") {
	const dir = makeWorkspace();
	const sessionFile = path.join(dir, "session.jsonl");
	fs.writeFileSync(
		sessionFile,
		`${JSON.stringify({ id: "m1", type: "message", message: { role: "user", content: [{ type: "image", data: TINY_PNG_B64, mimeType }] } })}\n`,
	);
	return { sessionFile, cleanup: () => removeWorkspace(dir) };
}

/** Calls a pure helper that is expected to fail() and returns the CliExit exit code with the printed stderr line (console.error silenced). */
function captureFail(fn) {
	const original = console.error;
	let printed = "";
	console.error = (message) => {
		printed += `${message}\n`;
	};
	try {
		fn();
	} catch (err) {
		return { exitCode: err.exitCode, printed };
	} finally {
		console.error = original;
	}
	throw new Error("expected the helper to fail()");
}

/** Runs `fn` with process.env entries temporarily overridden (in-process loadConfig tests). */
async function withEnv(overrides, fn) {
	const before = {};
	for (const key of Object.keys(overrides)) {
		before[key] = process.env[key];
		if (overrides[key] === undefined) delete process.env[key];
		else process.env[key] = overrides[key];
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const BASE_ENV = {
	PI_CODING_AGENT_DIR: undefined,
	PI_AUDIOGEN_API_KEY: undefined,
	PI_AUDIOGEN_MODEL: undefined,
	PI_AUDIOGEN_AUDIO_DIR: undefined,
	PI_AUDIOGEN_FORMAT: undefined,
	PI_AUDIOGEN_SAMPLE_RATE: undefined,
	PI_AUDIOGEN_WATERMARK: undefined,
	PI_AUDIOGEN_GEMINI_BASE_URL: undefined,
	PI_AUDIOGEN_GEMINI_API_KEY: undefined,
	PI_AUDIOGEN_SEED_AUDIO_URL: undefined,
	PI_AUDIOGEN_SEED_AUDIO_API_KEY: undefined,
	GEMINI_API_KEY: undefined,
	GOOGLE_API_KEY: undefined,
	ARK_API_KEY: undefined,
	HOME: undefined,
};

// =============================================================================
// --help / routing
// =============================================================================

test("--help prints usage and exits 0", async () => {
	const { code, stdout } = await runWithoutServer(["--help"]);
	assert.equal(code, 0);
	assert.match(stdout, /Usage:/);
	for (const flag of [
		"--audio-dir",
		"--speaker",
		"--separate",
		"--dubbing-video",
		"--target-language",
		"--glossary",
		"--custom-subtitle",
		"--dialogue-enhancement",
		"--previous-interaction-id",
		"--format",
		"--sample-rate",
		"--speech-rate",
		"--include",
		"--no-watermark",
		"--last-images",
		"-o, --output",
	]) {
		assert.match(stdout, new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `--help documents ${flag}`);
	}
	for (const envVar of [
		"PI_AUDIOGEN_AUDIO_DIR",
		"PI_AUDIOGEN_API_KEY",
		"PI_AUDIOGEN_MODEL",
		"PI_AUDIOGEN_GEMINI_BASE_URL",
		"PI_AUDIOGEN_GEMINI_API_KEY",
		"PI_AUDIOGEN_SEED_AUDIO_URL",
		"PI_AUDIOGEN_SEED_AUDIO_API_KEY",
		"PI_AUDIOGEN_FORMAT",
		"PI_AUDIOGEN_SAMPLE_RATE",
		"PI_AUDIOGEN_WATERMARK",
	]) {
		assert.ok(stdout.includes(envVar), `--help documents ${envVar}`);
	}
	assert.match(stdout, /Api-Revision 2026-05-20/);
	assert.match(stdout, /PI_AUDIOGEN_FILE <path>/);
});

test("an unknown flag or a missing value fails before any request", async () => {
	const unknown = await runWithoutServer(["--prompt", "x", "--bogus"]);
	assert.equal(unknown.code, 1);
	assert.match(unknown.stderr, /unknown argument `--bogus`/);

	const missing = await runWithoutServer(["--prompt", "x", "--model"]);
	assert.equal(missing.code, 1);
	assert.match(missing.stderr, /--model requires a value/);
});

test("model routing: Lyria, Seed-Audio (with prefixes and short aliases) and unsupported ids", () => {
	const lyriaIds = ["lyria-3.5", "lyria-3-clip-preview", "lyria-4", "models/lyria-4", "gemini/lyria-3.5", "vertex_ai/lyria-3-pro-preview", "Lyria-4"];
	const seedIds = [
		"seed-audio-1.5",
		"seed-audio-1-5",
		"doubao-seed-audio-1.5",
		"doubao-seed-audio-1-5-261128",
		"volcengine/seed-audio-1.5",
		"ark/doubao-seed-audio-1-5-261128",
		"doubao/seed-audio-1-5",
		"SEED-AUDIO-1.5",
	];
	const otherIds = ["gpt-image-2.6-sunburst", "gemini-nano-banana-3", "dall-e-3", "tts-1", "seedance-1-0-pro", "seed-music", "lyra-3.5"];
	for (const id of lyriaIds) assert.equal(audiogen.routeModel(id), "lyria", id);
	for (const id of seedIds) assert.equal(audiogen.routeModel(id), "seed-audio", id);
	for (const id of otherIds) assert.equal(audiogen.routeModel(id), null, id);
});

test("the request model id strips routing prefixes: models/ for Lyria (gemini/ vertex_ai/ kept), volcengine/ ark/ doubao/ for Seed-Audio", () => {
	assert.equal(audiogen.lyriaModelId("models/lyria-3.5"), "lyria-3.5");
	assert.equal(audiogen.lyriaModelId("Models/lyria-4"), "lyria-4");
	assert.equal(audiogen.lyriaModelId("gemini/lyria-3.5"), "gemini/lyria-3.5");
	assert.equal(audiogen.lyriaModelId("vertex_ai/lyria-3-pro-preview"), "vertex_ai/lyria-3-pro-preview");
	assert.equal(audiogen.isLyria4Model("models/lyria-4"), true);
	assert.equal(audiogen.isLyria4Model("lyria-3.5"), false);
	assert.equal(audiogen.isLyriaClipModel("models/lyria-3-clip-preview"), true);
	assert.equal(audiogen.isLyriaClipModel("lyria-3.5"), false);
	assert.equal(audiogen.isLyriaClipModel("lyria-4"), false);
});

test("Seed-Audio short aliases normalize to doubao-seed-audio-1-5-261128; full ids pass through after prefix stripping", () => {
	for (const id of ["seed-audio-1.5", "seed-audio-1-5", "doubao-seed-audio-1.5", "doubao-seed-audio-1-5", "volcengine/seed-audio-1.5", "ark/seed-audio-1-5", "doubao/seed-audio-1.5"]) {
		assert.equal(audiogen.seedAudioModelId(id), SEED_MODEL, id);
	}
	assert.equal(audiogen.seedAudioModelId("doubao-seed-audio-1-5-261128"), SEED_MODEL);
	assert.equal(audiogen.seedAudioModelId("volcengine/doubao-seed-audio-1-5-261128"), SEED_MODEL);
	assert.equal(audiogen.seedAudioModelId("ark/doubao-seed-audio-1-5-261128"), SEED_MODEL);
	// A doubao/ routing prefix must not lose the mandatory doubao- model prefix.
	assert.equal(audiogen.seedAudioModelId("doubao/seed-audio-1-5-261128"), SEED_MODEL);
});

test("an unsupported model id fails before any request and lists the supported patterns", async () => {
	const { code, stderr } = await runWithoutServer(["--prompt", "x", "--model", "gpt-image-2.6-sunburst"]);
	assert.equal(code, 1);
	assert.match(stderr, /unsupported model `gpt-image-2\.6-sunburst`/);
	assert.match(stderr, /lyria-3\.5.*lyria-3-clip-preview.*lyria-4/);
	assert.match(stderr, /seed-audio-1\.5 \/ doubao-seed-audio-1-5-261128/);
	assert.doesNotMatch(stderr, /request failed/);
});

test("a missing prompt fails before any request (except for --dubbing-video)", async () => {
	const { code, stderr } = await runWithoutServer(["--model", LYRIA_MODEL]);
	assert.equal(code, 1);
	assert.match(stderr, /prompt is required \(see --help\)/);

	const separate = await runWithoutServer(["--model", "seed-audio-1.5", "--separate", "https://example.com/mix.wav"]);
	assert.equal(separate.code, 1);
	assert.match(separate.stderr, /prompt is required with --separate/);
});

test("a missing API key fails before any request with the places to configure it", async () => {
	const lyriaNoKey = await runWithoutServer(["--prompt", "x", "--model", LYRIA_MODEL], { PI_AUDIOGEN_API_KEY: "" });
	assert.equal(lyriaNoKey.code, 1);
	assert.match(lyriaNoKey.stderr, /no Gemini API key configured/);
	assert.match(lyriaNoKey.stderr, /geminiApiKey.*PI_AUDIOGEN_GEMINI_API_KEY.*GEMINI_API_KEY.*GOOGLE_API_KEY/);

	const seedNoKey = await runWithoutServer(["--prompt", "x", "--model", "seed-audio-1.5"], { PI_AUDIOGEN_API_KEY: "", ARK_API_KEY: "" });
	assert.equal(seedNoKey.code, 1);
	assert.match(seedNoKey.stderr, /no Ark API key configured/);
	assert.match(seedNoKey.stderr, /seedAudioApiKey.*PI_AUDIOGEN_SEED_AUDIO_API_KEY.*ARK_API_KEY/);
});

// =============================================================================
// configuration: paths, precedence, derivation
// =============================================================================

test("expandPath expands ~ and $VAR / ${VAR}, resolves relative to the cwd, and leaves absolute paths alone", async () => {
	await withEnv({ ...BASE_ENV, AUDIOGEN_TEST_USER: "alice" }, () => {
		const cwd = path.join(os.tmpdir(), "cwd");
		assert.equal(audiogen.expandPath("~", cwd), os.homedir());
		assert.equal(audiogen.expandPath("~/audio", cwd), path.join(os.homedir(), "audio"));
		assert.equal(audiogen.expandPath("audio/$AUDIOGEN_TEST_USER", cwd), path.join(cwd, "audio", "alice"));
		assert.equal(audiogen.expandPath("./out/${AUDIOGEN_TEST_USER}/x", cwd), path.join(cwd, "out", "alice", "x"));
		assert.equal(audiogen.expandPath("/srv/audio", cwd), "/srv/audio");
		assert.equal(audiogen.expandPath(" /srv/audio ", cwd), "/srv/audio");
		// Unset variables expand to nothing.
		assert.equal(audiogen.expandPath("/srv/$AUDIOGEN_UNSET_VAR/audio", cwd), "/srv/audio");
	});
});

test("resolveAudioDir: --audio-dir > PI_AUDIOGEN_AUDIO_DIR > config audioDir > ~/.pi/audio; non-string config fails", async () => {
	await withEnv({ ...BASE_ENV }, () => {
		const defaultDir = audiogen.resolveAudioDir(undefined, undefined, undefined);
		assert.equal(defaultDir, path.join(os.homedir(), ".pi", "audio"));
		assert.equal(audiogen.resolveAudioDir("/from-flag", "/from-env", "/from-config"), "/from-flag");
		assert.equal(audiogen.resolveAudioDir("", "/from-env", "/from-config"), "/from-env");
		assert.equal(audiogen.resolveAudioDir(undefined, "  ", "/from-config"), "/from-config");
		assert.equal(audiogen.resolveAudioDir(undefined, undefined, "~/audio"), path.join(os.homedir(), "audio"));
		const invalid = captureFail(() => audiogen.resolveAudioDir(undefined, undefined, 42));
		assert.equal(invalid.exitCode, 1);
		assert.equal(invalid.printed, "audiogen: audioDir must be a string (got `42`)\n");
	});
});

test("the default audio dir is ~/.pi/audio and is created on save", async () => {
	const { result, inspected } = await lyria({
		inspect: ({ dir, result: cli }) => {
			const filePath = markerFilePaths(cli.stdout)[0];
			return { filePath, relative: path.relative(dir, filePath), bytes: fs.readFileSync(filePath).length };
		},
	});
	assert.equal(result.code, 0, result.stderr);
	assert.equal(inspected.relative, path.join(".pi", "audio", path.basename(inspected.filePath)));
	assert.equal(inspected.bytes, 8); // MP3_BLOCK ("ID3" + 5 zero bytes) decodes to 8 bytes
	assert.equal(path.extname(inspected.filePath), ".mp3");
});

test("config audioDir supports ~/ and $VAR; PI_AUDIOGEN_AUDIO_DIR and --audio-dir override it; relative --audio-dir resolves against the cwd", async () => {
	const fromConfig = await lyria({
		config: { audioDir: "~/audio/$AUDIOGEN_TEST_USER" },
		env: { AUDIOGEN_TEST_USER: "alice" },
		inspect: ({ dir, result: cli }) => path.relative(dir, markerFilePaths(cli.stdout)[0]),
	});
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.inspected, path.join("audio", "alice", path.basename(fromConfig.inspected)));

	const fromEnv = await lyria({
		config: { audioDir: "~/audio/from-config" },
		env: { PI_AUDIOGEN_AUDIO_DIR: "~/audio/from-env" },
		inspect: ({ dir, result: cli }) => path.relative(dir, markerFilePaths(cli.stdout)[0]),
	});
	assert.equal(fromEnv.result.code, 0, fromEnv.result.stderr);
	assert.equal(fromEnv.inspected, path.join("audio", "from-env", path.basename(fromEnv.inspected)));

	// The flag beats the env var; a relative --audio-dir resolves against the cwd.
	const cwd = makeWorkspace();
	const server = await startStubServer();
	try {
		const result = await runCli(
			["--prompt", "x", "--model", LYRIA_MODEL, "--audio-dir", "rel/out"],
			cleanEnv(cwd, { PI_AUDIOGEN_GEMINI_BASE_URL: server.geminiBaseUrl, PI_AUDIOGEN_GEMINI_API_KEY: "gemini-test-key", PI_AUDIOGEN_AUDIO_DIR: "~/audio/from-env" }),
			cwd,
		);
		assert.equal(result.code, 0, result.stderr);
		const marker = markerFilePaths(result.stdout)[0];
		assert.equal(path.dirname(marker), path.join(cwd, "rel", "out"));
		assert.ok(fs.existsSync(marker));
	} finally {
		await server.close();
		removeWorkspace(cwd);
	}
});

test("a non-string config audioDir fails before any request", async () => {
	const { code, stderr } = await runWithoutServer(["--prompt", "x"], {}, { audioDir: 42 });
	assert.equal(code, 1);
	assert.match(stderr, /audioDir must be a string \(got `42`\)/);
});

test("geminiBaseUrl resolution: explicit override (trailing slashes stripped) or official Google default", () => {
	const cases = [
		["", "https://generativelanguage.googleapis.com/v1beta"],
		["   ", "https://generativelanguage.googleapis.com/v1beta"],
		["https://gw.example.com/v1beta/", "https://gw.example.com/v1beta"],
		["https://gw.example.com/google///", "https://gw.example.com/google"],
	];
	for (const [explicit, expected] of cases) {
		assert.equal(audiogen.resolveGeminiBaseUrl(explicit), expected, explicit);
	}
	assert.equal(audiogen.resolveGeminiBaseUrl(), "https://generativelanguage.googleapis.com/v1beta");
});

test("seedAudioUrl resolution: explicit override (trailing slashes stripped) or official Ark default", () => {
	const cases = [
		["", "https://ark.cn-beijing.volces.com/api/v3/contents/generations"],
		["   ", "https://ark.cn-beijing.volces.com/api/v3/contents/generations"],
		["https://ark.ap-southeast.bytepluses.com/api/v3/contents/generations/", "https://ark.ap-southeast.bytepluses.com/api/v3/contents/generations"],
		["https://gw.example.com/volcengine/api/v3/contents/generations///", "https://gw.example.com/volcengine/api/v3/contents/generations"],
	];
	for (const [explicit, expected] of cases) {
		assert.equal(audiogen.resolveSeedAudioUrl(explicit), expected, explicit);
	}
	assert.equal(audiogen.resolveSeedAudioUrl(), "https://ark.cn-beijing.volces.com/api/v3/contents/generations");
});

test("loadConfig precedence: CLI flag > env > config > default, with $VAR references in secrets and paths", async () => {
	const dir = makeWorkspace({
		apiKey: "${AUDIOGEN_TEST_CONFIG_KEY}",
		model: "models/lyria-3-clip-preview",
		audioDir: "~/config-audio",
		geminiBaseUrl: "https://config.example.com/v1beta/",
		geminiApiKey: "$AUDIOGEN_TEST_GEMINI_KEY",
		seedAudioUrl: "https://config.example.com/volcengine/api/v3/contents/generations/",
		seedAudioApiKey: "${AUDIOGEN_TEST_ARK_KEY}",
		format: "mp3",
		sampleRate: "24000",
		watermark: true,
	});
	try {
		await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: dir, AUDIOGEN_TEST_CONFIG_KEY: "config-key", AUDIOGEN_TEST_GEMINI_KEY: "gemini-config", AUDIOGEN_TEST_ARK_KEY: "ark-config" }, async () => {
			const cfg = audiogen.loadConfig({});
			assert.equal(cfg.apiKey, "config-key");
			assert.equal(cfg.model, "models/lyria-3-clip-preview");
			assert.equal(cfg.audioDir, path.join(os.homedir(), "config-audio"));
			assert.equal(cfg.geminiApiKey, "gemini-config");
			assert.equal(cfg.seedAudioApiKey, "ark-config");
			assert.equal(cfg.geminiBaseUrl, "https://config.example.com/v1beta");
			assert.equal(cfg.seedAudioUrl, "https://config.example.com/volcengine/api/v3/contents/generations");
			assert.equal(cfg.format, "mp3");
			assert.equal(cfg.sampleRate, 24000);
			assert.equal(cfg.watermark, true);

			const fromEnv = audiogen.loadConfig({}, {
				PI_AUDIOGEN_GEMINI_BASE_URL: "https://env.example.com/v1beta",
				PI_AUDIOGEN_SEED_AUDIO_URL: "https://env.example.com/ark/generations",
				PI_AUDIOGEN_MODEL: "seed-audio-1.5",
				PI_AUDIOGEN_AUDIO_DIR: "~/env-audio",
				PI_AUDIOGEN_FORMAT: " WAV ",
				PI_AUDIOGEN_SAMPLE_RATE: "48000",
				PI_AUDIOGEN_WATERMARK: "false",
			});
			assert.equal(fromEnv.model, "seed-audio-1.5");
			assert.equal(fromEnv.audioDir, path.join(os.homedir(), "env-audio"));
			assert.equal(fromEnv.format, "wav");
			assert.equal(fromEnv.sampleRate, 48000);
			assert.equal(fromEnv.watermark, false);
			assert.equal(fromEnv.geminiBaseUrl, "https://env.example.com/v1beta");
			assert.equal(fromEnv.seedAudioUrl, "https://env.example.com/ark/generations");

			const fromFlag = audiogen.loadConfig({ model: "lyria-4", format: "ogg_opus", sampleRate: "8000", watermark: true, audioDir: "/flag/audio" }, {
				PI_AUDIOGEN_MODEL: "seed-audio-1.5",
				PI_AUDIOGEN_FORMAT: "mp3",
				PI_AUDIOGEN_SAMPLE_RATE: "48000",
				PI_AUDIOGEN_WATERMARK: "false",
				PI_AUDIOGEN_AUDIO_DIR: "/env/audio",
			});
			assert.equal(fromFlag.model, "lyria-4");
			assert.equal(fromFlag.geminiBaseUrl, "https://config.example.com/v1beta");
			assert.equal(fromFlag.seedAudioUrl, "https://config.example.com/volcengine/api/v3/contents/generations");
			assert.equal(fromFlag.format, "ogg_opus");
			assert.equal(fromFlag.sampleRate, 8000);
			assert.equal(fromFlag.watermark, true);
			assert.equal(fromFlag.audioDir, "/flag/audio");

			// Empty env values fall through to the config file, then the defaults.
			const emptyEnv = audiogen.loadConfig({}, { PI_AUDIOGEN_GEMINI_BASE_URL: "", PI_AUDIOGEN_SEED_AUDIO_URL: "   ", PI_AUDIOGEN_FORMAT: "", PI_AUDIOGEN_SAMPLE_RATE: "  ", PI_AUDIOGEN_WATERMARK: "" });
			assert.equal(emptyEnv.geminiBaseUrl, "https://config.example.com/v1beta");
			assert.equal(emptyEnv.seedAudioUrl, "https://config.example.com/volcengine/api/v3/contents/generations");
			assert.equal(emptyEnv.format, "mp3");
			assert.equal(emptyEnv.sampleRate, 24000);
			assert.equal(emptyEnv.watermark, true);
		});
	} finally {
		removeWorkspace(dir);
	}
	const emptyDir = makeWorkspace();
	try {
		await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: emptyDir }, async () => {
			// Nothing configured at all: official Google & Ark URLs by default.
			const cfg = audiogen.loadConfig({});
			assert.equal(cfg.geminiBaseUrl, "https://generativelanguage.googleapis.com/v1beta");
			assert.equal(cfg.seedAudioUrl, "https://ark.cn-beijing.volces.com/api/v3/contents/generations");
			assert.equal(cfg.model, "lyria-3.5");
			assert.equal(cfg.format, undefined);
			assert.equal(cfg.sampleRate, undefined);
			assert.equal(cfg.watermark, undefined);
			assert.equal(cfg.audioDir, path.join(os.homedir(), ".pi", "audio"));
		});
	} finally {
		removeWorkspace(emptyDir);
	}
});

test("API key fallback chains: geminiApiKey (GEMINI > GOOGLE) and seedAudioApiKey (ARK)", async () => {
	const dir = makeWorkspace({ apiKey: "config-key" });
	try {
		await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: dir, GOOGLE_API_KEY: "google-key" }, async () => {
			assert.equal(audiogen.loadConfig({}).geminiApiKey, "config-key"); // config apiKey beats GOOGLE_API_KEY
			assert.equal(audiogen.loadConfig({}).seedAudioApiKey, "config-key");
		});
		await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: dir, GEMINI_API_KEY: "gemini-env", GOOGLE_API_KEY: "google-key" }, async () => {
			assert.equal(audiogen.loadConfig({}).geminiApiKey, "config-key");
		});
		const noKeyDir = makeWorkspace();
		try {
			await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: noKeyDir, GEMINI_API_KEY: "gemini-env", GOOGLE_API_KEY: "google-key", ARK_API_KEY: "ark-env" }, async () => {
				assert.equal(audiogen.loadConfig({}).geminiApiKey, "gemini-env");
				assert.equal(audiogen.loadConfig({}).seedAudioApiKey, "ark-env");
			});
			await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: noKeyDir, GOOGLE_API_KEY: "google-key" }, async () => {
				assert.equal(audiogen.loadConfig({}).geminiApiKey, "google-key");
				assert.equal(audiogen.loadConfig({}).seedAudioApiKey, "");
			});
		} finally {
			removeWorkspace(noKeyDir);
		}
	} finally {
		removeWorkspace(dir);
	}
});

test("invalid format / sampleRate / watermark values fail before any request, wherever they come from", async () => {
	const flagFormat = await runWithoutServer(["--prompt", "x", "--format", "flac"]);
	assert.equal(flagFormat.code, 1);
	assert.match(flagFormat.stderr, /format must be one of mp3\|wav \(Lyria\) or wav\|mp3\|pcm\|ogg_opus \(Seed-Audio\) \(got `flac`\)/);

	const envFormat = await runWithoutServer(["--prompt", "x"], { PI_AUDIOGEN_FORMAT: "flac" });
	assert.equal(envFormat.code, 1);
	assert.match(envFormat.stderr, /format must be one of .* \(got `flac`\)/);

	const configFormat = await runWithoutServer(["--prompt", "x", "--format", "mp3"], {}, { format: "flac" });
	assert.equal(configFormat.code, 1);
	assert.match(configFormat.stderr, /format must be one of .* \(got `flac`\)/);

	const envRate = await runWithoutServer(["--prompt", "x"], { PI_AUDIOGEN_SAMPLE_RATE: "22050" });
	assert.equal(envRate.code, 1);
	assert.match(envRate.stderr, /sample-rate must be one of 8000\|16000\|24000\|32000\|44100\|48000 \(got `22050`\)/);

	const configWatermark = await runWithoutServer(["--prompt", "x"], {}, { watermark: "yes" });
	assert.equal(configWatermark.code, 1);
	assert.match(configWatermark.stderr, /watermark must be true or false \(got `yes` in config watermark\)/);

	const envWatermark = await runWithoutServer(["--prompt", "x"], { PI_AUDIOGEN_WATERMARK: "1" });
	assert.equal(envWatermark.code, 1);
	assert.match(envWatermark.stderr, /watermark must be true or false \(got `1` in PI_AUDIOGEN_WATERMARK\)/);
});

test("--format and --sample-rate accept =value; --watermark and --no-watermark conflict", async () => {
	const eq = await seed({ args: ["--format=mp3", "--sample-rate=32000"] });
	assert.equal(eq.result.code, 0, eq.result.stderr);
	assert.equal(eq.sent[0].output_format, "mp3");
	assert.equal(eq.sent[0].audio_config.sample_rate, 32000);

	const conflict = await runWithoutServer(["--prompt", "x", "--model", "seed-audio-1.5", "--watermark", "--no-watermark"]);
	assert.equal(conflict.code, 1);
	assert.match(conflict.stderr, /provide only one of --watermark or --no-watermark/);
});

// =============================================================================
// Lyria channel (Interactions API)
// =============================================================================

test("Lyria: a Gemini model id posts to {geminiBaseUrl}/interactions with x-goog-api-key + Api-Revision and no Authorization header", async () => {
	const { result, requests, sent } = await lyria();
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].method, "POST");
	assert.equal(requests[0].path, "/v1beta/interactions");
	assert.equal(requests[0].headers["x-goog-api-key"], "gemini-test-key");
	assert.equal(requests[0].headers["api-revision"], "2026-05-20");
	assert.equal(requests[0].headers["authorization"], undefined);
	assert.match(requests[0].headers["content-type"], /^application\/json/);
	// Minimal request: a plain-string prompt, no response_format.
	assert.deepEqual(sent[0], { model: LYRIA_MODEL, input: "a calm piano piece" });
});

test("Lyria: geminiBaseUrl (config) and PI_AUDIOGEN_GEMINI_BASE_URL (env) override the official URL; trailing slashes are stripped", async () => {
	const fromConfig = await lyria({
		config: (origin) => ({ geminiBaseUrl: `${origin}/google/` }),
		env: () => ({ PI_AUDIOGEN_GEMINI_BASE_URL: "" }),
	});
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.requests[0].path, "/google/interactions");

	const fromEnv = await lyria({
		config: (origin) => ({ geminiBaseUrl: `${origin}/from-config` }),
		env: (origin) => ({ PI_AUDIOGEN_GEMINI_BASE_URL: `${origin}/from-env/` }),
	});
	assert.equal(fromEnv.result.code, 0, fromEnv.result.stderr);
	assert.equal(fromEnv.requests[0].path, "/from-env/interactions");
});

test("Lyria: the Gemini API key resolves PI_AUDIOGEN_GEMINI_API_KEY > geminiApiKey > PI_AUDIOGEN_API_KEY > apiKey > GEMINI_API_KEY > GOOGLE_API_KEY", async () => {
	// The chain in precedence order, lowest first: each row adds the next source on top.
	const precedence = [
		{ name: "GOOGLE_API_KEY", config: {}, env: { PI_AUDIOGEN_GEMINI_API_KEY: "", PI_AUDIOGEN_API_KEY: "", GOOGLE_API_KEY: "google-key" }, expected: "google-key" },
		{ name: "GEMINI_API_KEY", config: {}, env: { PI_AUDIOGEN_GEMINI_API_KEY: "", PI_AUDIOGEN_API_KEY: "", GEMINI_API_KEY: "gemini-env-key", GOOGLE_API_KEY: "google-key" }, expected: "gemini-env-key" },
		{ name: "config apiKey ($VAR)", config: { apiKey: "${AUDIOGEN_CONFIG_KEY}" }, env: { PI_AUDIOGEN_GEMINI_API_KEY: "", PI_AUDIOGEN_API_KEY: "", AUDIOGEN_CONFIG_KEY: "config-openai-key" }, expected: "config-openai-key" },
		{ name: "PI_AUDIOGEN_API_KEY", config: { apiKey: "config-openai-key" }, env: { PI_AUDIOGEN_GEMINI_API_KEY: "", PI_AUDIOGEN_API_KEY: "env-openai-key" }, expected: "env-openai-key" },
		{ name: "config geminiApiKey", config: { apiKey: "config-openai-key", geminiApiKey: "${AUDIOGEN_GEMINI_KEY}" }, env: { PI_AUDIOGEN_GEMINI_API_KEY: "", PI_AUDIOGEN_API_KEY: "env-openai-key", AUDIOGEN_GEMINI_KEY: "config-gemini-key" }, expected: "config-gemini-key" },
		{ name: "PI_AUDIOGEN_GEMINI_API_KEY", config: { geminiApiKey: "config-gemini-key" }, env: { PI_AUDIOGEN_GEMINI_API_KEY: "env-gemini-key" }, expected: "env-gemini-key" },
	];
	for (const { name, config, env, expected } of precedence) {
		const { result, requests } = await lyria({ config, env });
		assert.equal(result.code, 0, `${name}: ${result.stderr}`);
		assert.equal(requests[0].headers["x-goog-api-key"], expected, name);
	}
});

test("Lyria: the config file model routes too; models/ is dropped from the body while gemini/ and vertex_ai/ are kept", async () => {
	const fromConfig = await generate({ config: { model: "models/lyria-3-clip-preview" }, env: { PI_AUDIOGEN_GEMINI_API_KEY: "gemini-test-key" } });
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.requests[0].path, "/v1beta/interactions");
	assert.equal(fromConfig.sent[0].model, "lyria-3-clip-preview");

	for (const model of ["gemini/lyria-3.5", "vertex_ai/lyria-3.5"]) {
		const { result, sent } = await lyria({ args: ["--model", model] });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(sent[0].model, model);
	}
});

test("Lyria: stdout prints the summary, lyrics and Interaction ID, and ends with one PI_AUDIOGEN_FILE marker", async () => {
	const { result, inspected } = await lyria({
		interactions: lyriaJson([{ type: "text", text: "[Verse] quiet morning light" }, { type: "text", text: "[Chorus] we drive" }, MP3_BLOCK]),
		inspect: ({ result: cli }) => fs.existsSync(markerFilePaths(cli.stdout)[0]),
	});
	assert.equal(result.code, 0, result.stderr);
	assert.match(result.stdout, /^audiogen: generated 1 audio file \(model lyria-3\.5\)$/m);
	assert.match(result.stdout, new RegExp(`^Saved to ${markerFilePaths(result.stdout)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
	assert.match(result.stdout, /^Interaction ID: interaction-1$/m);
	assert.match(result.stdout, /^Lyrics:\n\[Verse\] quiet morning light\n\[Chorus\] we drive$/m);
	const lines = result.stdout.trimEnd().split("\n");
	assert.equal(lines[lines.length - 1], `PI_AUDIOGEN_FILE ${markerFilePaths(result.stdout)[0]}`, "the marker is the last line");
	assert.equal(markerFilePaths(result.stdout).length, 1);
	assert.equal(inspected, true);
	assert.equal(result.stderr, "");
});

test("Lyria: --format wav sends response_format audio/wav and the saved file follows the returned mime type", async () => {
	const { result, sent, inspected } = await lyria({
		args: ["--format", "wav"],
		interactions: lyriaJson([WAV_BLOCK]),
		inspect: ({ result: cli }) => path.extname(markerFilePaths(cli.stdout)[0]),
	});
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(sent[0].response_format, { type: "audio", mime_type: "audio/wav" });
	assert.equal(inspected, ".wav");
});

test("Lyria: config format / PI_AUDIOGEN_FORMAT apply, and the flag beats the env var", async () => {
	const fromConfig = await lyria({ config: { format: "wav" } });
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.deepEqual(fromConfig.sent[0].response_format, { type: "audio", mime_type: "audio/wav" });

	const fromEnv = await lyria({ env: { PI_AUDIOGEN_FORMAT: " WAV " } });
	assert.equal(fromEnv.result.code, 0, fromEnv.result.stderr);
	assert.deepEqual(fromEnv.sent[0].response_format, { type: "audio", mime_type: "audio/wav" });

	const flagWins = await lyria({ args: ["--format", "mp3"], env: { PI_AUDIOGEN_FORMAT: "wav" } });
	assert.equal(flagWins.result.code, 0, flagWins.result.stderr);
	assert.equal(Object.hasOwn(flagWins.sent[0], "response_format"), false);
});

test("Lyria: --image sends base64 image blocks after the text block, as JSON", async () => {
	const ref = makeRefFile("ref.png", Buffer.from(TINY_PNG_B64, "base64"));
	try {
		const { result, requests, sent } = await lyria({ args: ["--image", ref.refPath, "--image", ref.refPath] });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(requests[0].path, "/v1beta/interactions");
		assert.match(requests[0].headers["content-type"], /^application\/json/);
		const image = { type: "image", mime_type: "image/png", data: TINY_PNG_B64 };
		assert.deepEqual(sent[0], { model: LYRIA_MODEL, input: [{ type: "text", text: "a calm piano piece" }, image, image] });
	} finally {
		ref.cleanup();
	}
});

test("Lyria: --last-images sends the last N conversation images (oldest first) and cannot be combined with --image", async () => {
	const session = makeSessionFile("image/jpeg");
	try {
		const { result, sent } = await lyria({ args: ["--last-images", "1"], env: { PI_SESSION_FILE: session.sessionFile } });
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(sent[0].input, [{ type: "text", text: "a calm piano piece" }, { type: "image", mime_type: "image/jpeg", data: TINY_PNG_B64 }]);
	} finally {
		session.cleanup();
	}
	const ref = makeRefFile("ref.png", Buffer.from(TINY_PNG_B64, "base64"));
	try {
		const mixed = await lyria({ args: ["--image", ref.refPath, "--last-images", "1"] });
		assert.equal(mixed.result.code, 1);
		assert.match(mixed.result.stderr, /provide only one of --image or --last-images/);
		assert.equal(mixed.requests.length, 0);
	} finally {
		ref.cleanup();
	}
	const noSession = await lyria({ args: ["--last-images", "1"], env: { PI_SESSION_FILE: "" } });
	assert.equal(noSession.result.code, 1);
	assert.match(noSession.result.stderr, /--last-images requires PI_SESSION_FILE/);
});

test("Lyria: lyria-4 takes one instrumental --audio reference as an inline audio block and --previous-interaction-id", async () => {
	const ref = makeRefFile("accompaniment.wav");
	try {
		const { result, sent } = await lyria({ args: ["--model", "lyria-4", "--audio", ref.refPath, "--previous-interaction-id", "abc123"] });
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(sent[0], {
			model: "lyria-4",
			input: [
				{ type: "text", text: "a calm piano piece" },
				{ type: "audio", mime_type: "audio/wav", data: TINY_WAV_B64 },
			],
			previous_interaction_id: "abc123",
		});
		const mp3 = makeRefFile("accompaniment.mp3");
		try {
			const asMp3 = await lyria({ args: ["--model", "lyria-4", "--audio", mp3.refPath] });
			assert.equal(asMp3.result.code, 0, asMp3.result.stderr);
			assert.equal(asMp3.sent[0].input[1].mime_type, "audio/mpeg");
			assert.equal(Object.hasOwn(asMp3.sent[0], "previous_interaction_id"), false);
		} finally {
			mp3.cleanup();
		}
		const badType = makeRefFile("accompaniment.flac");
		try {
			const flac = await lyria({ args: ["--model", "lyria-4", "--audio", badType.refPath] });
			assert.equal(flac.result.code, 1);
			assert.match(flac.result.stderr, /unsupported audio type for .*\.flac` \(expected wav\/mp3\)/);
			assert.equal(flac.requests.length, 0);
		} finally {
			badType.cleanup();
		}
	} finally {
		ref.cleanup();
	}
});

test("Lyria: --n runs that many parallel Interactions requests and marks every audio file", async () => {
	const { result, requests } = await lyria({ args: ["--n", "2"] });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests.length, 2);
	assert.ok(requests.every(({ method, path: requestPath }) => method === "POST" && requestPath === "/v1beta/interactions"));
	assert.match(result.stdout, /generated 2 audio files/);
	assert.equal(markerFilePaths(result.stdout).length, 2);
	assert.match(result.stdout, /^Interaction ID \(1\): interaction-1$/m);
	assert.match(result.stdout, /^Interaction ID \(2\): interaction-1$/m);
});

test("Lyria response parsing: only model_output steps count, outputs is the fallback, data: URLs and mimeType are tolerated", async () => {
	const multi = await lyria({
		interactions: lyriaJson([{ type: "text", text: "here you go" }, WAV_BLOCK, MP3_BLOCK], {
			steps: [
				{ type: "thought", content: [{ type: "audio", mime_type: "audio/mpeg", data: "AAAA" }] },
				{ type: "model_output", content: [{ type: "text", text: "here you go" }, WAV_BLOCK, MP3_BLOCK] },
			],
		}),
		inspect: ({ result: cli }) => markerFilePaths(cli.stdout).map((filePath) => ({ ext: path.extname(filePath), bytes: fs.readFileSync(filePath).length })),
	});
	assert.equal(multi.result.code, 0, multi.result.stderr);
	assert.match(multi.result.stdout, /generated 2 audio files/);
	assert.deepEqual(multi.inspected.map(({ ext }) => ext), [".wav", ".mp3"]);
	assert.deepEqual(multi.inspected.map(({ bytes }) => bytes), [4, 8]);

	const odd = await lyria({
		interactions: lyriaJson([
			{ type: "audio", mime_type: "audio/wav", data: "" },
			{ type: "audio", data: "data:audio/wav;base64,UklGRg==" },
			{ type: "audio", mimeType: "audio/mpeg", data: "SUQzAAAAAAA=" },
		]),
		inspect: ({ result: cli }) => markerFilePaths(cli.stdout).map((filePath) => path.extname(filePath)),
	});
	assert.equal(odd.result.code, 0, odd.result.stderr);
	assert.deepEqual(odd.inspected, [".wav", ".mp3"]);

	const fallback = await lyria({ interactions: lyriaJson([{ type: "text", text: "done" }], { outputs: [MP3_BLOCK] }) });
	assert.equal(fallback.result.code, 0, fallback.result.stderr);
	assert.equal(markerFilePaths(fallback.result.stdout).length, 1);
	const ignored = await lyria({ interactions: lyriaJson([WAV_BLOCK], { outputs: [MP3_BLOCK, MP3_BLOCK] }) });
	assert.equal(markerFilePaths(ignored.result.stdout).length, 1);
});

test("Lyria failures: a failed / erroneous interaction, an HTTP error and a response without audio all exit 1 without markers", async () => {
	for (const extra of [
		{ status: "failed", error: { message: "Blocked by the safety filter" } },
		{ status: "error", error: { message: "Model overloaded" } },
		{ error: { message: "No error status, just an error object" } },
		{ status: "completed", errors: [{ code: "prohibited_content", message: "Vocals detected in the uploaded audio" }] },
	]) {
		const { result, requests } = await lyria({ interactions: lyriaJson([], extra) });
		assert.equal(result.code, 1, JSON.stringify(extra));
		assert.match(result.stderr, /Lyria interaction failed/);
		assert.equal(markerFilePaths(result.stdout).length, 0);
		assert.equal(requests.length, 1);
	}
	const http = await lyria({ interactions: () => ({ status: 400, body: { error: { code: 400, message: "Invalid prompt" } } }) });
	assert.equal(http.result.code, 1);
	assert.match(http.result.stderr, /Lyria request failed \(HTTP 400 — Invalid prompt\)/);
	assert.equal(markerFilePaths(http.result.stdout).length, 0);

	const silent = await lyria({ interactions: lyriaJson([], { steps: [{ type: "model_output", content: [{ type: "text", text: "I cannot help with that" }] }] }) });
	assert.equal(silent.result.code, 1);
	assert.match(silent.result.stderr, /response contained no audio data \(status completed; model text: I cannot help with that\)/);
	assert.equal(markerFilePaths(silent.result.stdout).length, 0);
});

test("Lyria guards: Seed-Audio-only flags fail fast on a Lyria model; the config values are ignored", async () => {
	const cases = [
		{ args: ["--speaker", "zh_female_vv_uranus_bigtts"], error: /--speaker applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--video", "https://example.com/v.mp4"], error: /--video applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--separate", "https://example.com/mix.wav"], error: /--separate applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--dubbing-video", "https://example.com/v.mp4", "--target-language", "fr"], error: /--dubbing-video applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--sample-rate", "24000"], error: /--sample-rate applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--speech-rate", "10"], error: /--speech-rate applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--include", "subtitles.srt"], error: /--include applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--watermark"], error: /--watermark \/ --no-watermark applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--glossary", "a=b"], error: /--glossary applies to Seed-Audio 1\.5 models only/ },
		{ args: ["--format", "pcm"], error: /--format must be one of mp3\|wav for Lyria models \(got `pcm`\)/ },
		{ args: ["--model", "lyria-3-clip-preview", "--format", "wav"], error: /`lyria-3-clip-preview` outputs MP3 only — --format wav is not supported/ },
		{ args: ["--audio", "/tmp/ref.wav"], error: /--audio instrumental references are supported on lyria-4 only \(got `lyria-3\.5`\)/ },
		{ args: ["--previous-interaction-id", "abc"], error: /--previous-interaction-id applies to lyria-4 only/ },
		{ args: ["--model", "lyria-4", "--image", "/tmp/ref.png"], error: /--image \/ --last-images are supported on lyria-3\.5 and lyria-3-clip-preview only; lyria-4 accepts text and one instrumental --audio reference/ },
	];
	for (const { args, error } of cases) {
		const { result, requests } = await lyria({ args });
		assert.equal(result.code, 1, `${args.join(" ")}: expected failure`);
		assert.match(result.stderr, error, args.join(" "));
		assert.equal(requests.length, 0, args.join(" "));
	}

	// A Seed-Audio-oriented config file (sampleRate / watermark) is silently ignored for Lyria models.
	const ignored = await lyria({ config: { sampleRate: "24000", watermark: true } });
	assert.equal(ignored.result.code, 0, ignored.result.stderr);
	assert.deepEqual(ignored.sent[0], { model: LYRIA_MODEL, input: "a calm piano piece" });

	const tooManyImages = await runWithoutServer(["--prompt", "x", "--model", LYRIA_MODEL, ...Array.from({ length: 11 }, () => ["--image", "/tmp/a.png"]).flat()]);
	assert.equal(tooManyImages.code, 1);
	assert.match(tooManyImages.stderr, /--image may be given at most 10 times for Lyria models/);
});

// =============================================================================
// Seed-Audio 1.5 channel (Ark contents/generations)
// =============================================================================

test("Seed-Audio: the short alias posts to {seedAudioUrl} with a Bearer key and a minimal body", async () => {
	const { result, requests, sent, downloads } = await seed();
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].method, "POST");
	assert.equal(requests[0].path, "/api/v3/contents/generations");
	assert.equal(requests[0].headers["authorization"], "Bearer ark-test-key");
	assert.match(requests[0].headers["content-type"], /^application\/json/);
	assert.deepEqual(sent[0], { model: SEED_MODEL, content: [{ type: "text", text: "a calm piano piece" }] });
	// The artifact URL is downloaded with a bare fetch — never the Authorization header.
	assert.equal(downloads.length, 1);
	assert.equal(downloads[0].headers.authorization, undefined);
	assert.equal(downloads[0].path, "/files/a1.wav");
});

test("Seed-Audio: seedAudioUrl (config) and PI_AUDIOGEN_SEED_AUDIO_URL (env) override the official URL; trailing slashes are stripped", async () => {
	const fromConfig = await seed({
		config: (origin) => ({ seedAudioUrl: `${origin}/volcengine/api/v3/contents/generations/` }),
		env: () => ({ PI_AUDIOGEN_SEED_AUDIO_URL: "" }),
	});
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.requests[0].path, "/volcengine/api/v3/contents/generations");

	const fromEnv = await seed({
		config: (origin) => ({ seedAudioUrl: `${origin}/from-config` }),
		env: (origin) => ({ PI_AUDIOGEN_SEED_AUDIO_URL: `${origin}/from-env/` }),
	});
	assert.equal(fromEnv.result.code, 0, fromEnv.result.stderr);
	assert.equal(fromEnv.requests[0].path, "/from-env");
});

test("Seed-Audio: the Ark API key resolves PI_AUDIOGEN_SEED_AUDIO_API_KEY > seedAudioApiKey > PI_AUDIOGEN_API_KEY > apiKey > ARK_API_KEY", async () => {
	const precedence = [
		{ name: "ARK_API_KEY", config: {}, env: { PI_AUDIOGEN_SEED_AUDIO_API_KEY: "", PI_AUDIOGEN_API_KEY: "", ARK_API_KEY: "ark-env-key" }, expected: "ark-env-key" },
		{ name: "config apiKey ($VAR)", config: { apiKey: "${AUDIOGEN_CONFIG_KEY}" }, env: { PI_AUDIOGEN_SEED_AUDIO_API_KEY: "", PI_AUDIOGEN_API_KEY: "", AUDIOGEN_CONFIG_KEY: "config-key" }, expected: "config-key" },
		{ name: "PI_AUDIOGEN_API_KEY", config: { apiKey: "config-key" }, env: { PI_AUDIOGEN_SEED_AUDIO_API_KEY: "", PI_AUDIOGEN_API_KEY: "env-key" }, expected: "env-key" },
		{ name: "config seedAudioApiKey", config: { apiKey: "config-key", seedAudioApiKey: "$AUDIOGEN_ARK_KEY" }, env: { PI_AUDIOGEN_SEED_AUDIO_API_KEY: "", PI_AUDIOGEN_API_KEY: "env-key", AUDIOGEN_ARK_KEY: "config-ark-key" }, expected: "config-ark-key" },
		{ name: "PI_AUDIOGEN_SEED_AUDIO_API_KEY", config: { seedAudioApiKey: "config-ark-key" }, env: { PI_AUDIOGEN_SEED_AUDIO_API_KEY: "env-ark-key" }, expected: "env-ark-key" },
	];
	for (const { name, config, env, expected } of precedence) {
		const { result, requests } = await seed({ config, env });
		assert.equal(result.code, 0, `${name}: ${result.stderr}`);
		assert.equal(requests[0].headers["authorization"], `Bearer ${expected}`, name);
	}
});

test("Seed-Audio: full model ids pass through after prefix stripping", async () => {
	for (const [model, expected] of [
		["doubao-seed-audio-1-5-261128", SEED_MODEL],
		["volcengine/doubao-seed-audio-1-5-261128", SEED_MODEL],
		["ark/seed-audio-1-5", SEED_MODEL],
		["doubao-seed-audio-1.5", SEED_MODEL],
	]) {
		const { result, sent } = await seed({ args: ["--model", model] });
		assert.equal(result.code, 0, `${model}: ${result.stderr}`);
		assert.equal(sent[0].model, expected, model);
	}
});

test("Seed-Audio text-to-audio: output_format, sample_rate, rates, include and watermark go into the body", async () => {
	const { result, sent } = await seed({
		args: ["--format", "mp3", "--sample-rate", "24000", "--speech-rate", "20", "--loudness-rate", "-10", "--pitch-rate", "3", "--watermark", "--include", "subtitles.srt", "--include", "subtitles.jsonl,subtitles.srt"],
	});
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(sent[0], {
		model: SEED_MODEL,
		content: [{ type: "text", text: "a calm piano piece" }],
		output_format: "mp3",
		audio_config: { sample_rate: 24000, speech_rate: 20, loudness_rate: -10, pitch_rate: 3 },
		include: ["subtitles.srt", "subtitles.jsonl"],
		watermark: true,
	});
});

test("Seed-Audio: --no-watermark, config watermark and config format apply; ogg_opus only allows 48000 Hz", async () => {
	const noWatermark = await seed({ args: ["--no-watermark"] });
	assert.equal(noWatermark.result.code, 0, noWatermark.result.stderr);
	assert.equal(noWatermark.sent[0].watermark, false);
	assert.equal(Object.hasOwn(noWatermark.sent[0], "output_format"), false);

	const fromConfig = await seed({ config: { watermark: true, format: "mp3" } });
	assert.equal(fromConfig.result.code, 0, fromConfig.result.stderr);
	assert.equal(fromConfig.sent[0].watermark, true);
	assert.equal(fromConfig.sent[0].output_format, "mp3");

	const envWatermark = await seed({ env: { PI_AUDIOGEN_WATERMARK: "TRUE" } });
	assert.equal(envWatermark.result.code, 0, envWatermark.result.stderr);
	assert.equal(envWatermark.sent[0].watermark, true);

	const opus = await seed({ args: ["--format", "ogg_opus", "--sample-rate", "48000"] });
	assert.equal(opus.result.code, 0, opus.result.stderr);
	assert.equal(opus.sent[0].output_format, "ogg_opus");
	assert.equal(opus.sent[0].audio_config.sample_rate, 48000);

	const badOpus = await seed({ args: ["--format", "ogg_opus", "--sample-rate", "24000"] });
	assert.equal(badOpus.result.code, 1);
	assert.match(badOpus.result.stderr, /ogg_opus output only supports --sample-rate 48000 \(got `24000`\)/);
	assert.equal(badOpus.requests.length, 0);
});

test("Seed-Audio reference task: local audios become data URIs, speakers get speaker://, URLs pass through, video takes reference_video", async () => {
	const ref = makeRefFile("voice.wav");
	try {
		const { result, sent } = await seed({
			args: [
				"--audio", ref.refPath,
				"--speaker", "zh_female_vv_uranus_bigtts",
				"--audio", "https://cdn.example.com/voice2.mp3",
				"--speaker", "speaker://zh_male_x",
				"--video", "https://cdn.example.com/clip.mp4",
				"--include", "video_url,subtitles.srt",
			],
		});
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(sent[0], {
			model: SEED_MODEL,
			content: [
				{ type: "text", text: "a calm piano piece" },
				{ type: "audio_url", audio_url: { url: `data:audio/wav;base64,${TINY_WAV_B64}` }, role: "reference_audio" },
				{ type: "audio_url", audio_url: { url: "speaker://zh_female_vv_uranus_bigtts" }, role: "reference_audio" },
				{ type: "audio_url", audio_url: { url: "https://cdn.example.com/voice2.mp3" }, role: "reference_audio" },
				{ type: "audio_url", audio_url: { url: "speaker://zh_male_x" }, role: "reference_audio" },
				{ type: "video_url", video_url: { url: "https://cdn.example.com/clip.mp4" }, role: "reference_video" },
			],
			include: ["video_url", "subtitles.srt"],
		});
	} finally {
		ref.cleanup();
	}
});

test("Seed-Audio reference task: one local image or --last-images 1 becomes reference_image", async () => {
	const ref = makeRefFile("person.jpg", Buffer.from(TINY_PNG_B64, "base64"));
	try {
		const { result, sent } = await seed({ args: ["--image", ref.refPath] });
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(sent[0].content, [
			{ type: "text", text: "a calm piano piece" },
			{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${TINY_PNG_B64}` }, role: "reference_image" },
		]);
	} finally {
		ref.cleanup();
	}
	const session = makeSessionFile("image/png");
	try {
		const { result, sent } = await seed({ args: ["--last-images", "1"], env: { PI_SESSION_FILE: session.sessionFile } });
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(sent[0].content[1], { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` }, role: "reference_image" });
	} finally {
		session.cleanup();
	}
	const url = await seed({ args: ["--image", "https://cdn.example.com/person.webp"] });
	assert.equal(url.result.code, 0, url.result.stderr);
	assert.equal(url.sent[0].content[1].image_url.url, "https://cdn.example.com/person.webp");
});

test("Seed-Audio material limits: tos:// is rejected; oversized local audios / images / videos fail before any request", async () => {
	const tos = await seed({ args: ["--audio", "tos://bucket/voice.wav"] });
	assert.equal(tos.result.code, 1);
	assert.match(tos.result.stderr, /tos:\/\/ URIs are not supported — pass an http\(s\):\/\/ URL or a local file path instead/);
	assert.equal(tos.requests.length, 0);

	const big = makeRefFile("big.wav");
	try {
		fs.truncateSync(big.refPath, 15 * 1024 * 1024 + 1); // 1 byte over the 15MB reference-audio limit (sparse file, never read)
		const oversized = await seed({ args: ["--audio", big.refPath] });
		assert.equal(oversized.result.code, 1);
		assert.match(oversized.result.stderr, /referenced audio `.*big\.wav` is 15\.0MB, over the 15MB reference audio limit/);
		assert.equal(oversized.requests.length, 0);

		// A separate_audio may be up to 90MB.
		const separate = await seed({ args: ["--separate", big.refPath] });
		assert.equal(separate.result.code, 0, separate.result.stderr);
		assert.equal(separate.sent[0].content[1].role, "separate_audio");

		fs.truncateSync(big.refPath, 90 * 1024 * 1024 + 1);
		const oversizedSeparate = await seed({ args: ["--separate", big.refPath] });
		assert.equal(oversizedSeparate.result.code, 1);
		assert.match(oversizedSeparate.result.stderr, /over the 90MB separate audio limit/);

		const bigImage = makeRefFile("big.png");
		try {
			fs.truncateSync(bigImage.refPath, 10 * 1024 * 1024 + 1);
			const oversizedImage = await seed({ args: ["--image", bigImage.refPath] });
			assert.equal(oversizedImage.result.code, 1);
			assert.match(oversizedImage.result.stderr, /over the 10MB reference image limit/);
		} finally {
			bigImage.cleanup();
		}
		const bigVideo = makeRefFile("big.mp4");
		try {
			fs.truncateSync(bigVideo.refPath, 200 * 1024 * 1024 + 1);
			const oversizedVideo = await seed({ args: ["--video", bigVideo.refPath] });
			assert.equal(oversizedVideo.result.code, 1);
			assert.match(oversizedVideo.result.stderr, /over the 200MB reference video limit/);
		} finally {
			bigVideo.cleanup();
		}
	} finally {
		big.cleanup();
	}

	const missing = await seed({ args: ["--audio", "/nonexistent/voice.wav"] });
	assert.equal(missing.result.code, 1);
	assert.match(missing.result.stderr, /unable to read referenced audio `\/nonexistent\/voice\.wav`/);

	const wrongType = makeRefFile("voice.flac");
	try {
		const flac = await seed({ args: ["--audio", wrongType.refPath] });
		assert.equal(flac.result.code, 1);
		assert.match(flac.result.stderr, /unsupported audio type for .* \(expected wav\/mp3\)/);
	} finally {
		wrongType.cleanup();
	}
});

test("Seed-Audio reference task guards: image vs audio/video, quotas, --last-images must be 1, include validity", async () => {
	const cases = [
		{ args: ["--image", "https://x/p.jpg", "--audio", "https://x/a.wav"], error: /--image \/ --last-images cannot be combined with --audio \/ --speaker \/ --video/ },
		{ args: ["--image", "https://x/p.jpg", "--speaker", "zh_female"], error: /--image \/ --last-images cannot be combined with --audio \/ --speaker \/ --video/ },
		{ args: ["--image", "https://x/p.jpg", "--video", "https://x/v.mp4"], error: /--image \/ --last-images cannot be combined with --audio \/ --speaker \/ --video/ },
		{ args: ["--image", "https://x/1.jpg", "--image", "https://x/2.jpg"], error: /--image may be given at most once/ },
		{ args: ["--image", "https://x/1.jpg", "--last-images", "1"], error: /provide only one of --image or --last-images/ },
		{ args: ["--last-images", "2"], error: /--last-images must be 1 for Seed-Audio 1\.5/ },
		{ args: ["--video", "https://x/1.mp4", "--video", "https://x/2.mp4"], error: /--video may be given at most once/ },
		{ args: ["--audio", "https://x/1.wav", "--audio", "https://x/2.wav", "--audio", "https://x/3.wav", "--speaker", "s1", "--speaker", "s2", "--audio", "https://x/4.wav", "--speaker", "s3"], error: /at most 6 reference audios \(--audio \+ --speaker, voices included\) per request \(got 7\)/ },
		{ args: ["--include", "subtitles_source.srt"], error: /--include subtitles_source\.srt is not valid for the text-to-audio task: source-language subtitles are only returned for --dubbing-video/ },
		{ args: ["--include", "video_url"], error: /--include video_url is not valid for the text-to-audio task: video_url is only returned for a task that involves a video/ },
		{ args: ["--audio", "https://x/a.wav", "--include", "video_url"], error: /--include video_url is not valid for the reference task/ },
		{ args: ["--include", "subtitles.vtt"], error: /--include must be one of video_url\|subtitles\.srt\|subtitles\.jsonl\|subtitles_source\.srt\|subtitles_source\.jsonl \(got `subtitles\.vtt`\)/ },
		{ args: ["--previous-interaction-id", "abc"], error: /--previous-interaction-id applies to lyria-4 only/ },
		{ args: ["--speech-rate", "-51"], error: /--speech-rate must be an integer between -50 and 100/ },
		{ args: ["--pitch-rate", "13"], error: /--pitch-rate must be an integer between -12 and 12/ },
	];
	for (const { args, error } of cases) {
		const { result, requests } = await seed({ args });
		assert.equal(result.code, 1, `${args.join(" ")}: expected failure (${result.stdout})`);
		assert.match(result.stderr, error, args.join(" "));
		assert.equal(requests.length, 0, args.join(" "));
	}
	// Six is fine, and video_url is valid once a video is involved.
	const six = await seed({ args: ["--audio", "https://x/1.wav", "--audio", "https://x/2.wav", "--audio", "https://x/3.wav", "--speaker", "s1", "--speaker", "s2", "--audio", "https://x/4.wav", "--video", "https://x/v.mp4", "--include", "video_url"] });
	assert.equal(six.result.code, 0, six.result.stderr);
	assert.equal(six.sent[0].content.filter((item) => item.role === "reference_audio").length, 6);
	assert.deepEqual(six.sent[0].include, ["video_url"]);
});

test("Seed-Audio separation: --separate takes one audio (no speaker://) + prompt, and every other material, --include and the rates are rejected", async () => {
	const ok = await seed({ args: ["--separate", "https://cdn.example.com/mix.wav", "--format", "mp3"] });
	assert.equal(ok.result.code, 0, ok.result.stderr);
	assert.deepEqual(ok.sent[0], {
		model: SEED_MODEL,
		content: [
			{ type: "text", text: "a calm piano piece" },
			{ type: "audio_url", audio_url: { url: "https://cdn.example.com/mix.wav" }, role: "separate_audio" },
		],
		output_format: "mp3",
	});

	const local = makeRefFile("mix.mp3");
	try {
		const fromFile = await seed({ args: ["--separate", local.refPath] });
		assert.equal(fromFile.result.code, 0, fromFile.result.stderr);
		assert.equal(fromFile.sent[0].content[1].audio_url.url, `data:audio/mpeg;base64,${TINY_WAV_B64}`);
	} finally {
		local.cleanup();
	}

	const cases = [
		{ args: ["--separate", "speaker://zh_female"], error: /speaker:\/\/ voice ids are not supported for stem separation/ },
		{ args: ["--separate", "https://x/mix.wav", "--audio", "https://x/ref.wav"], error: /--audio cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--speaker", "zh_female"], error: /--speaker cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--video", "https://x/v.mp4"], error: /--video cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--image", "https://x/p.jpg"], error: /--image cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--dubbing-video", "https://x/v.mp4", "--target-language", "fr"], error: /--separate cannot be combined with --dubbing-video \(video dubbing takes one video/ },
		{ args: ["--separate", "https://x/mix.wav", "--include", "subtitles.srt"], error: /--include cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--speech-rate", "10"], error: /--speech-rate cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--loudness-rate", "10"], error: /--loudness-rate cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--pitch-rate", "1"], error: /--pitch-rate cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--target-language", "fr"], error: /--target-language cannot be combined with --separate/ },
		{ args: ["--separate", "https://x/mix.wav", "--glossary", "a=b"], error: /--glossary cannot be combined with --separate/ },
	];
	for (const { args, error } of cases) {
		const { result, requests } = await seed({ args });
		assert.equal(result.code, 1, `${args.join(" ")}: expected failure`);
		assert.match(result.stderr, error, args.join(" "));
		assert.equal(requests.length, 0, args.join(" "));
	}
});

test("Seed-Audio dubbing: --dubbing-video + --target-language build dubbing_config (glossaries, custom_subtitle, dialogue_enhancement)", async () => {
	const { result, sent } = await seed({
		prompt: null,
		args: [
			"--dubbing-video", "https://cdn.example.com/clip.mp4",
			"--target-language", "fr",
			"--dialogue-enhancement", "medium",
			"--glossary", "方舟=Ark",
			"--glossary", "Pocara=Pocara",
			"--include", "video_url,subtitles.srt,subtitles.jsonl,subtitles_source.srt,subtitles_source.jsonl",
		],
	});
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(sent[0], {
		model: SEED_MODEL,
		content: [{ type: "video_url", video_url: { url: "https://cdn.example.com/clip.mp4" }, role: "dubbing_video" }],
		include: ["video_url", "subtitles.srt", "subtitles.jsonl", "subtitles_source.srt", "subtitles_source.jsonl"],
		dubbing_config: {
			target_language: "fr",
			glossaries: [{ source: "方舟", target: "Ark" }, { source: "Pocara", target: "Pocara" }],
			dialogue_enhancement: "medium",
		},
	});

	const subtitle = await seed({
		prompt: null,
		args: ["--dubbing-video", "https://cdn.example.com/clip.mp4", "--target-language", "en", "--custom-subtitle", "https://cdn.example.com/target.srt"],
	});
	assert.equal(subtitle.result.code, 0, subtitle.result.stderr);
	assert.deepEqual(subtitle.sent[0].dubbing_config, { target_language: "en", custom_subtitle: { format: "srt", url: "https://cdn.example.com/target.srt" } });
});

test("Seed-Audio dubbing guards: target language required; --prompt, other materials, rates and glossary+custom-subtitle are rejected", async () => {
	const cases = [
		{ args: ["--dubbing-video", "https://x/v.mp4"], error: /--dubbing-video requires --target-language <code>/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--audio", "https://x/a.wav"], error: /--audio cannot be combined with --dubbing-video/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--speaker", "zh_female"], error: /--speaker cannot be combined with --dubbing-video/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--video", "https://x/v2.mp4"], error: /--video cannot be combined with --dubbing-video/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--image", "https://x/p.jpg"], error: /--image cannot be combined with --dubbing-video/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--separate", "https://x/mix.wav"], error: /--separate cannot be combined with --dubbing-video/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--speech-rate", "10"], error: /--speech-rate cannot be combined with --dubbing-video/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--pitch-rate", "1"], error: /--pitch-rate cannot be combined with --dubbing-video/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--glossary", "a=b", "--custom-subtitle", "https://x/t.srt"], error: /provide only one of --glossary or --custom-subtitle/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--dialogue-enhancement", "ultra"], error: /dialogue-enhancement must be one of off\|low\|medium\|high \(got `ultra`\)/ },
		{ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", "--glossary", "no-equals-sign"], error: /--glossary must be a "source=target" pair/ },
		{
			args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr", ...Array.from({ length: 21 }, (_, index) => ["--glossary", `s${index}=t${index}`]).flat()],
			error: /--glossary may be given at most 20 times/,
		},
	];
	for (const { args, error } of cases) {
		const { result, requests } = await seed({ args, prompt: null });
		assert.equal(result.code, 1, `${args.join(" ")}: expected failure`);
		assert.match(result.stderr, error, args.join(" "));
		assert.equal(requests.length, 0, args.join(" "));
	}
	const withPrompt = await seed({ args: ["--dubbing-video", "https://x/v.mp4", "--target-language", "fr"] });
	assert.equal(withPrompt.result.code, 1);
	assert.match(withPrompt.result.stderr, /--prompt cannot be combined with --dubbing-video/);
});

test("Seed-Audio separation output: every track of content.audios is downloaded, saved and marked; the billed duration is printed", async () => {
	const { result, downloads, inspected } = await seed({
		args: ["--separate", "https://cdn.example.com/mix.wav"],
		seedAudio: (_request, origin) => seedAudioJson(origin, { audios: ["vocal.wav", "bgm.wav", "sfx.wav"] }),
		inspect: ({ dir, result: cli }) =>
			markerFilePaths(cli.stdout).map((filePath) => ({ relative: path.relative(dir, filePath), bytes: fs.readFileSync(filePath).length, content: fs.readFileSync(filePath, "utf8") })),
	});
	assert.equal(result.code, 0, result.stderr);
	assert.match(result.stdout, /^audiogen: generated 3 audio files \(model seed-audio-1\.5\)$/m);
	assert.equal(markerFilePaths(result.stdout).length, 3);
	assert.equal(downloads.length, 3);
	assert.ok(downloads.every((download) => download.headers.authorization === undefined), "downloads never carry the Authorization header");
	assert.equal(inspected.length, 3);
	for (const track of inspected) {
		assert.equal(track.relative, path.join(".pi", "audio", path.basename(track.relative)));
		assert.equal(track.bytes, DOWNLOAD_BYTES.length);
		assert.equal(track.content, DOWNLOAD_BYTES.toString());
		assert.equal(path.extname(track.relative), ".wav"); // from output_format in the response
	}
	// Identical stub bytes for every track → one content-addressed file, three markers.
	assert.equal(new Set(inspected.map((track) => track.relative)).size, 1);
	assert.match(result.stdout, /^Billed duration: 5000 ms \(final 4800 ms\)$/m);
});

test("Seed-Audio dubbing output: the dubbed video and both subtitle sets are downloaded and reported; markers cover audio only", async () => {
	const { result, downloads, inspected } = await seed({
		prompt: null,
		args: ["--dubbing-video", "https://cdn.example.com/clip.mp4", "--target-language", "fr", "--include", "video_url,subtitles.srt,subtitles_source.srt,subtitles_source.jsonl"],
		seedAudio: (_request, origin) => seedAudioJson(origin, { video: true, subtitles: ["srt"], subtitlesSource: ["srt", "jsonl"] }),
		inspect: ({ dir, result: cli }) => {
			const paths = [...cli.stdout.matchAll(/^(?:Video|Subtitles \([^)]*\)): (.+)$/gm)].map((match) => match[1]);
			return paths.map((filePath) => ({ relative: path.relative(dir, filePath), bytes: fs.readFileSync(filePath).length }));
		},
	});
	assert.equal(result.code, 0, result.stderr);
	assert.equal(downloads.length, 5); // audio + video + 1 subtitle + 2 source subtitles
	assert.ok(downloads.every((download) => download.headers.authorization === undefined));
	assert.match(result.stdout, /^Video: .*\.mp4$/m);
	assert.match(result.stdout, /^Subtitles \(srt\): .*\.srt$/m);
	assert.match(result.stdout, /^Subtitles \(source srt\): .*\.srt$/m);
	assert.match(result.stdout, /^Subtitles \(source jsonl\): .*\.jsonl$/m);
	assert.deepEqual(inspected.map(({ relative }) => path.extname(relative)), [".mp4", ".srt", ".srt", ".jsonl"]);
	assert.ok(inspected.every(({ bytes }) => bytes === DOWNLOAD_BYTES.length));
	assert.equal(markerFilePaths(result.stdout).length, 1, "markers reference audio files only");
});

test("Seed-Audio: --n sends that many requests; --format ogg_opus names the output .opus; no output_format and no format default to .wav", async () => {
	const two = await seed({ args: ["--n", "2"] });
	assert.equal(two.result.code, 0, two.result.stderr);
	assert.equal(two.requests.length, 2);
	assert.equal(markerFilePaths(two.result.stdout).length, 2);
	assert.match(two.result.stdout, /^Billed duration \(1\): 5000 ms \(final 4800 ms\)$/m);

	const opus = await seed({
		args: ["--format", "ogg_opus", "--sample-rate", "48000"],
		seedAudio: (_request, origin) => seedAudioJson(origin, { extra: { output_format: "ogg_opus" } }),
		inspect: ({ result: cli }) => path.extname(markerFilePaths(cli.stdout)[0]),
	});
	assert.equal(opus.result.code, 0, opus.result.stderr);
	assert.equal(opus.inspected, ".opus");

	const noFormat = await seed({
		seedAudio: (_request, origin) => seedAudioJson(origin, { extra: { output_format: undefined } }),
		inspect: ({ result: cli }) => path.extname(markerFilePaths(cli.stdout)[0]),
	});
	assert.equal(noFormat.result.code, 0, noFormat.result.stderr);
	assert.equal(noFormat.inspected, ".wav");

	const urlExt = await seed({
		seedAudio: (_request, origin) => ({ content: { audios: [{ url: `${origin}/files/track.mp3?X-Amz-Signature=abc` }] } }),
		inspect: ({ result: cli }) => path.extname(markerFilePaths(cli.stdout)[0]),
	});
	assert.equal(urlExt.result.code, 0, urlExt.result.stderr);
	assert.equal(urlExt.inspected, ".mp3");
});

test("Seed-Audio failures: HTTP errors, an error object in a 200 response and a response without audios exit 1 without markers", async () => {
	const http = await seed({ seedAudio: () => ({ status: 429, body: { error: { code: "RateLimited", message: "too many concurrent requests" } } }) });
	assert.equal(http.result.code, 1);
	assert.match(http.result.stderr, /Seed-Audio request failed \(HTTP 429 — too many concurrent requests\)/);
	assert.equal(markerFilePaths(http.result.stdout).length, 0);

	const inBand = await seed({ seedAudio: () => ({ status: 200, body: { error: { code: "InvalidParameter", message: "role must be explicit" } } }) });
	assert.equal(inBand.result.code, 1);
	assert.match(inBand.result.stderr, /Seed-Audio request failed — InvalidParameter: role must be explicit/);

	const empty = await seed({ seedAudio: () => ({ status: 200, body: { id: "r", model: SEED_MODEL, content: {} } }) });
	assert.equal(empty.result.code, 1);
	assert.match(empty.result.stderr, /response contained no audio URLs \(content\.audios\)/);
});

test("Seed-Audio: a failing artifact download exits 1", async () => {
	const failing = await seed({ seedAudio: () => ({ status: 200, body: { model: SEED_MODEL, content: { audios: [{ url: "http://127.0.0.1:1/expired.wav" }] } } }) });
	assert.equal(failing.result.code, 1);
	assert.match(failing.result.stderr, /failed to download generated audio/);
	assert.equal(markerFilePaths(failing.result.stdout).length, 0);
});

// =============================================================================
// --output
// =============================================================================

test("-o copies a single audio file to a file or a directory and reports 'Also saved to'; the canonical copy stays", async () => {
	const dir = makeWorkspace();
	try {
		const target = path.join(dir, "copies", "song.mp3");
		const server = await startStubServer();
		try {
			const toFile = await runCli(
				["--prompt", "x", "--model", LYRIA_MODEL, "-o", target],
				cleanEnv(dir, { PI_AUDIOGEN_GEMINI_BASE_URL: server.geminiBaseUrl, PI_AUDIOGEN_GEMINI_API_KEY: "gemini-test-key" }),
			);
			assert.equal(toFile.code, 0, toFile.stderr);
			const marker = markerFilePaths(toFile.stdout)[0];
			assert.ok(fs.existsSync(marker), "canonical copy exists");
			assert.ok(fs.existsSync(target), "the -o copy exists");
			assert.equal(fs.readFileSync(target).length, 8);
			assert.match(toFile.stdout, new RegExp(`^Also saved to ${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));

			const toDir = path.join(dir, "copies");
			const asDir = await runCli(
				["--prompt", "x", "--model", LYRIA_MODEL, "-o", `${toDir}/`],
				cleanEnv(dir, { PI_AUDIOGEN_GEMINI_BASE_URL: server.geminiBaseUrl, PI_AUDIOGEN_GEMINI_API_KEY: "gemini-test-key" }),
			);
			assert.equal(asDir.code, 0, asDir.stderr);
			const dirCopy = path.join(toDir, path.basename(marker));
			assert.ok(fs.existsSync(dirCopy));
			assert.equal(markerFilePaths(asDir.stdout)[0], marker); // content-addressed: same bytes, same canonical file
			assert.match(asDir.stdout, new RegExp(`^Also saved to ${dirCopy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
		} finally {
			await server.close();
		}
	} finally {
		removeWorkspace(dir);
	}
});

test("-o equal to the audio dir skips the copy silently (no error, no warning, no 'Also saved to')", async () => {
	const dir = makeWorkspace();
	try {
		const audioDir = path.join(dir, "audio");
		const server = await startStubServer();
		try {
			const same = await runCli(
				["--prompt", "x", "--model", LYRIA_MODEL, "--audio-dir", audioDir, "-o", audioDir],
				cleanEnv(dir, { PI_AUDIOGEN_GEMINI_BASE_URL: server.geminiBaseUrl, PI_AUDIOGEN_GEMINI_API_KEY: "gemini-test-key" }),
			);
			assert.equal(same.code, 0, same.stderr);
			const marker = markerFilePaths(same.stdout)[0];
			assert.equal(path.dirname(marker), audioDir);
			assert.doesNotMatch(same.stdout, /Also saved to/);
			assert.doesNotMatch(same.stdout, /Warning:/);
			assert.equal(same.stderr, "");
			assert.ok(fs.existsSync(marker));
		} finally {
			await server.close();
		}
	} finally {
		removeWorkspace(dir);
	}
});

test("-o with several artifacts copies them all into a directory (created if missing)", async () => {
	const dir = makeWorkspace();
	try {
		const target = path.join(dir, "stems");
		const server = await startStubServer({ seedAudio: (_request, origin) => seedAudioJson(origin, { audios: ["vocal.wav", "bgm.wav"] }) });
		try {
			const result = await runCli(
				["--prompt", "x", "--model", "seed-audio-1.5", "--separate", "https://x/mix.wav", "-o", target],
				cleanEnv(dir, { PI_AUDIOGEN_SEED_AUDIO_URL: server.seedAudioUrl, PI_AUDIOGEN_SEED_AUDIO_API_KEY: "ark-test-key" }),
			);
			assert.equal(result.code, 0, result.stderr);
			const markers = markerFilePaths(result.stdout);
			assert.equal(markers.length, 2);
			// Both stub tracks share the same bytes, so one content-addressed file is copied once per marker... the directory holds one file.
			assert.deepEqual(fs.readdirSync(target), [path.basename(markers[0])]);
			assert.equal(result.stdout.match(/^Also saved to /gm).length, 2);
		} finally {
			await server.close();
		}
	} finally {
		removeWorkspace(dir);
	}
});

test("a failing -o copy degrades to a warning: exit 0, canonical file and marker kept", async () => {
	const dir = makeWorkspace();
	try {
		const blocker = path.join(dir, "blocker");
		fs.writeFileSync(blocker, "not a directory");
		const server = await startStubServer();
		try {
			const result = await runCli(
				["--prompt", "x", "--model", LYRIA_MODEL, "-o", path.join(blocker, "out", "song.mp3")],
				cleanEnv(dir, { PI_AUDIOGEN_GEMINI_BASE_URL: server.geminiBaseUrl, PI_AUDIOGEN_GEMINI_API_KEY: "gemini-test-key" }),
			);
			assert.equal(result.code, 0, result.stderr);
			assert.match(result.stdout, /^Warning: --output copy to `.*` failed — /m);
			assert.match(result.stderr, /^audiogen: warning: --output copy to `.*` failed — /m);
			const marker = markerFilePaths(result.stdout)[0];
			assert.equal(marker, result.stdout.trimEnd().split("\n").at(-1).slice("PI_AUDIOGEN_FILE ".length));
			assert.ok(fs.existsSync(marker));
		} finally {
			await server.close();
		}
	} finally {
		removeWorkspace(dir);
	}
});

test("a -o pointing at an existing file for several artifacts only warns", async () => {
	const dir = makeWorkspace();
	try {
		const blocker = path.join(dir, "blocker");
		fs.writeFileSync(blocker, "not a directory");
		const server = await startStubServer({ seedAudio: (_request, origin) => seedAudioJson(origin, { audios: ["vocal.wav", "bgm.wav"] }) });
		try {
			const result = await runCli(
				["--prompt", "x", "--model", "seed-audio-1.5", "--separate", "https://x/mix.wav", "-o", blocker],
				cleanEnv(dir, { PI_AUDIOGEN_SEED_AUDIO_URL: server.seedAudioUrl, PI_AUDIOGEN_SEED_AUDIO_API_KEY: "ark-test-key" }),
			);
			assert.equal(result.code, 0, result.stderr);
			assert.match(result.stdout, /^Warning: --output points to an existing file but the request produced several files; pass a directory instead$/m);
			assert.equal(markerFilePaths(result.stdout).length, 2);
		} finally {
			await server.close();
		}
	} finally {
		removeWorkspace(dir);
	}
});
