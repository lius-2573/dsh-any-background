import { access, copyFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
//#region src/shared/task-highlight.ts
const DEFAULT_TASK_HIGHLIGHT = {
	color: null,
	noticeColor: null,
	opacity: .32
};
function normalizeColor(raw) {
	if (typeof raw !== "string" || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw)) return null;
	const color = raw.toLowerCase();
	return color.length === 4 ? "#" + color.slice(1).split("").map((c) => c + c).join("") : color;
}
/** Normalize file/RPC values identically in the host and browser halves. */
function normalizeTaskHighlight(raw) {
	const value = raw !== null && typeof raw === "object" ? raw : {};
	return {
		color: normalizeColor(value.color),
		noticeColor: normalizeColor(value.noticeColor),
		opacity: typeof value.opacity === "number" && Number.isFinite(value.opacity) ? Math.min(1, Math.max(0, value.opacity)) : DEFAULT_TASK_HIGHLIGHT.opacity
	};
}
//#endregion
//#region src/host-compat/channel.ts
/** Oldest first. Minimum support is the 0.2.2 series, including prereleases. */
const SUPPORTED_RELEASES = [
	{
		channel: "0.2.2",
		release: "0.2.2-alpha.2"
	},
	{
		channel: "0.2.2",
		release: "0.2.2-alpha.3"
	},
	{
		channel: "0.2.2",
		release: "0.2.2-rc.1"
	},
	{
		channel: "0.2.2",
		release: "0.2.2-rc.2"
	},
	{
		channel: "0.2.2",
		release: "0.2.2-rc.3"
	},
	{
		channel: "0.2.2",
		release: "0.2.2-rc.4"
	},
	{
		channel: "0.2.2",
		release: "0.2.2-rc.5"
	},
	{
		channel: "0.2.3",
		release: "0.2.3-alpha.1"
	},
	{
		channel: "0.2.3",
		release: "0.2.3-alpha.2"
	},
	{
		channel: "0.2.3",
		release: "0.2.3-alpha.3"
	},
	{
		channel: "0.2.3",
		release: "0.2.3-alpha.4"
	},
	{
		channel: "0.3.0",
		release: "0.3.0-alpha.1"
	},
	{
		channel: "0.3.0",
		release: "0.3.0-rc.1"
	},
	{
		channel: "0.3.0",
		release: "0.3.0-rc.2"
	},
	{
		channel: "0.3.0",
		release: "0.3.0-rc.4"
	},
	{
		channel: "0.4.0",
		release: "0.4.0-rc.1"
	}
];
const UNKNOWN_HOST_INFO = {
	version: null,
	channel: "unknown"
};
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function looksLikeVersion(value) {
	return VERSION_RE.test(value);
}
function core(version) {
	const match = VERSION_RE.exec(version);
	return match === null ? null : [
		Number(match[1]),
		Number(match[2]),
		Number(match[3])
	];
}
function compare(a, b) {
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
	return 0;
}
const TABLE = SUPPORTED_RELEASES.map((row) => ({
	...row,
	core: core(row.release)
}));
/** A checked patch line uses its line adapter. Unseen patch lines use the
* conservative public-marker adapter; the manifest owns the admission floor. */
function classifyRelease(version) {
	const host = version === null ? null : core(version);
	if (host === null) return {
		channel: "unknown",
		match: "unresolved"
	};
	const sameLine = TABLE.find((row) => compare(row.core, host) === 0);
	if (sameLine !== void 0) return {
		channel: sameLine.channel,
		match: TABLE.some((row) => row.release === version) ? "exact" : "line"
	};
	return {
		channel: "unknown",
		match: "nearest"
	};
}
//#endregion
//#region src/host-compat/detect.ts
/**
* The front door: resolve which DSH release this plugin is running under.
*
* WHY IT RUNS HERE (node) AND NOT IN THE BROWSER
* The optional browser boot release describes the page at startup. Use the
* serving profile's installation for the verdict shared by both halves.
*
* Two sources, most authoritative first:
*   1. `ctx.get('profileContext')?.installAnchor` — the absolute path of the running
*      app's own manifest (`<…>/node_modules/@deepseek-ai/dsh/package.json`; the
*      host passes exactly that file, `new URL('../package.json', import.meta.url)`
*      of its `dsh` package). Whatever process is serving this plugin is what that
*      manifest versioned, so it needs no path guessing. Provided by
*      `dsh-app-boot` only in a dsh-launched profile, hence optional.
*   2. The installed manifest next to the launcher home:
*      `<root>/versions/<ver>/node_modules/@deepseek-ai/dsh/package.json`, reached
*      from `$DSH_HOME`'s `homes/<ver>` layout. For a host that gives no
*      `profileContext`.
* A home directory name alone is user-controlled and says nothing about the
* release. Unresolved versions and unverified lines use the unknown adapter.
*
* @module
*/
const SUPPORTED_HINT = [...new Set(SUPPORTED_RELEASES.map((row) => row.channel))].join(", ");
/** Read the `version` field of a package manifest, or null when the file is
*  missing, unreadable, not JSON or does not declare a release-looking version —
*  every one of which just means "this hop has no answer". */
async function manifestVersion(file) {
	try {
		const raw = JSON.parse(await readFile(file, "utf8"));
		if (raw.name !== "@deepseek-ai/dsh") return null;
		if (typeof raw.version === "string" && looksLikeVersion(raw.version.trim())) return raw.version.trim();
	} catch {}
	return null;
}
/** A custom composition's own version is not the DSH release. */
async function versionFromAnchor(anchor) {
	if (typeof anchor !== "string" || anchor === "") return null;
	if (!/[/\\]package\.json$/.test(anchor)) return null;
	return manifestVersion(anchor);
}
/** Hop 2: the installed manifest two levels up from a launcher home
*  (`<root>/homes/<ver>` → `<root>/versions/<ver>`), or null when the layout does
*  not apply (plain `~/.dsh`, non-launcher hosts). */
async function versionFromLauncher(homeDir) {
	const root = dirname(dirname(homeDir));
	const versionSeg = basename(homeDir);
	if (!looksLikeVersion(versionSeg)) return null;
	return manifestVersion(join(root, "versions", versionSeg, "node_modules", "@deepseek-ai", "dsh", "package.json"));
}
/** The caller retains one promise per plugin mount, including after profile changes. */
async function resolveHostInfo(installAnchor) {
	const version = await versionFromAnchor(installAnchor) ?? await versionFromLauncher(dshHomePath());
	const verdict = classifyRelease(version);
	if (verdict.match === "nearest") console.log(`dsh-any-background: host release ${version} is outside the verified lines, styling it as ${verdict.channel} (supports ${SUPPORTED_HINT})`);
	return {
		version,
		channel: verdict.channel
	};
}
//#endregion
//#region src/shared/rotation.ts
/**
* Rotation settings and cadence math shared by BOTH halves.
*
* The client used to carry a hand-mirrored copy of this logic, and a drift
* between the two (the server advancing on one week boundary, the client's
* fallback on another) would make them fight over `current`/`lastRotate`.
* One implementation, inlined into both bundles by tsdown — change daily/weekly
* semantics here only.
*/
const BG_MODES = [
	"fit",
	"fill",
	"stretch",
	"tile",
	"center"
];
const isBgMode = (value) => BG_MODES.includes(value);
const INTERVALS = [
	"reload",
	"halfHourly",
	"hourly",
	"daily",
	"weekly"
];
const isRotationInterval = (value) => INTERVALS.includes(value);
/** Only non-default options travel with an item in the config / exported pool. */
function itemOptions(raw) {
	const options = {};
	if (!raw || typeof raw !== "object") return options;
	const { bgMode, excluded, color } = raw;
	if (isBgMode(bgMode)) options.bgMode = bgMode;
	if (excluded === true) options.excluded = true;
	if (Array.isArray(color) && color.length === 3 && color.every(Number.isFinite) && color[0] >= 0 && color[0] <= 360 && color[1] >= 0 && color[1] <= 1 && color[2] >= 0 && color[2] <= 1) options.color = [...color];
	return options;
}
/** Clone the whole branch: editing one theme's pool or framing later must not
*  mutate its pre-batch snapshot. Never spread arbitrary RPC keys into it. */
function applyBatchPatch(config, patch) {
	const next = structuredClone(config);
	const { bgMode, enabled, mode, interval } = patch ?? {};
	if (isBgMode(bgMode)) next.bgMode = bgMode;
	if (typeof enabled === "boolean") next.rotation.enabled = enabled;
	if (mode === "order" || mode === "shuffle") next.rotation.mode = mode;
	if (isRotationInterval(interval)) next.rotation.interval = interval;
	return next;
}
/** Legacy pools and cadence-only callers need not supply item metadata. */
const included = (item) => item?.excluded !== true;
/** ISO week key (Monday-first). */
function isoWeekKey(d) {
	const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
	const day = t.getUTCDay() || 7;
	t.setUTCDate(t.getUTCDate() + 4 - day);
	const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
	const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 864e5 + 1) / 7);
	return `${t.getUTCFullYear()}-W${week}`;
}
/** Whether the pool should advance right now. */
function rotationDue(rot, now = /* @__PURE__ */ new Date()) {
	if (!rot.enabled || !rot.items.some(included)) return false;
	if (rot.interval === "reload") return true;
	const last = rot.lastRotate !== null ? new Date(rot.lastRotate) : null;
	if (last === null || isNaN(last.getTime())) return true;
	if (rot.interval === "halfHourly") return now.getTime() - last.getTime() >= 18e5;
	if (rot.interval === "hourly") return hourKey(last) !== hourKey(now);
	if (rot.interval === "daily") return last.toDateString() !== now.toDateString();
	return isoWeekKey(last) !== isoWeekKey(now);
}
/** Epoch-hour bucket: hourly cadence advances on each full hour boundary
*  (in whole-hour timezones — UTC+8 among them — that is exactly the local
*  on-the-hour tick). */
const hourKey = (d) => Math.floor(d.getTime() / 36e5);
/** Return an ORIGINAL pool index. Draw directly among eligible alternatives
*  rather than retrying or skipping forward from a random excluded item. */
function pickNextRotationIndex(rot, random = Math.random) {
	const eligible = [];
	rot.items.forEach((item, i) => {
		if (included(item)) eligible.push(i);
	});
	if (eligible.length < 2) return eligible[0] ?? -1;
	if (rot.mode === "shuffle") {
		const alternatives = eligible.filter((i) => i !== rot.current);
		return alternatives[Math.floor(random() * alternatives.length)];
	}
	return eligible.find((i) => i > rot.current) ?? eligible[0];
}
//#endregion
//#region src/shared/themes.ts
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
function normalizePolicy(raw) {
	const p = raw ?? {};
	return {
		mode: p.mode === "light" || p.mode === "dark" || p.mode === "time" ? p.mode : "system",
		dayStart: typeof p.dayStart === "string" && clock.test(p.dayStart) ? p.dayStart : "07:00",
		nightStart: typeof p.nightStart === "string" && clock.test(p.nightStart) ? p.nightStart : "19:00"
	};
}
function resolveVariant(policy, env) {
	if (policy.mode === "light" || policy.mode === "dark") return policy.mode;
	if (policy.mode === "system") return env.dark === true ? "dark" : "light";
	const minutes = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
	const start = minutes(policy.dayStart);
	const end = minutes(policy.nightStart);
	const now = env.minutes;
	return (start <= end ? now >= start && now < end : now >= start || now < end) ? "light" : "dark";
}
function themeSides(policy) {
	return policy ? ["light", "dark"] : ["single"];
}
//#endregion
//#region src/theme-import.ts
var ImportError = class extends Error {
	limit;
	constructor(message, limit) {
		super(message);
		this.limit = limit;
	}
};
function check(test, reason = "invalid theme") {
	if (!test) throw new ImportError(reason);
}
function videoContainer(b) {
	if (b.length < 8) return null;
	if (b.readUInt32BE() === 440786851) return "video/webm";
	if (b.toString("ascii", 0, 4) === "OggS") return "video/ogg";
	if ([
		"ftyp",
		"moov",
		"mdat",
		"wide",
		"free"
	].includes(b.toString("ascii", 4, 8))) return "video/mp4";
	return null;
}
/** The caller owns a fresh, unpublished generation. Only create files specified
*  by the normalized metadata. No client-supplied directory or absolute path. */
async function plan(raw, root, rules) {
	check(raw && raw.themes && (raw.policy === null || raw.policy && typeof raw.policy === "object"));
	const policy = raw.policy === null ? null : normalizePolicy(raw.policy);
	const themes = {};
	const assets = [];
	for (const side of themeSides(policy)) {
		const part = raw.themes[side];
		check(part && part.config && typeof part.config === "object" && !Array.isArray(part.config));
		const config = rules.normalize(part.config);
		check(Object.keys(part.config).some((key) => Object.hasOwn(config, key) || key === "opacity"));
		const { imageBytes, videoBytes, poolBytes } = part;
		const items = config.rotation.items;
		check(Array.isArray(poolBytes) && poolBytes.length === items.length);
		const original = part.config.rotation?.items ?? [];
		check(Array.isArray(original) && original.length === items.length, "invalid pool");
		check(new Set(items.map((it) => it.file.toLowerCase())).size === items.length, "duplicate pool file");
		const dir = join(root, side);
		await mkdir(join(dir, "rotation"), { recursive: true });
		const add = (file, size, video = false) => {
			check(Number.isSafeInteger(size) && size > 0, "invalid asset size");
			if (size > (video ? rules.videoMax : rules.imageMax)) throw new ImportError("too large", video ? "2 GB" : "100 MB");
			assets.push({
				path: join(dir, file),
				size,
				video
			});
		};
		if (imageBytes !== 0) add("wallpaper.jpg", imageBytes);
		else config.rotation.activeFile = null;
		if (videoBytes !== 0) {
			check(config.videoMime && /^video\/[a-z0-9.+-]+$/i.test(config.videoMime), "invalid video type");
			add(rules.videoFile(config.videoMime), videoBytes, true);
		} else {
			check(config.backgroundType !== "video", "missing video");
			config.videoMime = null;
		}
		if (config.backgroundType !== "image" && config.backgroundType !== "video") check(config.generatedBg);
		items.forEach((it, i) => add(join("rotation", it.file), poolBytes[i]));
		themes[side] = config;
	}
	return {
		policy,
		themes,
		assets
	};
}
/** Separate the small UTF-8 manifest from the unencoded media without buffering
*  a pair of videos in Node. Split headers, split files and extra/truncated
*  bodies are all handled before the config can point at this directory. */
async function stageImport(req, root, rules) {
	const size = Number(req.headers["x-theme-manifest-size"]);
	check(Number.isSafeInteger(size) && size > 0);
	if (size > 8388608) throw new ImportError("too large", "8 MB");
	const header = Buffer.alloc(size);
	let pos = 0;
	let staged;
	let file;
	let index = 0;
	let written = 0;
	try {
		for await (const data of req.iterator({ destroyOnReturn: false })) {
			let chunk = data;
			if (!staged) {
				const n = chunk.copy(header, pos);
				pos += n;
				chunk = chunk.subarray(n);
				if (pos < size) continue;
				staged = await plan(JSON.parse(header.toString("utf8")), root, rules);
			}
			while (chunk.length) {
				const asset = staged.assets[index];
				check(asset, "unexpected media bytes");
				file ??= await open(asset.path, "wx+");
				const n = Math.min(chunk.length, asset.size - written);
				await file.writeFile(chunk.subarray(0, n));
				written += n;
				chunk = chunk.subarray(n);
				if (written !== asset.size) continue;
				const head = Buffer.alloc(Math.min(written, 16));
				await file.read(head, 0, head.length, 0);
				check(asset.video ? videoContainer(head) : rules.isImage(head), "invalid media");
				await file.close();
				file = void 0;
				written = 0;
				index++;
			}
		}
		check(staged && index === staged.assets.length, "incomplete theme");
		return {
			policy: staged.policy,
			themes: staged.themes
		};
	} finally {
		await file?.close();
	}
}
//#endregion
//#region src/shared/settings-changes.ts
function cells(cfg) {
	const fields = /* @__PURE__ */ new Map();
	function bind(obj, name, key = name) {
		const record = obj;
		fields.set(key, {
			value: record[name],
			set(value) {
				if (value === void 0) delete record[name];
				else record[name] = value;
			}
		});
	}
	for (const [name, value] of Object.entries(cfg)) switch (name) {
		case "profiles":
		case "rotation":
		case "bgStates":
		case "videoMime":
		case "fontMime": break;
		case "opacities":
		case "blurs":
		case "taskHighlight":
		case "schedule":
		case "urlRefresh":
			for (const prop of Object.keys(value)) bind(value, prop, `${name}.${prop}`);
			break;
		case "strokes":
			for (const [part, stroke] of Object.entries(cfg.strokes)) for (const prop of Object.keys(stroke)) bind(stroke, prop, `strokes.${part}.${prop}`);
			break;
		default: bind(cfg, name);
	}
	for (const key of Object.keys(cfg.bgStates)) bind(cfg.bgStates, key, `frame:${key}`);
	for (const profile of cfg.profiles) fields.set(`profile:${profile.id}`, {
		value: profile,
		set: (value) => {
			const i = cfg.profiles.indexOf(profile);
			if (value === void 0) cfg.profiles.splice(i, 1);
			else cfg.profiles[i] = value;
		}
	});
	for (const name of [
		"enabled",
		"mode",
		"interval"
	]) bind(cfg.rotation, name, `rotation.${name}`);
	for (const item of cfg.rotation.items) for (const prop of [
		"bgMode",
		"excluded",
		"color"
	]) bind(item, prop, `item:${item.file}:${prop}`);
	return fields;
}
function same(a, b) {
	if (a === b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]));
}
/** Compare against the latest *inside* the host write queue. Either the whole
* edit is applicable or none of it is. A lost acknowledgement is safe to retry. */
function mergeSettings(current, edits) {
	if (!Array.isArray(edits) || edits.length > 512) return null;
	const next = structuredClone(current);
	const fields = cells(next);
	const seen = /* @__PURE__ */ new Set();
	for (const edit of edits) {
		if (!edit || typeof edit.key !== "string" || seen.has(edit.key)) return null;
		const { key, before, after } = edit;
		seen.add(key);
		const cell = fields.get(key);
		if (key.startsWith("profile:") && after !== void 0 && after?.id !== key.slice(8)) return null;
		if (!cell) {
			if (before === void 0 && after !== void 0) {
				if (/^frame:[0-9a-f]{8,64}$/.test(key)) next.bgStates[key.slice(6)] = after;
				else if (key.startsWith("profile:")) next.profiles.push(after);
				else return null;
			} else if (after !== void 0 || !(key.startsWith("profile:") || key.startsWith("frame:"))) return null;
			continue;
		}
		if (same(cell.value, after)) continue;
		if (!same(cell.value, before)) return null;
		cell.set(after);
	}
	if (seen.has("activeProfile") && next.activeProfile && !next.profiles.some((p) => p.id === next.activeProfile)) return null;
	return next;
}
//#endregion
//#region src/index.ts
/**
* Node half of dsh-any-background: file-backed theme persistence.
*
* Owns the `~/.dsh/.dsh-any-background-data/` store and exposes a small RPC
* surface on the dedicated `/dsh-any-background` channel (never the shared
* `/api`, so slash commands stay intact).
*
*   theme-config.json   settings
*   wallpaper.jpg       background image
*   wallpaper.<ext>     background video, named by MIME (mp4/webm/ogv/mov/mkv);
*                       played over HTTP route /dsh-any-background/video and
*                       uploaded to /dsh-any-background/video/upload as raw
*                       bytes — never base64 through the RPC channel.
*/
const name = "dsh-any-background";
const inject = ["connection", "webServer"];
const DATA_DIR = ".dsh-any-background-data";
const CONFIG_FILE = "theme-config.json";
const WALLPAPER_FILE = "wallpaper.jpg";
const ROTATION_DIR = "rotation";
const VIDEO_ROUTE = "/dsh-any-background/video";
const UPLOAD_ROUTE = "/dsh-any-background/video/upload";
const WALLPAPER_ROUTE = "/dsh-any-background/wallpaper";
const WALLPAPER_UPLOAD_ROUTE = "/dsh-any-background/wallpaper/upload";
const FONT_ROUTE = "/dsh-any-background/font";
const FONT_UPLOAD_ROUTE = "/dsh-any-background/font/upload";
const THEME_UPLOAD_ROUTE = "/dsh-any-background/theme/upload";
/** Serves one rotation-pool image by name (the export path fetches these). */
const ROTATION_FILE_ROUTE = "/dsh-any-background/rotation/file";
const UPLOAD_TMP = "wallpaper.upload.tmp";
const VIDEO_UPLOAD_TMP = "video.upload.tmp";
const FONT_UPLOAD_TMP = "font.upload.tmp";
const VIDEO_DOWNLOAD_TMP = "video.download.tmp";
const WALLPAPER_UPLOAD_MAX = 104857600;
const VIDEO_UPLOAD_MAX = 2147483648;
const FONT_UPLOAD_MAX = 104857600;
const WALLPAPER_FETCH_MAX = 26214400;
const WALLPAPER_FETCH_TIMEOUT = 2e4;
const VIDEO_FETCH_MAX = 2147483648;
const VIDEO_FETCH_TIMEOUT = 6e4;
const VIDEO_FETCH_IDLE_TIMEOUT = 6e4;
function videoFileName(mime) {
	switch (mime) {
		case "video/mp4": return "wallpaper.mp4";
		case "video/webm": return "wallpaper.webm";
		case "video/ogg": return "wallpaper.ogv";
		case "video/quicktime": return "wallpaper.mov";
		case "video/x-matroska": return "wallpaper.mkv";
		default: return "wallpaper.video";
	}
}
const VIDEO_CANDIDATES = [
	"wallpaper.mp4",
	"wallpaper.webm",
	"wallpaper.ogv",
	"wallpaper.mov",
	"wallpaper.mkv",
	"wallpaper.video"
];
/** Reverse of videoFileName for the stray-adoption path below: a config that
*  lost videoMime would otherwise serve the stored file as
*  application/octet-stream, which no <video> element plays. The legacy
*  extensionless name keeps null — its container is unknowable from the name. */
function mimeForVideoFile(name) {
	switch (name) {
		case "wallpaper.mp4": return "video/mp4";
		case "wallpaper.webm": return "video/webm";
		case "wallpaper.ogv": return "video/ogg";
		case "wallpaper.mov": return "video/quicktime";
		case "wallpaper.mkv": return "video/x-matroska";
		default: return null;
	}
}
/** Font slot: one font owns the slot, named by format like the video slot. */
function fontFileName(mime) {
	switch (mime) {
		case "font/woff2": return "font.woff2";
		case "font/woff": return "font.woff";
		case "font/otf": return "font.otf";
		case "font/ttf": return "font.ttf";
		default: return "font.ttf";
	}
}
const FONT_CANDIDATES = [
	"font.woff2",
	"font.woff",
	"font.otf",
	"font.ttf"
];
/** Sniff a font's container format from its leading magic bytes (null when the
*  bytes are not a recognized font — uploads are rejected rather than stored). */
function sniffFontMime(buf) {
	if (buf.length >= 4 && buf[0] === 119 && buf[1] === 79 && buf[2] === 70 && buf[3] === 50) return "font/woff2";
	if (buf.length >= 4 && buf[0] === 119 && buf[1] === 79 && buf[2] === 70 && buf[3] === 70) return "font/woff";
	if (buf.length >= 4 && buf[0] === 79 && buf[1] === 84 && buf[2] === 84 && buf[3] === 79) return "font/otf";
	if (buf.length >= 4 && buf[0] === 0 && buf[1] === 1 && buf[2] === 0 && buf[3] === 0) return "font/ttf";
	return null;
}
const DEFAULT_CONFIG = {
	color: null,
	taskHighlight: { ...DEFAULT_TASK_HIGHLIGHT },
	opacities: {
		bg: 0,
		sidebar: .5,
		card: .5,
		input: .5
	},
	blurs: {
		bg: 0,
		sidebar: 30,
		card: 30,
		settings: 30,
		chat: 30,
		trajectory: 30,
		input: 30,
		panel: 30,
		produced: 30,
		header: 30,
		headerBar: 30
	},
	strokes: {
		bg: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		sidebar: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		card: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		settings: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		chat: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		trajectory: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		input: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		panel: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		produced: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		header: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		headerBar: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		}
	},
	settingsOpacity: .5,
	wallpaperOpacity: 1,
	blur: 0,
	bgState: {
		zoom: 1,
		x: 0,
		y: 0,
		iw: 0,
		ih: 0
	},
	bgStates: {},
	videoBgState: {
		zoom: 1,
		x: 0,
		y: 0,
		iw: 0,
		ih: 0
	},
	backgroundType: "image",
	bgMode: "fit",
	videoMime: null,
	fontMime: null,
	fontEnabled: true,
	generatedBg: null,
	regenerateOnReload: false,
	chatTextOpacity: .5,
	trajectoryOpacity: .5,
	panelOpacity: .5,
	producedOpacity: .5,
	headerOpacity: .5,
	headerBarOpacity: .5,
	captionInk: "auto",
	protectThirdParty: true,
	profiles: [],
	rotation: {
		enabled: false,
		mode: "shuffle",
		interval: "daily",
		current: 0,
		activeFile: null,
		items: [],
		lastRotate: null
	},
	urlRefresh: {
		enabled: false,
		url: "",
		last: null
	},
	schedule: {
		enabled: false,
		mode: "time",
		dayProfile: null,
		nightProfile: null,
		dayStart: "07:00",
		nightStart: "19:00"
	},
	schemeOverride: "auto",
	activeProfile: null
};
const dataDir = () => dshHomePath(DATA_DIR);
const configPath = () => dshHomePath(DATA_DIR, CONFIG_FILE);
const isLibraryId = (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
const slotToken = ({ id, side }) => id ? `${id}-${side}` : "";
const mediaRoute = (slot, route) => slot.id ? `${route}?scope=${slotToken(slot)}` : route;
const mediaPath = ({ id, side }, ...parts) => id ? dshHomePath(DATA_DIR, `themes-${id}`, side, ...parts) : dshHomePath(DATA_DIR, ...parts);
const wallpaperPath = (slot) => mediaPath(slot, WALLPAPER_FILE);
const videoPathFor = (slot, mime) => mediaPath(slot, videoFileName(mime));
const fontPathFor = (mime) => dshHomePath(DATA_DIR, fontFileName(mime));
const exists = async (p) => {
	try {
		await access(p);
		return true;
	} catch {
		return false;
	}
};
/** Read a file's first bytes for magic-number sniffing (null when unreadable). */
const readHead = async (p, n) => {
	try {
		const head = Buffer.alloc(n);
		const fh = await open(p, "r");
		try {
			const { bytesRead } = await fh.read(head, 0, n, 0);
			return bytesRead === 0 ? null : head.subarray(0, bytesRead);
		} finally {
			await fh.close();
		}
	} catch {
		return null;
	}
};
/** Locate the stored video: the recorded MIME decides the expected name; a
*  legacy extensionless wallpaper.video is renamed on first access. */
async function findVideoFile(slot) {
	const cfg = await readConfig(slot);
	const expected = videoPathFor(slot, cfg.videoMime);
	if (await exists(expected)) return {
		path: expected,
		mime: cfg.videoMime
	};
	for (const name of VIDEO_CANDIDATES) {
		const p = mediaPath(slot, name);
		if (!await exists(p)) continue;
		if (cfg.videoMime !== null && name !== videoFileName(cfg.videoMime)) try {
			await rename(p, expected);
			return {
				path: expected,
				mime: cfg.videoMime
			};
		} catch {
			return null;
		}
		if (cfg.videoMime === null) {
			const mime = mimeForVideoFile(name);
			if (mime !== null) {
				await updateSlot(slot, (fresh) => {
					fresh.videoMime ??= mime;
				});
				return {
					path: p,
					mime
				};
			}
		}
		return {
			path: p,
			mime: cfg.videoMime
		};
	}
	return null;
}
function clamp(n, lo, hi, def) {
	return typeof n === "number" && isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
}
/** Locate the stored font: the recorded MIME decides the expected name. A
*  stray from a lost config write (or one whose recorded MIME no longer
*  matches the bytes on disk) is adopted by sniffing the file's REAL container
*  magic — never by trusting its name: the old name-based rename moved woff2
*  bytes into font.ttf, and the next lookup then served them as font/ttf. The
*  sniffed answer is renamed into place and persisted, so later lookups
*  resolve by name (mirrors the video slot's recovery). */
async function findFontFile() {
	const cfg = fontOwner(await readLibrary());
	if (cfg.fontMime !== null) {
		const expected = fontPathFor(cfg.fontMime);
		if (await exists(expected)) return {
			path: expected,
			mime: cfg.fontMime
		};
	}
	for (const name of FONT_CANDIDATES) {
		const p = dshHomePath(DATA_DIR, name);
		if (!await exists(p)) continue;
		const head = await readHead(p, 4);
		if (head === null) continue;
		const sniffed = sniffFontMime(head);
		if (sniffed === null) continue;
		const target = fontPathFor(sniffed);
		try {
			if (target !== p) {
				await rm(target, { force: true });
				await rename(p, target);
			}
		} catch {
			return null;
		}
		if (cfg.fontMime !== sniffed) await recordFontMime(sniffed);
		return {
			path: target,
			mime: sniffed
		};
	}
	return null;
}
async function fontUrl() {
	return await findFontFile() ? FONT_ROUTE : null;
}
function normalizeBgState(s) {
	return {
		zoom: clamp(s.zoom, .1, 10, 1),
		x: typeof s.x === "number" && isFinite(s.x) ? s.x : 0,
		y: typeof s.y === "number" && isFinite(s.y) ? s.y : 0,
		iw: typeof s.iw === "number" && s.iw > 0 ? s.iw : 0,
		ih: typeof s.ih === "number" && s.ih > 0 ? s.ih : 0
	};
}
/** Keys are the first 16 hex chars of a SHA-256; a wider shape is accepted so a
*  future digest length does not silently drop every entry. */
const BG_KEY_RE = /^[0-9a-f]{8,64}$/;
/** Validate the per-picture framing map. Entries without an intrinsic size are
*  indistinguishable from "never framed" and are dropped rather than restored. */
function normalizeBgStates(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const pairs = Object.entries(raw).filter(([key, value]) => BG_KEY_RE.test(key) && value !== null && typeof value === "object" && !Array.isArray(value)).map(([key, value]) => [key, normalizeBgState(value)]).filter(([, state]) => state.iw > 0 && state.ih > 0);
	const out = {};
	for (const [key, state] of pairs.slice(-60)) out[key] = state;
	return out;
}
/** Coerce an unknown persisted value into a valid ThemeConfig, falling back per-field. */
const STROKE_GROUPS = [
	"bg",
	"sidebar",
	"card",
	"settings",
	"chat",
	"trajectory",
	"input",
	"panel",
	"produced",
	"header",
	"headerBar"
];
const STROKE_COLOR_KEYS = [
	"auto",
	"gray",
	"black",
	"white",
	"theme",
	"custom"
];
const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
function normalizeStroke(raw) {
	const s = raw ?? {};
	return {
		width: clamp(s.width, 0, 4, 0),
		color: STROKE_COLOR_KEYS.includes(s.color) ? s.color : "auto",
		customColor: typeof s.customColor === "string" && HEX_RE.test(s.customColor) ? s.customColor : "#808080"
	};
}
function normalizeStrokes(raw) {
	const s = raw ?? {};
	const out = {};
	for (const k of STROKE_GROUPS) out[k] = normalizeStroke(s[k]);
	return out;
}
function normalizeConfig(raw) {
	const r = raw ?? {};
	const c = r.color;
	const color = Array.isArray(c) && c.length === 3 && c.every((x) => typeof x === "number" && isFinite(x)) ? [
		clamp(c[0], 0, 360, 220),
		clamp(c[1], 0, 1, .55),
		clamp(c[2], 0, 1, .25)
	] : null;
	const bgType = [
		"image",
		"video",
		"mesh",
		"shader",
		"pattern"
	].includes(r.backgroundType) ? r.backgroundType : DEFAULT_CONFIG.backgroundType;
	const bgMode = [
		"fit",
		"fill",
		"stretch",
		"tile",
		"center"
	].includes(r.bgMode) ? r.bgMode : DEFAULT_CONFIG.bgMode;
	const gen = r.generatedBg && typeof r.generatedBg === "object" ? r.generatedBg : null;
	const generatedBg = gen && gen.type === bgType ? normalizeGeneratedBg(r.generatedBg) : null;
	const legacy = typeof r.opacity === "number" ? r.opacity : null;
	const ops = r.opacities ?? {};
	const bl = r.blurs ?? {};
	const blurs = {};
	for (const k of [
		"bg",
		"sidebar",
		"card",
		"settings",
		"chat",
		"trajectory",
		"input",
		"panel",
		"produced",
		"header",
		"headerBar"
	]) blurs[k] = clamp(bl[k], 0, 60, DEFAULT_CONFIG.blurs[k]);
	return {
		color,
		taskHighlight: normalizeTaskHighlight(r.taskHighlight),
		opacities: {
			bg: clamp(ops.bg, 0, 1, legacy ?? DEFAULT_CONFIG.opacities.bg),
			sidebar: clamp(ops.sidebar, 0, 1, legacy !== null ? Math.min(1, legacy + .08) : DEFAULT_CONFIG.opacities.sidebar),
			card: clamp(ops.card, 0, 1, DEFAULT_CONFIG.opacities.card),
			input: clamp(ops.input, 0, 1, DEFAULT_CONFIG.opacities.input)
		},
		blurs,
		strokes: normalizeStrokes(r.strokes),
		settingsOpacity: clamp(r.settingsOpacity, 0, 1, DEFAULT_CONFIG.settingsOpacity),
		wallpaperOpacity: clamp(r.wallpaperOpacity, 0, 1, DEFAULT_CONFIG.wallpaperOpacity),
		blur: clamp(r.blur, 0, 60, DEFAULT_CONFIG.blur),
		bgState: normalizeBgState(r.bgState ?? {}),
		bgStates: normalizeBgStates(r.bgStates),
		videoBgState: normalizeBgState(r.videoBgState ?? {}),
		backgroundType: bgType,
		bgMode,
		videoMime: typeof r.videoMime === "string" ? r.videoMime : null,
		fontMime: typeof r.fontMime === "string" ? r.fontMime : null,
		fontEnabled: typeof r.fontEnabled === "boolean" ? r.fontEnabled : DEFAULT_CONFIG.fontEnabled,
		generatedBg,
		regenerateOnReload: typeof r.regenerateOnReload === "boolean" ? r.regenerateOnReload : DEFAULT_CONFIG.regenerateOnReload,
		chatTextOpacity: clamp(r.chatTextOpacity, 0, 1, DEFAULT_CONFIG.chatTextOpacity),
		trajectoryOpacity: clamp(r.trajectoryOpacity, 0, 1, DEFAULT_CONFIG.trajectoryOpacity),
		panelOpacity: clamp(r.panelOpacity, 0, 1, DEFAULT_CONFIG.panelOpacity),
		producedOpacity: clamp(r.producedOpacity, 0, 1, DEFAULT_CONFIG.producedOpacity),
		headerOpacity: clamp(r.headerOpacity, 0, 1, DEFAULT_CONFIG.headerOpacity),
		headerBarOpacity: clamp(r.headerBarOpacity, 0, 1, DEFAULT_CONFIG.headerBarOpacity),
		captionInk: r.captionInk === "theme" || r.captionInk === "white" || r.captionInk === "black" ? r.captionInk : "auto",
		protectThirdParty: typeof r.protectThirdParty === "boolean" ? r.protectThirdParty : DEFAULT_CONFIG.protectThirdParty,
		profiles: normalizeProfiles(r.profiles),
		rotation: normalizeRotation(r.rotation),
		urlRefresh: normalizeUrlRefresh(r.urlRefresh),
		schedule: normalizeSchedule(r.schedule),
		schemeOverride: r.schemeOverride === "light" || r.schemeOverride === "dark" ? r.schemeOverride : "auto",
		activeProfile: typeof r.activeProfile === "string" ? r.activeProfile : null
	};
}
function normalizeGeneratedBg(p) {
	if (p.type === "mesh") return {
		type: "mesh",
		seed: typeof p.seed === "number" ? p.seed : 0,
		scale: clamp(p.scale, .3, 3, 1),
		intensity: clamp(p.intensity, 0, 1, .6)
	};
	if (p.type === "shader") return {
		type: "shader",
		preset: [
			"aurora",
			"nebula",
			"noise",
			"starfield"
		].includes(p.preset) ? p.preset : "aurora",
		speed: clamp(p.speed, 0, 2, .3),
		scale: clamp(p.scale, .3, 3, 1),
		seed: typeof p.seed === "number" ? Math.floor(p.seed) : 0
	};
	if (p.type === "pattern") return {
		type: "pattern",
		preset: [
			"dots",
			"waves",
			"poly",
			"rain",
			"contour",
			"meta"
		].includes(p.preset) ? p.preset : "dots",
		density: clamp(p.density, 0, 1, .5),
		scale: clamp(p.scale, .3, 3, 1),
		seed: typeof p.seed === "number" ? Math.floor(p.seed) : 0
	};
	return null;
}
const MAX_PROFILES = 20;
const MAX_THUMB_BYTES = 65536;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Coerce an unknown value into a ProfileAppearance (appearance subset only). */
function normalizeProfileAppearance(raw) {
	const a = raw ?? {};
	const c = a.color;
	const ops = a.opacities ?? {};
	const bl = a.blurs ?? {};
	const blurs = {};
	for (const k of [
		"bg",
		"sidebar",
		"card",
		"settings",
		"chat",
		"trajectory",
		"input",
		"panel",
		"produced",
		"header",
		"headerBar"
	]) blurs[k] = clamp(bl[k], 0, 60, DEFAULT_CONFIG.blurs[k]);
	return {
		color: Array.isArray(c) && c.length === 3 && c.every((x) => typeof x === "number" && isFinite(x)) ? [
			clamp(c[0], 0, 360, 220),
			clamp(c[1], 0, 1, .55),
			clamp(c[2], 0, 1, .25)
		] : null,
		taskHighlight: normalizeTaskHighlight(a.taskHighlight),
		opacities: {
			bg: clamp(ops.bg, 0, 1, DEFAULT_CONFIG.opacities.bg),
			sidebar: clamp(ops.sidebar, 0, 1, DEFAULT_CONFIG.opacities.sidebar),
			card: clamp(ops.card, 0, 1, DEFAULT_CONFIG.opacities.card),
			input: clamp(ops.input, 0, 1, DEFAULT_CONFIG.opacities.input)
		},
		blurs,
		strokes: normalizeStrokes(a.strokes),
		settingsOpacity: clamp(a.settingsOpacity, 0, 1, DEFAULT_CONFIG.settingsOpacity),
		wallpaperOpacity: clamp(a.wallpaperOpacity, 0, 1, DEFAULT_CONFIG.wallpaperOpacity),
		blur: clamp(a.blur, 0, 60, DEFAULT_CONFIG.blur),
		chatTextOpacity: clamp(a.chatTextOpacity, 0, 1, DEFAULT_CONFIG.chatTextOpacity),
		trajectoryOpacity: clamp(a.trajectoryOpacity, 0, 1, DEFAULT_CONFIG.trajectoryOpacity),
		panelOpacity: clamp(a.panelOpacity, 0, 1, DEFAULT_CONFIG.panelOpacity),
		producedOpacity: clamp(a.producedOpacity, 0, 1, DEFAULT_CONFIG.producedOpacity),
		headerOpacity: clamp(a.headerOpacity, 0, 1, DEFAULT_CONFIG.headerOpacity),
		headerBarOpacity: clamp(a.headerBarOpacity, 0, 1, DEFAULT_CONFIG.headerBarOpacity)
	};
}
function normalizeProfiles(raw) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	for (const item of raw.slice(0, MAX_PROFILES)) {
		const p = item ?? {};
		if (typeof p.id !== "string" || p.id.length === 0 || p.id.length > 64) continue;
		if (out.some((e) => e.id === p.id)) continue;
		out.push({
			id: p.id,
			name: typeof p.name === "string" && p.name.trim() ? p.name.slice(0, 60) : "Profile",
			createdAt: typeof p.createdAt === "string" ? p.createdAt : "",
			config: normalizeProfileAppearance(p.config)
		});
	}
	return out;
}
/** Rotation items live as files under the rotation dir; only the server
*  creates those names, so a stored `file` is accepted only when it is a bare
*  filename with a known image extension (no path traversal). */
function safeRotationFile(name) {
	if (typeof name !== "string" || !/^[\w-]+\.(jpg|jpeg|png|gif|webp)$/i.test(name)) return null;
	return name;
}
function normalizeRotation(raw) {
	const r = raw ?? {};
	const items = [];
	if (Array.isArray(r.items)) for (const item of r.items.slice(0, 40)) {
		const it = item ?? {};
		const file = safeRotationFile(it.file);
		if (file === null) continue;
		items.push({
			file,
			thumb: sanitizeThumb(it.thumb),
			...itemOptions(it)
		});
	}
	return {
		enabled: r.enabled === true,
		mode: r.mode === "order" ? "order" : "shuffle",
		interval: isRotationInterval(r.interval) ? r.interval : "daily",
		current: Math.floor(clamp(r.current, 0, Math.max(0, items.length - 1), 0)),
		activeFile: items.find((it) => it.file === r.activeFile)?.file ?? null,
		items,
		lastRotate: typeof r.lastRotate === "string" ? r.lastRotate : null
	};
}
function normalizeUrlRefresh(raw) {
	const r = raw ?? {};
	return {
		enabled: r.enabled === true,
		url: typeof r.url === "string" && /^https?:\/\//i.test(r.url) ? r.url : "",
		last: typeof r.last === "string" ? r.last : null
	};
}
function normalizeSchedule(raw) {
	const r = raw ?? {};
	return {
		enabled: r.enabled === true,
		mode: r.mode === "system" ? "system" : "time",
		dayProfile: typeof r.dayProfile === "string" ? r.dayProfile : null,
		nightProfile: typeof r.nightProfile === "string" ? r.nightProfile : null,
		dayStart: typeof r.dayStart === "string" && HHMM_RE.test(r.dayStart) ? r.dayStart : DEFAULT_CONFIG.schedule.dayStart,
		nightStart: typeof r.nightStart === "string" && HHMM_RE.test(r.nightStart) ? r.nightStart : DEFAULT_CONFIG.schedule.nightStart
	};
}
let dirEnsured = false;
async function ensureDir() {
	if (dirEnsured) return;
	try {
		await mkdir(dataDir(), { recursive: true });
		dirEnsured = true;
	} catch (e) {
		console.warn(`dsh-any-background: cannot create data dir "${dataDir()}"`, e);
	}
}
let configCacheKey = null;
let configCacheValue = null;
function dropConfigCache() {
	configCacheKey = null;
	configCacheValue = null;
}
function legacyLibrary(single) {
	return {
		version: 4,
		id: "",
		policy: null,
		themes: { single }
	};
}
function parseLibrary(raw) {
	const doc = raw;
	if (doc?.version !== 4) return legacyLibrary(normalizeConfig(raw));
	if (!isLibraryId(doc.id)) throw new Error("invalid theme library id");
	const policy = doc.policy === null ? null : normalizePolicy(doc.policy);
	const themes = {};
	for (const side of themeSides(policy)) {
		const config = doc.themes?.[side];
		if (!config || typeof config !== "object") throw new Error(`missing theme: ${side}`);
		themes[side] = normalizeConfig(config);
	}
	return {
		version: 4,
		id: doc.id,
		policy,
		themes
	};
}
async function readLibrary() {
	await ensureDir();
	const file = configPath();
	let text;
	let key;
	try {
		const st = await stat(file);
		key = {
			mtimeMs: st.mtimeMs,
			size: st.size,
			ino: st.ino
		};
		if (configCacheKey !== null && configCacheValue !== null && configCacheKey.mtimeMs === key.mtimeMs && configCacheKey.size === key.size && configCacheKey.ino === key.ino) return configCacheValue;
		text = await readFile(file, "utf8");
	} catch (error) {
		dropConfigCache();
		if (error.code !== "ENOENT") throw error;
		return legacyLibrary(structuredClone(DEFAULT_CONFIG));
	}
	try {
		const parsed = parseLibrary(JSON.parse(text));
		configCacheKey = key;
		configCacheValue = parsed;
		return parsed;
	} catch (e) {
		try {
			const into = `${file}.corrupt-${Date.now()}`;
			await rename(file, into);
			console.warn(`dsh-any-background: theme-config.json was corrupt, archived to "${into}" and reset to defaults`, e);
		} catch {}
		dropConfigCache();
		return legacyLibrary(structuredClone(DEFAULT_CONFIG));
	}
}
const LEGACY_CONFIG_KEYS = /* @__PURE__ */ new Set(["opacity"]);
const warnedConfigKeys = /* @__PURE__ */ new Set();
function warnUnknownConfigKeys(raw, normalized) {
	if (raw === null || typeof raw !== "object") return;
	const r = raw;
	const warn = (id) => {
		if (warnedConfigKeys.has(id)) return;
		warnedConfigKeys.add(id);
		console.warn(`dsh-any-background: ignoring unknown config field "${id}" (declared in one half only?)`);
	};
	const known = new Set(Object.keys(normalized));
	for (const key of Object.keys(r)) {
		if (known.has(key) || LEGACY_CONFIG_KEYS.has(key)) continue;
		warn(key);
	}
	for (const group of [
		"blurs",
		"opacities",
		"strokes"
	]) {
		const got = r[group];
		if (got === null || typeof got !== "object") continue;
		const have = new Set(Object.keys(normalized[group]));
		for (const key of Object.keys(got)) if (!have.has(key)) warn(`${group}.${key}`);
	}
}
async function writeLibrary(doc) {
	await ensureDir();
	dropConfigCache();
	const tmp = `${configPath()}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, JSON.stringify(doc.id ? doc : doc.themes.single, null, 2), "utf8");
		await rename(tmp, configPath());
		return true;
	} catch (e) {
		console.error(`dsh-any-background: failed to write "${CONFIG_FILE}"`, e);
		try {
			await rm(tmp, { force: true });
		} catch {}
		return false;
	} finally {
		dropConfigCache();
	}
}
let pendingWrite = Promise.resolve(true);
function changeLibrary(id, change) {
	pendingWrite = pendingWrite.then(async () => {
		const doc = await readLibrary();
		if (doc.id !== id) return false;
		const next = await change(doc);
		if (next === null) return false;
		return next === doc || writeLibrary(next);
	}).catch((e) => {
		console.error("dsh-any-background: could not update themes", e);
		return false;
	});
	return pendingWrite;
}
function identifySlot(doc, token) {
	for (const side of themeSides(doc.policy)) {
		const slot = {
			id: doc.id,
			side
		};
		if (slotToken(slot) === (token ?? "")) return slot;
	}
	return null;
}
async function readConfig(slot) {
	const doc = await readLibrary();
	const cfg = doc.themes[slot.side];
	if (doc.id !== slot.id || !cfg) throw new Error("theme replaced; reload the page");
	return cfg;
}
const mediaRev = /* @__PURE__ */ new Map();
function revision(doc, side) {
	return createHash("sha256").update(JSON.stringify([
		doc.id,
		side,
		doc.policy,
		doc.themes[side],
		mediaRev.get(side)
	])).digest("hex");
}
function withConfig(doc, side, config) {
	return {
		...doc,
		themes: {
			...doc.themes,
			[side]: normalizeConfig(config)
		}
	};
}
/** Take the copy INSIDE the queue. Mutators may stage a file first, but must
* never carry an earlier readConfig result across the queue boundary. */
function updateSlot(slot, edit) {
	return changeLibrary(slot.id, async (doc) => {
		const draft = structuredClone(doc.themes[slot.side]);
		if (await edit(draft, doc) === false) return null;
		return withConfig(doc, slot.side, draft);
	});
}
async function writeSettings(slot, args) {
	const result = { status: "conflict" };
	if (!args || typeof args.revision !== "string") return result;
	if (await changeLibrary(slot.id, async (doc) => {
		const current = doc.themes[slot.side];
		const stale = args.revision !== revision(doc, slot.side);
		let config;
		if (args.edits !== void 0) {
			config = mergeSettings(current, args.edits);
			if (!config || config.profiles.length > MAX_PROFILES) return null;
			if (args.edits.some((e) => e.key === "bgState" || e.key === "color") && args.wallpaperKey !== await activeWallpaperKey(slot)) return null;
		} else {
			if (stale || !args.config || typeof args.config !== "object") return null;
			config = normalizeConfig(args.config);
			warnUnknownConfigKeys(args.config, config);
		}
		const next = withConfig(doc, slot.side, config);
		result.status = "failed";
		result.revision = revision(next, slot.side);
		result.refresh = stale;
		return next;
	})) result.status = "saved";
	return result;
}
const fontOwner = (doc) => doc.themes.single ?? doc.themes.light;
async function recordFontMime(fontMime, tmp) {
	return changeLibrary((await readLibrary()).id, async (doc) => {
		if (tmp || fontMime === null) {
			const target = fontMime && fontPathFor(fontMime);
			if (tmp && target) await rename(tmp, target);
			for (const name of FONT_CANDIDATES) {
				const p = dshHomePath(DATA_DIR, name);
				if (p !== target) await rm(p, { force: true });
			}
		}
		const themes = { ...doc.themes };
		for (const side of themeSides(doc.policy)) {
			themes[side] = {
				...themes[side],
				fontMime
			};
			mediaRev.set(side, randomUUID());
		}
		return {
			...doc,
			themes
		};
	});
}
/** The wallpaper slot is served over HTTP (never shipped as base64 inside the
*  read RPC): the browser decodes it natively through the same pipeline as any
*  <img>, so boot only transfers a tiny URL instead of the whole image. */
async function wallpaperServeUrl(slot) {
	try {
		return (await stat(wallpaperPath(slot))).size > 0 ? mediaRoute(slot, WALLPAPER_ROUTE) : null;
	} catch {
		return null;
	}
}
/** Content identity of the active wallpaper (issue #42).
*
*  The serve URL is constant and rotation copies every pool item over the same
*  `wallpaper.jpg`, so neither the URL nor the file name can tell two pictures
*  apart. The bytes can: a SHA-256 prefix is stable across A → B → A even though
*  the slot's mtime/size are rewritten on every copy. Cached by stat stamp so a
*  boot with a multi-MB wallpaper hashes once, not on every `read`. */
let wallpaperKeyCache = null;
async function activeWallpaperKey(slot) {
	try {
		const st = await stat(wallpaperPath(slot));
		if (st.size === 0) return null;
		const stamp = `${slotToken(slot)}:${st.ino}:${st.mtimeMs}:${st.size}`;
		if (wallpaperKeyCache?.stamp === stamp) return wallpaperKeyCache.key;
		const hash = createHash("sha256");
		await new Promise((resolve, reject) => {
			const stream = createReadStream(wallpaperPath(slot));
			stream.on("data", (chunk) => hash.update(chunk));
			stream.on("error", reject);
			stream.on("end", () => resolve());
		});
		const key = hash.digest("hex").slice(0, 16);
		wallpaperKeyCache = {
			stamp,
			key
		};
		return key;
	} catch {
		return null;
	}
}
/** Persist a wallpaper (null removes it); false keeps the previous file. */
async function writeWallpaper(slot, dataUrl) {
	await ensureDir();
	try {
		if (dataUrl === null) return replaceWallpaper(slot, () => rm(wallpaperPath(slot), { force: true }));
		const bytes = decodeImageDataUrl(dataUrl);
		if (!bytes) return false;
		return replaceWallpaper(slot, () => writeFile(wallpaperPath(slot), bytes));
	} catch (e) {
		console.error(`dsh-any-background: failed to write "${WALLPAPER_FILE}"`, e);
		return false;
	}
}
/** Sniff an image's MIME from its leading magic bytes (defaults to JPEG). */
function sniffImageMime(buf) {
	if (buf.length >= 4 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71) return "image/png";
	if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return "image/jpeg";
	if (buf.length >= 6 && buf[0] === 71 && buf[1] === 73 && buf[2] === 70) return "image/gif";
	if (buf.length >= 12 && buf[0] === 82 && buf[1] === 73 && buf[2] === 70 && buf[3] === 70 && buf[8] === 87 && buf[9] === 69 && buf[10] === 66 && buf[11] === 80) return "image/webp";
	return "image/jpeg";
}
/** True when the leading bytes are a container the serve route knows how to
*  sniff. The Content-Type only reflects what the server claims; validating the
*  bytes themselves rejects a mislabeled or hostile payload with a clear error
*  instead of persisting a file that renders as a broken image. */
function isImageBytes(buf) {
	if (buf.length >= 4 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71) return true;
	if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return true;
	if (buf.length >= 6 && buf[0] === 71 && buf[1] === 73 && buf[2] === 70) return true;
	if (buf.length >= 12 && buf[0] === 82 && buf[1] === 73 && buf[2] === 70 && buf[3] === 70 && buf[8] === 87 && buf[9] === 69 && buf[10] === 66 && buf[11] === 80) return true;
	return false;
}
/** Download a wallpaper from a network URL and persist it into the local
*  wallpaper.jpg slot (replacing whatever was stored), so type switches and
*  rotation keep working through the single active slot. The response carries
*  the serve URL, never the bytes. null removes the wallpaper.
*  Returns { ok, wallpaperUrl?, wallpaperKey?, error? }. */
async function writeWallpaperFromUrl(slot, url, refresh) {
	if (refresh !== void 0 && refresh !== revision(await readLibrary(), slot.side)) return {
		ok: false,
		error: "stale"
	};
	if (url === null) {
		const ok = await writeWallpaper(slot, null);
		return {
			ok,
			wallpaperUrl: null,
			error: ok ? void 0 : "remove failed"
		};
	}
	let u;
	try {
		u = new URL(url);
	} catch {
		return {
			ok: false,
			error: "invalid url"
		};
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return {
		ok: false,
		error: "unsupported scheme"
	};
	let res;
	try {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), WALLPAPER_FETCH_TIMEOUT);
		try {
			res = await fetch(url, {
				redirect: "follow",
				signal: ctl.signal
			});
		} finally {
			clearTimeout(timer);
		}
	} catch (e) {
		return {
			ok: false,
			error: e instanceof Error && e.name === "AbortError" ? "timeout" : "network error"
		};
	}
	if (!res.ok) return {
		ok: false,
		error: `http ${res.status}`
	};
	const ct = res.headers.get("content-type") ?? "";
	if (ct && !/^image\//.test(ct)) return {
		ok: false,
		error: "not an image"
	};
	let buf;
	try {
		const arr = await res.arrayBuffer();
		if (arr.byteLength === 0) return {
			ok: false,
			error: "empty response"
		};
		if (arr.byteLength > WALLPAPER_FETCH_MAX) return {
			ok: false,
			error: "too large"
		};
		buf = Buffer.from(arr);
	} catch {
		return {
			ok: false,
			error: "read failed"
		};
	}
	if (!isImageBytes(buf)) return {
		ok: false,
		error: "not an image"
	};
	const refreshedAt = refresh !== void 0 ? (/* @__PURE__ */ new Date()).toISOString() : void 0;
	if (!await replaceWallpaper(slot, () => writeFile(wallpaperPath(slot), buf), refresh, refreshedAt)) return {
		ok: false,
		error: refresh === void 0 ? "write failed" : "stale"
	};
	return {
		ok: true,
		wallpaperUrl: mediaRoute(slot, WALLPAPER_ROUTE),
		wallpaperKey: await activeWallpaperKey(slot),
		refreshedAt
	};
}
const rotationDir = (slot) => mediaPath(slot, ROTATION_DIR);
async function ensureRotationDir(slot) {
	try {
		await mkdir(rotationDir(slot), { recursive: true });
	} catch {}
}
function replaceWallpaper(slot, publish, refresh, refreshedAt) {
	return updateSlot(slot, async (cfg, doc) => {
		if (refresh !== void 0 && (refresh !== revision(doc, slot.side) || !cfg.urlRefresh.enabled || cfg.rotation.enabled)) return false;
		await publish();
		wallpaperKeyCache = null;
		mediaRev.set(slot.side, randomUUID());
		cfg.rotation.activeFile = null;
		cfg.bgState = cfg.bgStates[await activeWallpaperKey(slot) ?? ""] ?? DEFAULT_CONFIG.bgState;
		if (refreshedAt) cfg.urlRefresh.last = refreshedAt;
	});
}
function imageExtFor(mime) {
	if (mime === "image/png") return "png";
	if (mime === "image/gif") return "gif";
	if (mime === "image/webp") return "webp";
	return "jpg";
}
/** Accept only an inline base64 image data URL (same fence as writeWallpaper). */
function decodeImageDataUrl(dataUrl) {
	if (typeof dataUrl !== "string") return null;
	const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
	if (!m) return null;
	const buf = Buffer.from(m[1], "base64");
	return buf.length <= WALLPAPER_UPLOAD_MAX && isImageBytes(buf) ? buf : null;
}
/** Persist a thumbnail string only when it is a small inline image data URL. */
function sanitizeThumb(thumb) {
	return typeof thumb === "string" && thumb.startsWith("data:image/") && thumb.length <= MAX_THUMB_BYTES ? thumb : "";
}
async function handleRotationAdd(slot, payload) {
	const buf = decodeImageDataUrl(payload?.dataUrl);
	if (buf === null) return {
		ok: false,
		error: "invalid image"
	};
	const thumb = sanitizeThumb(payload?.thumb);
	await ensureDir();
	await ensureRotationDir(slot);
	const file = `wp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.${imageExtFor(sniffImageMime(buf))}`;
	let items = [];
	const ok = await updateSlot(slot, async (cfg) => {
		items = cfg.rotation.items;
		if (items.length >= 40) return false;
		await writeFile(mediaPath(slot, ROTATION_DIR, file), buf, { flag: "wx" });
		items.push({
			file,
			thumb
		});
	});
	return ok ? {
		ok,
		index: items.length - 1,
		items
	} : {
		ok,
		error: "add failed"
	};
}
async function handleRotationRemove(slot, payload) {
	const { index, file } = payload;
	let items = [];
	const ok = await updateSlot(slot, (cfg) => {
		const rot = cfg.rotation;
		if (!Number.isInteger(index) || !file || rot.items[index]?.file !== file) return false;
		rot.items.splice(index, 1);
		if (rot.activeFile === file) rot.activeFile = null;
		if (rot.current >= index) rot.current = Math.max(0, rot.current - 1);
		items = rot.items;
	});
	if (!ok) return {
		ok,
		error: "pool changed"
	};
	await rm(mediaPath(slot, ROTATION_DIR, file), { force: true }).catch(() => {});
	return {
		ok,
		items
	};
}
async function handleRotationSet(slot, pick) {
	let wallpaperKey = null;
	let lastRotate = null;
	let error = "pool changed";
	const ok = await updateSlot(slot, async (cfg) => {
		const rot = cfg.rotation;
		if ((!pick || pick.due) && !rotationDue(rot)) return false;
		const index = pick ? pick.index : pickNextRotationIndex(rot);
		const item = rot.items[index];
		if (!Number.isInteger(index) || !item || pick && pick.file !== item.file) return false;
		if (pick?.auto && (item.excluded || pick.lastRotate !== rot.lastRotate)) return false;
		error = "file missing";
		await copyFile(mediaPath(slot, ROTATION_DIR, item.file), wallpaperPath(slot));
		wallpaperKeyCache = null;
		error = "config write failed";
		wallpaperKey = await activeWallpaperKey(slot);
		cfg.bgState = cfg.bgStates[wallpaperKey ?? ""] ?? DEFAULT_CONFIG.bgState;
		cfg.backgroundType = "image";
		cfg.color = item.color ?? cfg.color;
		rot.current = index;
		rot.activeFile = item.file;
		if (!pick || pick.auto || !rot.lastRotate) rot.lastRotate = (/* @__PURE__ */ new Date()).toISOString();
		lastRotate = rot.lastRotate;
	});
	return ok ? {
		ok,
		wallpaperUrl: mediaRoute(slot, WALLPAPER_ROUTE),
		wallpaperKey,
		lastRotate
	} : {
		ok,
		error
	};
}
/** Replace the whole rotation pool from an imported theme (v3 export): each
*  entry's bytes are written under the name the exported config's metadata
*  already points at, unused files are left for the orphan sweep,
*  and the config's item list is rebuilt. Wholesale replacement matches import
*  semantics — the rotation state lands exactly as it left the source machine
*  (a v2 export could not carry pool bytes, so its entries pointed at files
*  that never travelled and every activation failed with 'file missing'). */
async function handleRotationRestore(slot, payload) {
	const raw = payload?.items;
	if (!Array.isArray(raw)) return {
		ok: false,
		error: "invalid payload"
	};
	if (raw.length > 40) return {
		ok: false,
		error: "too many items"
	};
	const entries = [];
	for (const it of raw) {
		const e = it ?? {};
		const file = safeRotationFile(e.file);
		if (file === null) return {
			ok: false,
			error: "invalid file name"
		};
		if (entries.some((x) => x.file === file)) continue;
		const buf = decodeImageDataUrl(e.dataUrl);
		if (buf === null) return {
			ok: false,
			error: "invalid image"
		};
		entries.push({
			file,
			thumb: sanitizeThumb(e.thumb),
			...itemOptions(e),
			buf
		});
	}
	await ensureDir();
	await ensureRotationDir(slot);
	const items = entries.map(({ buf: _bytes, ...item }) => item);
	const ok = await updateSlot(slot, async (cfg, doc) => {
		if (payload.revision !== revision(doc, slot.side)) return false;
		for (const e of entries) await writeFile(mediaPath(slot, ROTATION_DIR, e.file), e.buf);
		cfg.rotation.items = items;
		mediaRev.set(slot.side, randomUUID());
	});
	if (!ok) return {
		ok,
		error: "restore failed"
	};
	return {
		ok: true,
		items
	};
}
async function videoUrl(slot) {
	return await findVideoFile(slot) ? mediaRoute(slot, VIDEO_ROUTE) : null;
}
/** Guess a video MIME from the URL's path extension (fallback for servers that
*  send no precise Content-Type). */
function videoMimeFromUrl(u) {
	const p = u.pathname.toLowerCase();
	if (/\.(mp4|m4v)$/.test(p)) return "video/mp4";
	if (/\.webm$/.test(p)) return "video/webm";
	if (/\.(ogg|ogv)$/.test(p)) return "video/ogg";
	if (/\.(mov|qt)$/.test(p)) return "video/quicktime";
	if (/\.(mkv|mk3d|mka)$/.test(p)) return "video/x-matroska";
	return null;
}
/** Download a background video from a network URL and store it in the video
*  slot (streamed to a temp file — never buffered whole), then record the MIME
*  in the config so findVideoFile/serve resolve immediately. */
async function writeVideoFromUrl(slot, url) {
	if (url === null) return {
		ok: false,
		error: "invalid url"
	};
	let u;
	try {
		u = new URL(url);
	} catch {
		return {
			ok: false,
			error: "invalid url"
		};
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return {
		ok: false,
		error: "unsupported scheme"
	};
	let res;
	try {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), VIDEO_FETCH_TIMEOUT);
		try {
			res = await fetch(url, {
				redirect: "follow",
				signal: ctl.signal
			});
		} finally {
			clearTimeout(timer);
		}
	} catch (e) {
		return {
			ok: false,
			error: e instanceof Error && e.name === "AbortError" ? "timeout" : "network error"
		};
	}
	if (!res.ok) return {
		ok: false,
		error: `http ${res.status}`
	};
	let mime = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
	if (mime === "" || mime === "application/octet-stream" || mime === "binary/octet-stream") mime = videoMimeFromUrl(u) ?? "video/mp4";
	if (!mime.startsWith("video/")) return {
		ok: false,
		error: "not a video"
	};
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > VIDEO_FETCH_MAX) return {
		ok: false,
		error: "too large"
	};
	await ensureDir();
	const tmp = mediaPath(slot, `${randomUUID()}.${VIDEO_DOWNLOAD_TMP}`);
	try {
		if (res.body === null) return {
			ok: false,
			error: "empty response"
		};
		const out = createWriteStream(tmp);
		let received = 0;
		let failed = false;
		const nodeStream = Readable.fromWeb(res.body);
		let idle = null;
		const clearIdle = () => {
			if (idle !== null) {
				clearTimeout(idle);
				idle = null;
			}
		};
		const pokeIdle = () => {
			clearIdle();
			idle = setTimeout(() => {
				nodeStream.destroy();
				fail();
			}, VIDEO_FETCH_IDLE_TIMEOUT);
		};
		const fail = () => {
			if (failed) return;
			failed = true;
			clearIdle();
			out.destroy();
			rmWhenClosed(out, tmp);
		};
		nodeStream.on("data", (chunk) => {
			pokeIdle();
			received += chunk.byteLength;
			if (received > VIDEO_FETCH_MAX) {
				nodeStream.destroy();
				fail();
			}
		});
		nodeStream.on("end", clearIdle);
		nodeStream.on("aborted", fail);
		nodeStream.on("error", fail);
		out.on("error", fail);
		pokeIdle();
		await new Promise((resolve, reject) => {
			nodeStream.pipe(out);
			out.on("finish", () => resolve());
			out.on("close", () => {
				if (failed) reject(/* @__PURE__ */ new Error("download failed"));
			});
			nodeStream.on("error", () => reject(/* @__PURE__ */ new Error("download failed")));
		});
		if (failed) return {
			ok: false,
			error: "read failed"
		};
		if (!await replaceVideo(slot, mime, (target) => rename(tmp, target))) throw new Error("video commit failed");
		return {
			ok: true,
			mime
		};
	} catch (e) {
		console.error("dsh-any-background: failed to download the background video", e);
		rm(tmp, { force: true });
		return {
			ok: false,
			error: e instanceof Error && e.message === "download failed" ? "read failed" : "write failed"
		};
	}
}
function replaceVideo(slot, mime, publish) {
	return updateSlot(slot, async (cfg) => {
		const target = mime && videoPathFor(slot, mime);
		if (target && publish) await publish(target);
		for (const name of VIDEO_CANDIDATES) {
			const p = mediaPath(slot, name);
			if (p !== target) await rm(p, { force: true });
		}
		cfg.videoMime = mime;
		mediaRev.set(slot.side, randomUUID());
	});
}
async function writeVideo(slot, dataUrl) {
	if (dataUrl === null) return replaceVideo(slot, null);
	const m = /^data:(video\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
	if (!m) return false;
	return replaceVideo(slot, m[1], (target) => writeFile(target, Buffer.from(m[2], "base64")));
}
/** Drop a partial upload's temp file once its sink is really closed. Windows
*  refuses to unlink a file that still has an open handle, so removing it in the
*  same tick as `out.destroy()` silently fails and leaves the aborted transfer
*  on disk (up to the full limit) until some later upload overwrites it. */
function rmWhenClosed(out, tmp) {
	const drop = () => {
		rm(tmp, { force: true });
	};
	if (out.closed === true) drop();
	else out.once("close", drop);
}
/** Reject an oversized upload with a real status and tear the transfer down.
*  The bare req.destroy()+fail() path left the client holding a network error
*  with no way to tell "too large" from "connection died". The body is machine
*  readable (`error` + the enforced `limit`) so the panel can phrase the
*  refusal in the user's own language, with `message` kept for logs. */
function rejectOversizedUpload(req, res, fail, limit) {
	try {
		res.writeHead(413, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "too large",
			limit,
			message: `too large (limit ${limit})`
		}));
	} catch {}
	fail();
	try {
		req.destroy();
	} catch {}
}
/** Stream the stored video: correct MIME, no caching, Range answers so the
*  browser can seek (snapshot capture does). */
async function serveVideo(req, res, slot) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "video route only serves GET/HEAD; uploads need the plugin upload route — restart the web server to load it"
		}));
		return;
	}
	try {
		const found = await findVideoFile(slot);
		if (found === null) {
			res.writeHead(404);
			res.end("no background video stored");
			return;
		}
		const st = await stat(found.path);
		const baseHeaders = {
			"Content-Type": found.mime ?? "application/octet-stream",
			"Accept-Ranges": "bytes",
			"Cache-Control": "no-store"
		};
		const range = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
		const m = /^bytes=(\d*)-(\d*)$/.exec(range);
		if (m !== null && (m[1] !== "" || m[2] !== "")) {
			let start;
			let end;
			if (m[1] === "") {
				const suffix = parseInt(m[2], 10);
				start = Math.max(0, st.size - suffix);
				end = st.size - 1;
			} else {
				start = parseInt(m[1], 10);
				end = m[2] !== "" ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1;
			}
			if (start >= st.size || start > end) {
				res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
				res.end();
				return;
			}
			res.writeHead(206, {
				...baseHeaders,
				"Content-Range": `bytes ${start}-${end}/${st.size}`,
				"Content-Length": end - start + 1
			});
			if (req.method === "HEAD") {
				res.end();
				return;
			}
			createReadStream(found.path, {
				start,
				end
			}).pipe(res);
			return;
		}
		res.writeHead(200, {
			...baseHeaders,
			"Content-Length": st.size
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(found.path).pipe(res);
	} catch (e) {
		console.error("dsh-any-background: failed to serve the background video", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Accept a raw video upload (POST): pipe the body into a temp file, then
*  rename it into the MIME-derived slot. Aborted transfers clean up. */
async function handleVideoUpload(req, res, slot) {
	if (req.method !== "POST") {
		res.writeHead(405);
		res.end();
		return;
	}
	const mime = (typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "").split(";")[0].trim();
	if (!mime.startsWith("video/")) {
		req.resume();
		res.writeHead(415, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "unsupported media type, expected video/*"
		}));
		return;
	}
	try {
		await ensureDir();
		const tmp = mediaPath(slot, `${randomUUID()}.${VIDEO_UPLOAD_TMP}`);
		const out = createWriteStream(tmp);
		let received = 0;
		let failed = false;
		const fail = () => {
			if (failed) return;
			failed = true;
			out.destroy();
			rmWhenClosed(out, tmp);
		};
		req.on("aborted", fail);
		req.on("error", fail);
		req.on("data", (chunk) => {
			if (failed) return;
			received += chunk.byteLength;
			if (received > VIDEO_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, "2 GB");
		});
		out.on("error", () => {
			fail();
			try {
				res.writeHead(500);
				res.end();
			} catch {}
		});
		req.pipe(out);
		out.on("finish", async () => {
			if (failed) return;
			try {
				if (!await replaceVideo(slot, mime, (target) => rename(tmp, target))) throw new Error("video commit failed");
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
			} catch (e) {
				console.error("dsh-any-background: failed to finalize the uploaded video", e);
				rm(tmp, { force: true });
				try {
					res.writeHead(500);
					res.end();
				} catch {}
			}
		});
	} catch (e) {
		console.error("dsh-any-background: failed to accept the video upload", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Stream the stored wallpaper: sniffed MIME, no caching (uploads and rotation
*  replace the file in place). */
async function serveWallpaper(req, res, slot) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "wallpaper route only serves GET/HEAD"
		}));
		return;
	}
	try {
		const st = await stat(wallpaperPath(slot));
		if (st.size === 0) {
			res.writeHead(404);
			res.end();
			return;
		}
		const head = await readHead(wallpaperPath(slot), 16);
		if (head === null) {
			res.writeHead(404);
			res.end("no wallpaper stored");
			return;
		}
		const mime = sniffImageMime(head);
		res.writeHead(200, {
			"Content-Type": mime,
			"Content-Length": st.size,
			"Cache-Control": "no-store"
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(wallpaperPath(slot)).pipe(res);
	} catch {
		res.writeHead(404);
		res.end("no wallpaper stored");
	}
}
/** Accept a raw wallpaper upload (POST): pipe the body straight into the
*  wallpaper slot — no base64 inflation, original pixels preserved. */
async function handleWallpaperUpload(req, res, slot) {
	if (req.method !== "POST") {
		res.writeHead(405);
		res.end();
		return;
	}
	if (!(typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "").split(";")[0].trim().startsWith("image/")) {
		req.resume();
		res.writeHead(415, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "unsupported media type, expected image/*"
		}));
		return;
	}
	try {
		await ensureDir();
		const tmp = mediaPath(slot, `${randomUUID()}.${UPLOAD_TMP}`);
		const out = createWriteStream(tmp);
		let received = 0;
		let failed = false;
		const fail = () => {
			if (failed) return;
			failed = true;
			out.destroy();
			rmWhenClosed(out, tmp);
		};
		req.on("aborted", fail);
		req.on("error", fail);
		out.on("error", () => {
			fail();
			try {
				res.writeHead(500);
				res.end();
			} catch {}
		});
		req.on("data", (chunk) => {
			if (failed) return;
			received += chunk.byteLength;
			if (received > WALLPAPER_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, "100 MB");
		});
		req.pipe(out);
		out.on("finish", async () => {
			if (failed) return;
			try {
				if (received === 0) {
					fail();
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: "empty upload"
					}));
					return;
				}
				const head = await readHead(tmp, 12);
				if (head === null || !isImageBytes(head)) {
					await rm(tmp, { force: true });
					res.writeHead(415, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: "not an image"
					}));
					return;
				}
				if (!await replaceWallpaper(slot, () => rename(tmp, wallpaperPath(slot)))) throw new Error("wallpaper commit failed");
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({
					ok: true,
					wallpaperUrl: mediaRoute(slot, WALLPAPER_ROUTE),
					wallpaperKey: await activeWallpaperKey(slot)
				}));
			} catch (e) {
				console.error("dsh-any-background: failed to finalize the wallpaper upload", e);
				rm(tmp, { force: true });
				try {
					res.writeHead(500);
					res.end();
				} catch {}
			}
		});
	} catch (e) {
		console.error("dsh-any-background: failed to accept the wallpaper upload", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Serve one rotation-pool image by its `?f=<name>` query. The name goes
*  through the same pattern fence the config sanitizer uses (bare file name
*  with a known image extension), so there is no path traversal; unfenced like
*  the other image serve routes (an <img> fetch carries no auth headers). */
async function serveRotationFile(req, res, slot) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405);
		res.end();
		return;
	}
	let name = null;
	try {
		name = safeRotationFile(new URL(req.url ?? "/", "http://localhost").searchParams.get("f"));
	} catch {
		name = null;
	}
	if (name === null) {
		res.writeHead(400);
		res.end("invalid file name");
		return;
	}
	try {
		const p = mediaPath(slot, ROTATION_DIR, name);
		const st = await stat(p);
		const head = await readHead(p, 12);
		if (head === null) throw new Error("unreadable");
		res.writeHead(200, {
			"Content-Type": sniffImageMime(head),
			"Content-Length": st.size,
			"Cache-Control": "no-store"
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(p).pipe(res);
	} catch {
		res.writeHead(404);
		res.end("no such rotation image");
	}
}
/** Stream the stored custom font: sniffed MIME, no caching (uploads replace
*  the file in place). Fonts need no Range support — the browser fetches once. */
async function serveFont(req, res) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "font route only serves GET/HEAD"
		}));
		return;
	}
	try {
		const found = await findFontFile();
		if (found === null) {
			res.writeHead(404);
			res.end("no custom font stored");
			return;
		}
		const st = await stat(found.path);
		res.writeHead(200, {
			"Content-Type": found.mime,
			"Content-Length": st.size,
			"Cache-Control": "no-store"
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(found.path).pipe(res);
	} catch (e) {
		console.error("dsh-any-background: failed to serve the custom font", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Accept a raw font upload (POST): pipe the body into a temp file, sniff the
*  container format from its magic bytes (rejecting anything that is not a
*  recognizable font), then rename it into the format-derived slot and record
*  the MIME in the config so serve/find resolve immediately. */
async function handleFontUpload(req, res) {
	if (req.method !== "POST") {
		res.writeHead(405);
		res.end();
		return;
	}
	try {
		await ensureDir();
		const tmp = dshHomePath(DATA_DIR, `${randomUUID()}.${FONT_UPLOAD_TMP}`);
		const out = createWriteStream(tmp);
		let received = 0;
		let failed = false;
		const fail = () => {
			if (failed) return;
			failed = true;
			out.destroy();
			rmWhenClosed(out, tmp);
		};
		req.on("aborted", fail);
		req.on("error", fail);
		out.on("error", () => {
			fail();
			try {
				res.writeHead(500);
				res.end();
			} catch {}
		});
		req.on("data", (chunk) => {
			if (failed) return;
			received += chunk.byteLength;
			if (received > FONT_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, "100 MB");
		});
		req.pipe(out);
		out.on("finish", async () => {
			if (failed) return;
			try {
				if (received === 0) {
					fail();
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: "empty upload"
					}));
					return;
				}
				const mime = sniffFontMime(await new Promise((resolve, reject) => {
					const chunks = [];
					const s = createReadStream(tmp, {
						start: 0,
						end: 15
					});
					s.on("data", (c) => chunks.push(c));
					s.on("end", () => resolve(Buffer.concat(chunks)));
					s.on("error", reject);
				}));
				if (mime === null) {
					fail();
					res.writeHead(415, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: "not a font (expected ttf/otf/woff/woff2)"
					}));
					return;
				}
				if (!await recordFontMime(mime, tmp)) throw new Error("font commit failed");
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({
					ok: true,
					fontUrl: FONT_ROUTE,
					mime
				}));
			} catch (e) {
				console.error("dsh-any-background: failed to finalize the font upload", e);
				rm(tmp, { force: true });
				try {
					res.writeHead(500);
					res.end();
				} catch {}
			}
		});
	} catch (e) {
		console.error("dsh-any-background: failed to accept the font upload", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
const NS = "dshAnyBackground";
const RPC_CHANNEL = "/dsh-any-background";
const RPC_BODY_MAX = 314572800;
/** Only a boot read advances 'reload'; exporting and switching must never do so. */
async function themeSnapshot(doc, env, hostInfo, boot, requested) {
	const side = doc.policy === null ? "single" : requested === "light" || requested === "dark" ? requested : resolveVariant(doc.policy, env);
	const slot = {
		id: doc.id,
		side
	};
	const rotated = boot && rotationDue(doc.themes[side].rotation) && (await handleRotationSet(slot)).ok;
	for (let attempt = 0; attempt < 4; attempt++) {
		const barrier = pendingWrite;
		await barrier;
		const latest = await readLibrary();
		if (latest.id !== slot.id || requested == null && latest.policy && resolveVariant(latest.policy, env) !== side) return themeSnapshot(latest, env, hostInfo, false, requested);
		const [wallpaperUrl, wallpaperKey, vidUrl, fntUrl, host, stored] = await Promise.all([
			wallpaperServeUrl(slot),
			activeWallpaperKey(slot),
			videoUrl(slot),
			fontUrl(),
			hostInfo,
			exists(configPath())
		]);
		if (barrier !== pendingWrite) continue;
		return {
			config: latest.themes[side],
			revision: revision(latest, side),
			host,
			rotated,
			firstRun: !stored,
			wallpaperUrl,
			wallpaperKey,
			videoUrl: vidUrl,
			fontUrl: fntUrl,
			scope: slotToken(slot),
			pair: latest.policy ? {
				...latest.policy,
				id: latest.id,
				active: side
			} : null
		};
	}
	throw new Error("theme changed while reading; retry");
}
/** Dispatch one decoded RPC method to the matching persistence routine and
*  return the wire `result` half of the server-response envelope. */
async function handleRpcMethod(endpoint, payload, hostInfo) {
	const method = endpoint.slice(`${NS}/`.length);
	try {
		const args = payload ?? {};
		await pendingWrite;
		const doc = await readLibrary();
		const env = args.env ?? {
			dark: false,
			minutes: 0
		};
		if (method === "read") return {
			ok: true,
			value: await themeSnapshot(doc, env, hostInfo, true)
		};
		if (method === "sync") {
			const side = doc.policy ? resolveVariant(doc.policy, env) : "single";
			return {
				ok: true,
				value: args.revision === revision(doc, side) ? null : await themeSnapshot(doc, env, hostInfo, false)
			};
		}
		const slot = identifySlot(doc, args.scope);
		if (!slot && method === "writeConfig") return {
			ok: true,
			value: { status: "conflict" }
		};
		if (!slot) return {
			ok: false,
			error: {
				code: "stale-theme",
				message: "theme replaced; reload the page",
				details: {}
			}
		};
		switch (method) {
			case "peek": return {
				ok: true,
				value: await themeSnapshot(doc, env, hostInfo, false, args.side)
			};
			case "selectTheme":
				if (!doc.policy) return {
					ok: true,
					value: false
				};
				if (args.patch && typeof args.patch === "object") {
					const patch = args.patch;
					if (!await changeLibrary(doc.id, (latest) => ({
						...latest,
						policy: normalizePolicy({
							...latest.policy,
							...patch
						})
					}))) return {
						ok: true,
						value: false
					};
				}
				return {
					ok: true,
					value: await themeSnapshot(await readLibrary(), env, hostInfo, false)
				};
			case "batchThemes": {
				const { targets, patch } = args;
				if (!doc.policy || !Array.isArray(targets) || !targets.length || !targets.every((t) => t === "light" || t === "dark") || !patch || typeof patch !== "object") return {
					ok: true,
					value: false
				};
				return {
					ok: true,
					value: await changeLibrary(doc.id, (latest) => {
						const themes = { ...latest.themes };
						for (const side of ["light", "dark"]) if (targets.includes(side)) themes[side] = applyBatchPatch(themes[side], patch);
						return {
							...latest,
							themes
						};
					})
				};
			}
			case "writeConfig": return {
				ok: true,
				value: await writeSettings(slot, args)
			};
			case "setWallpaper": return {
				ok: true,
				value: await writeWallpaper(slot, payload?.dataUrl ?? null)
			};
			case "setVideo": return {
				ok: true,
				value: await writeVideo(slot, payload?.dataUrl ?? null)
			};
			case "setWallpaperUrl": return {
				ok: true,
				value: await writeWallpaperFromUrl(slot, payload?.url ?? null, args.refresh)
			};
			case "setVideoUrl": return {
				ok: true,
				value: await writeVideoFromUrl(slot, payload?.url ?? null)
			};
			case "rotationAdd": return {
				ok: true,
				value: await handleRotationAdd(slot, payload)
			};
			case "rotationRemove": return {
				ok: true,
				value: await handleRotationRemove(slot, payload)
			};
			case "rotationSet": return {
				ok: true,
				value: await handleRotationSet(slot, payload ?? {})
			};
			case "rotationRestore": return {
				ok: true,
				value: await handleRotationRestore(slot, payload)
			};
			case "removeFont": return {
				ok: true,
				value: await recordFontMime(null)
			};
			default: return {
				ok: false,
				error: {
					code: "dsh-any-background/bad-request",
					message: `unknown endpoint ${endpoint}`,
					details: { issues: [] }
				}
			};
		}
	} catch (e) {
		return {
			ok: false,
			error: {
				code: "dsh-any-background/internal",
				message: e instanceof Error ? e.message : String(e),
				details: {}
			}
		};
	}
}
/** The only commit point is the config rename. Never call rotationRestore on
*  either live pool while parsing the other's media. */
async function handleThemeUpload(req, res, slot, hostInfo) {
	if (req.method !== "POST") {
		res.writeHead(405);
		res.end();
		return;
	}
	const id = randomUUID().replaceAll("-", "");
	const root = dshHomePath(DATA_DIR, `themes-${id}`);
	let committed = false;
	try {
		const staged = await stageImport(req, root, {
			imageMax: WALLPAPER_UPLOAD_MAX,
			videoMax: VIDEO_UPLOAD_MAX,
			isImage: isImageBytes,
			videoFile: videoFileName,
			normalize: normalizeConfig
		});
		const font = await findFontFile();
		for (const side of themeSides(staged.policy)) staged.themes[side].fontMime = font?.mime ?? null;
		const doc = {
			version: 4,
			id,
			...staged
		};
		committed = await changeLibrary(slot.id, () => doc);
		if (!committed) throw new Error("theme commit failed");
		const query = new URL(req.url, "http://localhost").searchParams;
		const snapshot = await themeSnapshot(doc, {
			dark: query.get("dark") === "true",
			minutes: Number(query.get("minutes"))
		}, hostInfo, false);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(snapshot));
		if (isLibraryId(slot.id)) rm(dshHomePath(DATA_DIR, `themes-${slot.id}`), {
			recursive: true,
			force: true
		}).catch(() => {});
	} catch (e) {
		const invalid = e instanceof ImportError || e instanceof SyntaxError;
		if (!invalid) console.error("dsh-any-background: theme import failed", e);
		const limit = e instanceof ImportError ? e.limit : void 0;
		req.resume();
		res.writeHead(limit ? 413 : invalid ? 400 : 500, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: limit ? "too large" : "import failed",
			limit
		}));
	} finally {
		if (!committed) await rm(root, {
			recursive: true,
			force: true
		}).catch(() => {});
	}
}
const KEEP_CORRUPT_ARCHIVES = 3;
const ORPHAN_GRACE_MS = 6e5;
async function sweepTemps(dir, names) {
	for (const name of names) {
		if (!/^(?:[a-f0-9-]{36}\.(?:(?:wallpaper|font|video)\.upload|video\.download)|theme-config\.json\.[a-f0-9-]{36})\.tmp$/.test(name)) continue;
		const p = join(dir, name);
		if (Date.now() - (await stat(p)).mtimeMs >= ORPHAN_GRACE_MS) await rm(p, { force: true });
	}
}
async function sweepDataDir() {
	try {
		const entries = await readdir(dataDir());
		await sweepTemps(dataDir(), entries);
		for (const name of entries) if (name === UPLOAD_TMP || name === VIDEO_UPLOAD_TMP || name === FONT_UPLOAD_TMP || name === VIDEO_DOWNLOAD_TMP) await rm(dshHomePath(DATA_DIR, name), { force: true });
		const corrupts = [];
		for (const name of entries) {
			if (!/^theme-config\.json\.corrupt-\d+$/.test(name)) continue;
			try {
				const st = await stat(dshHomePath(DATA_DIR, name));
				corrupts.push({
					name,
					mtime: st.mtimeMs
				});
			} catch {}
		}
		corrupts.sort((a, b) => b.mtime - a.mtime);
		for (const c of corrupts.slice(KEEP_CORRUPT_ARCHIVES)) await rm(dshHomePath(DATA_DIR, c.name), { force: true });
		const doc = await readLibrary();
		if (!await exists(configPath())) return;
		for (const side of themeSides(doc.policy)) {
			const slot = {
				id: doc.id,
				side
			};
			if (slot.id) await sweepTemps(mediaPath(slot), await readdir(mediaPath(slot)));
			if (!await exists(rotationDir(slot))) continue;
			const referenced = new Set(doc.themes[side].rotation.items.map((it) => it.file));
			const now = Date.now();
			for (const name of await readdir(rotationDir(slot))) {
				if (referenced.has(name)) continue;
				const p = mediaPath(slot, ROTATION_DIR, name);
				try {
					if (now - (await stat(p)).mtimeMs < ORPHAN_GRACE_MS) continue;
				} catch {
					continue;
				}
				await rm(p, { force: true });
			}
		}
	} catch {}
}
function apply(ctx) {
	pendingWrite = pendingWrite.then(async () => {
		await sweepDataDir();
		return true;
	});
	const hostInfo = resolveHostInfo((typeof ctx.get === "function" ? ctx.get("profileContext") : ctx.profileContext)?.installAnchor).catch((e) => {
		console.warn("dsh-any-background: host release detection failed, falling back to DOM probing", e);
		return UNKNOWN_HOST_INFO;
	});
	ctx.inject(["connection", "webServer"], (webCtx) => {
		const ownerRejection = (peer) => {
			return (peer?.principal)?.kind === "owner" ? void 0 : 403;
		};
		const requestRejection = (req, peer) => {
			if (peer !== void 0) return ownerRejection(peer);
			if (typeof webCtx.connection.admit === "function") {
				const admission = webCtx.connection.admit(req);
				return "rejection" in admission ? admission.rejection : ownerRejection(admission.peer);
			}
			if (typeof webCtx.connection.requestRejection === "function") return webCtx.connection.requestRejection(req);
			return 503;
		};
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: RPC_CHANNEL,
			auth: "required",
			handler: async (req, res, peer) => {
				const rejection = requestRejection(req, peer);
				if (rejection !== void 0) {
					res.writeHead(rejection);
					res.end(rejection === 401 ? "unauthorized" : "forbidden");
					return;
				}
				if (req.method !== "POST") {
					res.writeHead(405, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: {
							code: "dsh-any-background/bad-request",
							message: "expected POST",
							details: {}
						}
					}));
					return;
				}
				const declaredLen = Number(req.headers["content-length"] ?? "");
				if (Number.isFinite(declaredLen) && declaredLen > RPC_BODY_MAX) {
					res.writeHead(413, {
						"Content-Type": "application/json",
						connection: "close"
					});
					res.end(JSON.stringify({
						ok: false,
						error: {
							code: "dsh-any-background/too-large",
							message: `body exceeds ${RPC_BODY_MAX} bytes; uploads must use the binary routes`,
							details: {}
						}
					}));
					return;
				}
				const pathname = new URL(req.url ?? "/", "http://dsh.internal").pathname;
				const endpoint = pathname.startsWith(`${RPC_CHANNEL}/`) ? pathname.slice(20) : void 0;
				if (endpoint === void 0 || endpoint.length === 0) {
					res.writeHead(404);
					res.end();
					return;
				}
				const chunks = [];
				let received = 0;
				for await (const chunk of req) {
					const buf = chunk;
					received += buf.byteLength;
					if (received > RPC_BODY_MAX) {
						res.writeHead(413, { connection: "close" });
						res.end();
						req.destroy();
						return;
					}
					chunks.push(buf);
				}
				let env;
				try {
					env = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
				} catch {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: {
							code: "dsh-any-background/bad-request",
							message: "body is not JSON",
							details: {}
						}
					}));
					return;
				}
				if (env === null || typeof env !== "object" || env.type !== "client-request" || typeof env.rpcId !== "string" || typeof env.method !== "string") {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: {
							code: "dsh-any-background/bad-request",
							message: "invalid client-request envelope",
							details: {}
						}
					}));
					return;
				}
				if (env.method !== endpoint) {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						type: "server-response",
						rpcId: env.rpcId,
						result: {
							ok: false,
							error: {
								code: "dsh-any-background/bad-request",
								message: `method ${env.method} does not match endpoint ${endpoint}`,
								details: { issues: [] }
							}
						}
					}));
					return;
				}
				const result = await handleRpcMethod(endpoint, env.payload, hostInfo);
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({
					type: "server-response",
					rpcId: env.rpcId,
					result
				}));
			}
		}), "dsh-any-background: rpc channel");
		const fenceUpload = (handler) => (req, res, peer) => {
			const rejection = requestRejection(req, peer);
			if (rejection !== void 0) {
				res.writeHead(rejection);
				res.end(rejection === 401 ? "unauthorized" : "forbidden");
				return;
			}
			handler(req, res);
		};
		const scoped = (handler) => async (req, res) => {
			const token = new URL(req.url ?? "/", "http://localhost").searchParams.get("scope");
			const slot = identifySlot(await readLibrary(), token);
			if (!slot) {
				req.resume();
				res.writeHead(409);
				res.end("theme replaced");
				return;
			}
			await handler(req, res, slot);
		};
		webCtx.effect(() => webCtx.webServer.register({
			kind: "exact",
			path: THEME_UPLOAD_ROUTE,
			auth: "required",
			handler: fenceUpload(scoped((req, res, slot) => handleThemeUpload(req, res, slot, hostInfo)))
		}), "dsh-any-background: theme import route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: VIDEO_ROUTE,
			auth: "anonymous",
			handler: scoped(serveVideo)
		}), "dsh-any-background: video route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "exact",
			path: UPLOAD_ROUTE,
			auth: "required",
			handler: fenceUpload(scoped(handleVideoUpload))
		}), "dsh-any-background: upload route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: WALLPAPER_ROUTE,
			auth: "anonymous",
			handler: scoped(serveWallpaper)
		}), "dsh-any-background: wallpaper route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "exact",
			path: WALLPAPER_UPLOAD_ROUTE,
			auth: "required",
			handler: fenceUpload(scoped(handleWallpaperUpload))
		}), "dsh-any-background: wallpaper upload route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: ROTATION_FILE_ROUTE,
			auth: "anonymous",
			handler: scoped(serveRotationFile)
		}), "dsh-any-background: rotation file route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: FONT_ROUTE,
			auth: "anonymous",
			handler: serveFont
		}), "dsh-any-background: font route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "exact",
			path: FONT_UPLOAD_ROUTE,
			auth: "required",
			handler: fenceUpload(handleFontUpload)
		}), "dsh-any-background: font upload route");
	});
}
//#endregion
export { DEFAULT_CONFIG, apply, inject, name };
