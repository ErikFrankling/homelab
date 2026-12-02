// Wake-up alarm (apps/wake.yaml, docs/wake.md): the page at
// https://wake.erikfrankling.duckdns.org and the alarm's rules (logic.mjs).
// Home Assistant only drives the devices: this server calls its REST API to
// play the song on the speakers, flash the lights and ring the phone.
//
// State is one JSON file on the PVC, so a restart in the middle of a run
// carries on ringing. There is deliberately no endpoint that ends a real run.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import * as L from "./logic.mjs";

const PORT = Number(process.env.PORT || 8080);
const DATA = process.env.DATA_FILE || "/data/state.json";
const HA = (process.env.HA_URL || "http://home-assistant.homelab.svc:8123").replace(/\/$/, "");
const HA_TOKEN = process.env.HA_TOKEN || "";
const NOTIFY_URL = process.env.NOTIFY_URL || "http://notify-gateway.homelab.svc/v1/notify";
const NOTIFY_AUTH = process.env.NOTIFY_AUTHORIZATION || "";
const SITE = process.env.SITE_URL || "https://wake.erikfrankling.duckdns.org";
// Served by Home Assistant (hostNetwork, so speakers on the LAN reach it).
const BEEP = process.env.BEEP_URL || "http://192.168.50.100:8123/local/wake/alarm.mp3";
// Only tests change these two: how long a "minute" of a run is, and the loop.
const MINUTE_MS = Number(process.env.MINUTE_MS || 60e3);
const TICK_MS = Number(process.env.TICK_MS || 2000);
const SONG_START_MS = Number(process.env.SONG_START_MS || 20e3);
const READINESS_AT = process.env.READINESS_AT || "22:30";
const PAGE = readFileSync(new URL("./index.html", import.meta.url), "utf8");

let state = { settings: { ...L.DEFAULT_SETTINGS }, run: null, history: [] };
if (existsSync(DATA)) {
  const saved = JSON.parse(readFileSync(DATA, "utf8"));
  state = { ...state, ...saved, settings: { ...L.DEFAULT_SETTINGS, ...saved.settings } };
}
function save() {
  writeFileSync(DATA + ".tmp", JSON.stringify(state, null, 1));
  renameSync(DATA + ".tmp", DATA);
}

// --- Home Assistant -------------------------------------------------------

async function ha(path, body) {
  const res = await fetch(HA + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${HA_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10e3),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}
// A device call that fails must never stop the alarm loop.
async function call(domain, service, data) {
  try {
    await ha(`/api/services/${domain}/${service}`, data);
    return true;
  } catch (e) {
    console.error(`${domain}.${service}: ${e.message}`);
    return false;
  }
}

// What Home Assistant knows, refreshed every 15 s: entity states and the
// phone's notify service (the first mobile_app_* one).
let known = { states: new Map(), phone: null, ok: false, at: 0, error: null };
async function refresh() {
  try {
    const [states, services] = await Promise.all([ha("/api/states"), ha("/api/services")]);
    const notify = services.find((s) => s.domain === "notify")?.services ?? {};
    known = {
      states: new Map(states.map((s) => [s.entity_id, s])),
      phone: Object.keys(notify).find((n) => n.startsWith("mobile_app_")) ?? null,
      ok: true,
      at: Date.now(),
      error: null,
    };
  } catch (e) {
    known = { ...known, ok: false, at: Date.now(), error: e.message };
    console.error(`Home Assistant: ${e.message}`);
  }
}
async function entityState(id) {
  try {
    const s = await ha(`/api/states/${id}`);
    known.states.set(id, s);
    return s;
  } catch {
    return known.states.get(id) ?? null;
  }
}

function readiness() {
  const problems = [];
  const s = state.settings;
  if (!s.enabled) problems.push("the alarm is switched off");
  if (!known.ok) problems.push(`Home Assistant is unreachable (${known.error ?? "not checked yet"})`);
  if (!s.speakers.length) problems.push("no speaker chosen");
  for (const id of [...s.speakers, ...s.lights]) {
    const st = known.states.get(id);
    if (known.ok && (!st || st.state === "unavailable")) problems.push(`${st?.attributes?.friendly_name ?? id} is offline`);
  }
  if (known.ok && !known.phone) problems.push("the Home Assistant phone app is not connected");
  return { ready: problems.length === 0, problems };
}

// --- Ringing --------------------------------------------------------------

// Per speaker: when the song was last started, whether it ever played, and
// whether it fell back to the beep because the song would not start.
const speakers = new Map();
let flash = { at: 0, red: false };
let phoneAt = 0;
let lastPhase = null;

async function startPlaying(id, volume, now) {
  const t = speakers.get(id) ?? { songFailed: false };
  const useSong = state.settings.song && !t.songFailed;
  await call("media_player", "turn_on", { entity_id: id });
  await call("media_player", "volume_mute", { entity_id: id, is_volume_muted: false });
  await call("media_player", "volume_set", { entity_id: id, volume_level: volume });
  await call("media_player", "repeat_set", { entity_id: id, repeat: "one" });
  await call("media_player", "play_media", {
    entity_id: id,
    media_content_id: useSong ? state.settings.song : BEEP,
    media_content_type: "music",
  });
  speakers.set(id, { ...t, startedAt: now, song: useSong, played: false });
}

// Playing, at the volume, not muted: whatever happened to the speaker since.
async function keepPlaying(id, volume, now) {
  const st = await entityState(id);
  if (!st || st.state === "unavailable") return;
  const t = speakers.get(id);
  if (st.state === "playing") {
    if (t) t.played = true;
    const level = Number(st.attributes.volume_level ?? 0);
    if (level < volume - 0.02) await call("media_player", "volume_set", { entity_id: id, volume_level: volume });
    if (st.attributes.is_volume_muted) await call("media_player", "volume_mute", { entity_id: id, is_volume_muted: false });
    return;
  }
  if (t && now - t.startedAt < SONG_START_MS) return; // still starting
  if (t && t.song && !t.played) {
    t.songFailed = true; // Spotify never started: the beep from now on
    log(`The song did not start on ${st.attributes.friendly_name ?? id}: playing the beep alarm`);
  }
  await startPlaying(id, volume, now);
}

async function flashLights(now) {
  if (!state.settings.lights.length || now - flash.at < 1500) return;
  flash = { at: now, red: !flash.red };
  await call("light", "turn_on", {
    entity_id: state.settings.lights,
    brightness_pct: 100,
    ...(flash.red ? { rgb_color: [255, 0, 0] } : { color_temp_kelvin: 6000 }),
    transition: 0,
  });
}

async function ringPhone(now, soft) {
  const run = state.run;
  if (!known.phone || now - phoneAt < (soft ? 60e3 : 30e3)) return;
  phoneAt = now;
  const q = L.questionText(run.question);
  const prefix = run.test ? "TEST: " : "";
  await call("notify", known.phone, {
    title: prefix + (soft ? "Check-in: are you up?" : "Wake up!"),
    message: `What is ${q}? Tap to answer.`,
    data: { tag: "wake", channel: "alarm_stream", priority: "high", ttl: 0, persistent: true, sticky: "true", clickAction: SITE },
  });
  await call("notify", known.phone, {
    message: "TTS",
    data: {
      tts_text: `${run.test ? "Test. " : ""}${soft ? "Check in." : "Wake up Erik!"} What is ${q.replace("×", "times")}?`,
      media_stream: run.test ? "alarm_stream" : "alarm_stream_max",
      ttl: 0,
      priority: "high",
    },
  });
}

async function quiet() {
  const s = state.settings;
  if (s.speakers.length) await call("media_player", "media_stop", { entity_id: s.speakers });
  if (s.lights.length) await call("light", "turn_on", { entity_id: s.lights, brightness_pct: 100, color_temp_kelvin: 5000 });
  if (known.phone) await call("notify", known.phone, { message: "clear_notification", data: { tag: "wake" } });
  speakers.clear();
  phoneAt = 0;
}

async function devices(now) {
  const phase = state.run?.phase ?? null;
  const asking = phase === "ringing" || phase === "checkin";
  const wasAsking = lastPhase === "ringing" || lastPhase === "checkin";
  if (phase !== lastPhase) phoneAt = 0; // a new question rings the phone at once
  lastPhase = phase;
  if (!asking) {
    if (wasAsking) await quiet();
    return;
  }
  const soft = phase === "checkin";
  const rs = L.runSettings(state);
  const volume = (rs.volume / 100) * (soft ? 0.7 : 1);
  await Promise.all([
    ...state.settings.speakers.map((id) => keepPlaying(id, volume, now)),
    flashLights(now),
    ringPhone(now, soft),
  ]);
}

// --- The loop -------------------------------------------------------------

function log(text) {
  state.history = [...state.history, { at: new Date().toISOString(), text }].slice(-60);
  save();
}

async function readinessCheck(now) {
  const day = L.dayKey(now);
  const [h, m] = READINESS_AT.split(":").map(Number);
  if (state.readinessDay === day || now.getHours() * 60 + now.getMinutes() < h * 60 + m) return;
  state.readinessDay = day;
  save();
  const r = readiness();
  if (!state.settings.enabled || r.ready) return;
  await notifyErik("Wake-up alarm is not ready", `Tomorrow's alarm (${state.settings.time}) has problems: ${r.problems.join("; ")}.`);
}

async function notifyErik(title, message) {
  if (!NOTIFY_AUTH) return;
  try {
    const res = await fetch(NOTIFY_URL, {
      method: "POST",
      headers: { Authorization: NOTIFY_AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ title, message, priority: "normal", url: SITE, tag: "wake-alarm" }),
      signal: AbortSignal.timeout(10e3),
    });
    console.log(`notify-gateway: HTTP ${res.status} ${await res.text()}`);
  } catch (e) {
    console.error(`notify-gateway: ${e.message}`);
  }
}

let busy = false;
async function loop() {
  if (busy) return;
  busy = true;
  try {
    const now = new Date();
    if (Date.now() - known.at > 15e3) await refresh();
    if (L.tick(state, now, { minuteMs: MINUTE_MS })) save();
    await devices(now.getTime());
    await readinessCheck(now);
  } catch (e) {
    console.error(`loop: ${e.stack}`);
  } finally {
    busy = false;
  }
}

// --- HTTP -----------------------------------------------------------------

const hhmm = (d) => (d ? new Date(d).toTimeString().slice(0, 5) : null);

function view() {
  const now = new Date();
  const run = state.run;
  const rs = L.runSettings(state);
  const next = L.nextAlarm(state, now);
  const list = (prefix) =>
    [...known.states.values()]
      .filter((s) => s.entity_id.startsWith(prefix))
      .map((s) => ({ id: s.entity_id, name: s.attributes.friendly_name ?? s.entity_id, state: s.state }))
      .sort((a, b) => a.name.localeCompare(b.name));
  return {
    now: now.toISOString(),
    settings: state.settings,
    run: run && {
      test: run.test,
      phase: run.phase,
      question: run.phase === "ringing" || run.phase === "checkin" ? L.questionText(run.question) : null,
      done: run.done,
      checkins: rs.checkins,
      nextCheckinAt: run.nextCheckinAt,
      deadlineAt: run.deadlineAt,
      startedAt: run.startedAt,
    },
    next: next && { at: next.toISOString(), text: `${L.dayKey(next) === L.dayKey(now) ? "today" : "tomorrow"} ${hhmm(next)}` },
    locked: L.locked(state, now),
    readiness: readiness(),
    phone: known.phone,
    devices: { speakers: list("media_player."), lights: list("light.") },
    history: state.history.slice(-25).reverse().map((h) => ({ ...h, time: hhmm(h.at) })),
  };
}

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

async function body(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20e3) throw new Error("body too large");
  }
  return raw ? JSON.parse(raw) : {};
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, "ok", "text/plain");
    if (req.method === "GET" && url.pathname === "/") {
      const json = JSON.stringify(view()).replace(/</g, "\\u003c");
      return send(res, 200, PAGE.replace("<!--DATA-->", `<script>window.__DATA__=${json}</script>`), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, view());
    if (req.method !== "POST") return send(res, 404, { error: "not found" });
    const input = await body(req);
    const now = new Date();
    if (url.pathname === "/api/answer") {
      const result = L.answer(state, now, input.answer, { minuteMs: MINUTE_MS });
      save();
      loop();
      return send(res, 200, { result, state: view() });
    }
    if (url.pathname === "/api/settings") {
      const why = L.locked(state, now);
      if (why) return send(res, 409, { error: `Locked: ${why}` });
      try {
        state.settings = L.cleanSettings(state.settings, input);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
      L.tick(state, now, { minuteMs: MINUTE_MS }); // a time set to now starts at once
      log("Settings changed");
      return send(res, 200, view());
    }
    if (url.pathname === "/api/test") {
      const why = L.locked(state, now);
      if (why) return send(res, 409, { error: `Locked: ${why}` });
      L.start(state, now, { test: true });
      save();
      loop();
      return send(res, 200, view());
    }
    if (url.pathname === "/api/test/stop") {
      if (!L.stopTest(state, now)) return send(res, 409, { error: "Only a test run can be stopped. Answer the sums to finish the alarm." });
      save();
      loop();
      return send(res, 200, view());
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
}).listen(PORT, () => console.log(`wake on :${PORT}, Home Assistant ${HA}`));

if (state.run) console.log(`Resuming a ${state.run.test ? "test" : "real"} run in phase ${state.run.phase}`);
refresh().then(loop);
setInterval(loop, TICK_MS);
