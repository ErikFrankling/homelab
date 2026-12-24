// Wake-up alarm (apps/wake.yaml, docs/wake.md): the page at
// https://wake.erikfrankling.duckdns.org and the alarm's rules (logic.mjs).
// Home Assistant only drives the devices: this server calls its REST API to
// play the song on the speakers, flash the lights and ring the phone.
//
// State is one JSON file on the PVC, so a restart in the middle of a run
// carries on ringing. There is deliberately no endpoint that ends a real run.
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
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
// incident.io On-call (alert source "Wake up alarm (Cloudflare)"): pages
// Erik's phone like an incident, through Do Not Disturb.
const INCIDENT_URL = process.env.INCIDENT_IO_URL || "";
const INCIDENT_TOKEN = process.env.INCIDENT_IO_TOKEN || "";
const DESKTOP_TOKEN = process.env.DESKTOP_TOKEN || "";
const PAGE_EVERY_MS = Number(process.env.PAGE_EVERY_MS || 5 * 60e3);
const PAGE = readFileSync(new URL("./index.html", import.meta.url), "utf8");

function hasDesktopToken(req) {
  if (!DESKTOP_TOKEN) return true;
  const header = req.headers["x-wake-desktop-token"];
  const auth = req.headers.authorization;
  const raw = typeof header === "string" ? header : typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const a = Buffer.from(raw);
  const b = Buffer.from(DESKTOP_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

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
  if (domain === "media_player" && SPOTIFY_URL) {
    const ids = [data?.entity_id].flat();
    if (ids.some(isSpotify)) {
      const rest = ids.filter((id) => !isSpotify(id));
      const ok = await spotifyCall(service, data);
      return rest.length ? (await call(domain, service, { ...data, entity_id: rest })) && ok : ok;
    }
  }
  try {
    await ha(`/api/services/${domain}/${service}`, data);
    return true;
  } catch (e) {
    console.error(`${domain}.${service}: ${e.message}`);
    return false;
  }
}

// --- Spotify Connect speaker on the PC (go-librespot) ----------------------
// Erik's JBL Clip 3 hangs off the PC over Bluetooth (dotfiles repo,
// modules/home-manager/wake-speaker.nix). go-librespot there is a Spotify
// Connect speaker with an HTTP API; it shows up here as "spotify.jbl" next to
// Home Assistant's media players. It can only play Spotify, so it has no beep
// fallback: it keeps retrying the song.
const SPOTIFY_URL = (process.env.SPOTIFY_SPEAKER_URL || "").replace(/\/$/, "");
const SPOTIFY_ID = "spotify.jbl";
const SPOTIFY_NAME = "JBL (PC, Spotify)";
const isSpotify = (id) => id === SPOTIFY_ID;

async function librespot(path, body) {
  const res = await fetch(SPOTIFY_URL + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10e3),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

// A Home Assistant-like state, so readiness and the page treat it the same.
async function spotifyState() {
  const st = { entity_id: SPOTIFY_ID, state: "unavailable", attributes: { friendly_name: SPOTIFY_NAME } };
  try {
    const { status, json } = await librespot("/status");
    if (status === 204 || !json?.username) {
      st.attributes.problem = 'not signed in to Spotify: pick "Wake alarm" as the speaker in the Spotify app once';
    } else {
      st.state = !json.stopped && !json.paused && json.track ? "playing" : "idle";
      st.attributes.volume_level = json.volume_steps ? json.volume / json.volume_steps : 0;
      st.attributes.repeat = json.repeat_track ? "one" : "off";
      st.attributes.volume_steps = json.volume_steps;
    }
  } catch (e) {
    if (/HTTP 503/.test(e.message)) st.attributes.problem = 'not signed in to Spotify yet (waiting for the spotify.com/pair code)';
    else st.attributes.problem = `unreachable (${e.cause?.code ?? e.message})`;
  }
  if (SPOTIFY_URL) known.states.set(SPOTIFY_ID, st);
  return st;
}

const spotifyUri = (link) => {
  const m = /open\.spotify\.com\/(?:intl-[a-z]+\/)?(track|album|playlist)\/([A-Za-z0-9]+)/.exec(link);
  return m ? `spotify:${m[1]}:${m[2]}` : link;
};

async function spotifyCall(service, data) {
  try {
    const steps = known.states.get(SPOTIFY_ID)?.attributes?.volume_steps || 100;
    if (service === "play_media") await librespot("/player/play", { uri: spotifyUri(data.media_content_id) });
    else if (service === "repeat_set") await librespot("/player/repeat_track", { repeat_track: data.repeat === "one" });
    else if (service === "volume_set") await librespot("/player/volume", { volume: Math.round(data.volume_level * steps) });
    else if (service === "media_stop") await librespot("/player/pause", {});
    return true; // turn_on and volume_mute mean nothing to it
  } catch (e) {
    console.error(`spotify ${service}: ${e.message}`);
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
    const sp = SPOTIFY_URL ? await spotifyState() : null; // before the swap, so the page never sees it missing
    known = {
      states: new Map(states.map((s) => [s.entity_id, s])),
      phone: Object.keys(notify).find((n) => n.startsWith("mobile_app_")) ?? null,
      ok: true,
      at: Date.now(),
      error: null,
    };
    if (sp) known.states.set(SPOTIFY_ID, sp);
  } catch (e) {
    known = { ...known, ok: false, at: Date.now(), error: e.message };
    console.error(`Home Assistant: ${e.message}`);
  }
}
async function entityState(id) {
  if (isSpotify(id)) return spotifyState();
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
    const name = st?.attributes?.friendly_name ?? id;
    const offline = isSpotify(id) ? !st || st.state === "unavailable" : known.ok && (!st || st.state === "unavailable");
    if (offline) problems.push(st?.attributes?.problem ? `${name}: ${st.attributes.problem}` : `${name} is offline`);
  }
  if (known.ok && !known.phone) problems.push("the Home Assistant phone app is not connected");
  if (!INCIDENT_URL || !INCIDENT_TOKEN) problems.push("incident.io paging is not configured");
  return { ready: problems.length === 0, problems };
}

// --- Ringing --------------------------------------------------------------

// Per speaker: when the song was last started, whether it ever played, and
// whether it fell back to the beep because the song would not start.
const speakers = new Map();
let flash = { at: 0, step: -1 };
let phoneAt = 0;
let lastPhase = null;

async function startPlaying(id, volume, now) {
  const t = speakers.get(id) ?? { songFailed: false };
  const useSong = state.settings.song && (!t.songFailed || isSpotify(id));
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
    if (st.attributes.repeat && st.attributes.repeat !== "one") await call("media_player", "repeat_set", { entity_id: id, repeat: "one" });
    return;
  }
  if (t && now - t.startedAt < SONG_START_MS) return; // still starting
  if (t && t.song && !t.played && !isSpotify(id)) { // a Spotify-only speaker has no beep: it retries the song
    t.songFailed = true; // Spotify never started: the beep from now on
    log(`The song did not start on ${st.attributes.friendly_name ?? id}: playing the beep alarm`);
  }
  await startPlaying(id, volume, now);
}

// The lights ring in the pattern from the settings (logic.mjs,
// LIGHT_PATTERNS): colour bulbs step through the chosen colours, white-only
// bulbs (they can't show colours) use the chosen white. One step every
// lightSpeedMs, from its own fast loop (lightLoop) so it isn't tied to the
// 2-second alarm loop.
const COLOUR_MODES = ["hs", "rgb", "rgbw", "rgbww", "xy"];
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
async function lightsOn(ids, s, colourIndex, brightness) {
  if (!ids.length) return;
  const colour = ids.filter((id) => (known.states.get(id)?.attributes?.supported_color_modes ?? []).some((m) => COLOUR_MODES.includes(m)));
  const white = ids.filter((id) => !colour.includes(id));
  const colours = s.lightColors?.length ? s.lightColors : ["#ff0000"];
  await Promise.all([
    colour.length && call("light", "turn_on", { entity_id: colour, brightness_pct: brightness, rgb_color: hexRgb(colours[colourIndex % colours.length]), transition: 0 }),
    white.length && call("light", "turn_on", { entity_id: white, brightness_pct: brightness, color_temp_kelvin: s.whiteKelvin ?? 6500, transition: 0 }),
  ]);
}
const lightsOff = (ids) => ids.length && call("light", "turn_off", { entity_id: ids, transition: 0 });

async function flashLights(now, s) {
  const lights = s.lights;
  if (!lights.length || now - flash.at < (s.lightSpeedMs ?? 1500)) return;
  const step = (flash.step ?? -1) + 1;
  flash = { at: now, step };
  const even = step % 2 === 0;
  const half = Math.floor(step / 2); // a colour per on/off pair
  if (s.lightPattern === "pulse") return lightsOn(lights, s, half, even ? 100 : 15);
  if (s.lightPattern === "steady") return lightsOn(lights, s, step, 100);
  if (s.lightPattern === "alternate" && lights.length > 1) {
    const a = lights.filter((_, i) => i % 2 === 0);
    const b = lights.filter((_, i) => i % 2 === 1);
    const [on, off] = even ? [a, b] : [b, a];
    return Promise.all([lightsOn(on, s, half, 100), lightsOff(off)]);
  }
  return even ? lightsOn(lights, s, half, 100) : lightsOff(lights); // blink
}

// The lights the everyday controls steer: the alarm's lights, or every light
// Home Assistant has when none are chosen.
const everydayLights = () => (state.settings.lights.length ? state.settings.lights : [...known.states.keys()].filter((id) => id.startsWith("light.")));

// Preview from the settings page: the pattern for a few seconds, then the
// lights go back to how they were.
let preview = null;
const PREVIEW_MS = Number(process.env.PREVIEW_MS || 8000);
async function restoreLights(saved) {
  for (const st of saved) {
    const id = st.entity_id;
    if (st.state !== "on") {
      await call("light", "turn_off", { entity_id: id });
      continue;
    }
    const a = st.attributes ?? {};
    const data = { entity_id: id, brightness: a.brightness ?? 255 };
    if (a.color_mode === "color_temp" && a.color_temp_kelvin) data.color_temp_kelvin = a.color_temp_kelvin;
    else if (a.hs_color) data.hs_color = a.hs_color;
    await call("light", "turn_on", data);
  }
}
// After the alarm, a test or a preview, the lights must end up where they
// belong even when a Thread bulb drops a command or a late blink lands after
// the "back to normal" one (2026-12-04: one bulb stayed red after a test).
// So: send the end state, then check every light every 3 s and resend to the
// ones that are not there yet, for up to a minute.
let settle = null; // { targets: Map(id -> wanted state), until, nextAt }
const SETTLE_EVERY_MS = Number(process.env.SETTLE_EVERY_MS || 3000);
function normalTargets(ids, on = true) {
  const s = state.settings;
  return new Map(ids.map((id) => [id, on ? { state: "on", attributes: { brightness: Math.round((s.normalBrightness ?? 100) * 2.55), color_mode: "color_temp", color_temp_kelvin: s.normalKelvin ?? 4000 } } : { state: "off" }]));
}
function settleTo(targets) {
  settle = { targets, until: Date.now() + 60e3, nextAt: 0 };
}
const near = (a, b, tol) => a != null && b != null && Math.abs(a - b) <= tol;
function lightThere(st, want) {
  if (!st || st.state === "unavailable") return false;
  if (want.state !== "on") return st.state === "off";
  const a = st.attributes ?? {};
  const w = want.attributes ?? {};
  if (st.state !== "on" || !near(a.brightness, w.brightness ?? 255, 8)) return false;
  if (w.color_mode === "color_temp") return a.color_mode === "color_temp" && near(a.color_temp_kelvin, w.color_temp_kelvin, 200);
  return true;
}
async function settleStep(now) {
  if (now < settle.nextAt) return;
  settle.nextAt = now + SETTLE_EVERY_MS;
  const off = [];
  for (const [id, want] of settle.targets) {
    if (lightThere(await entityState(id), want)) continue;
    off.push(id);
    await restoreLights([{ ...want, entity_id: id }]);
  }
  if (!off.length) settle = null;
  else if (now > settle.until) {
    console.error(`lights: gave up setting ${off.join(", ")}`);
    settle = null;
  }
}

let lightBusy = false;
let lightMode = null; // "alarm" | "preview" | null
async function lightLoop() {
  if (lightBusy) return;
  lightBusy = true;
  try {
    const now = Date.now();
    const phase = state.run?.phase;
    if (phase === "ringing" || phase === "checkin") {
      preview = null; // the alarm wins
      settle = null;
      lightMode = "alarm";
      await flashLights(now, state.settings);
    } else if (preview && now < preview.until) {
      lightMode = "preview";
      settle = null;
      await flashLights(now, preview.settings);
    } else {
      if (lightMode === "alarm") settleTo(normalTargets(state.settings.lights)); // answered: the everyday light
      if (lightMode === "preview" && preview) settleTo(new Map(preview.saved.map((st) => [st.entity_id, st]))); // as they were
      if (lightMode) {
        preview = null;
        lightMode = null;
        flash = { at: 0, step: -1 };
      }
      if (settle) await settleStep(now);
    }
  } catch (e) {
    console.error(`lights: ${e.stack}`);
  } finally {
    lightBusy = false;
  }
}

// incident.io: a page when the alarm starts ringing, again every 5 minutes
// while it rings, and one per check-in. Each page has its own key (one key
// only pages once); all of a run's pages are resolved once it is answered.
async function incident(status, key, title) {
  if (!INCIDENT_URL || !INCIDENT_TOKEN) return false;
  try {
    const res = await fetch(INCIDENT_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${INCIDENT_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        description: DESKTOP_TOKEN ? `Get out of bed and solve the sum in the Wake-up desktop app on your PC. (${SITE})` : `Answer the sum at ${SITE} to stop it.`,
        deduplication_key: key,
        status,
        source_url: SITE,
      }),
      signal: AbortSignal.timeout(10e3),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return true;
  } catch (e) {
    console.error(`incident.io ${status} ${key}: ${e.message}`);
    return false;
  }
}

async function pageErik(now) {
  const run = state.run;
  const pages = (state.pages ??= { open: [], spell: null, lastAt: 0 });
  const spell = run.phase === "ringing" ? `ring ${run.ringSince}` : `checkin ${run.deadlineAt}`;
  if (pages.spell === spell && (run.phase !== "ringing" || now - pages.lastAt < PAGE_EVERY_MS)) return;
  if (now - (pages.failedAt ?? 0) < 30e3) return; // incident.io down: retry every 30 s
  const key = `wake-${new Date(now).toISOString()}`;
  const title = `${run.test ? "TEST: " : ""}${run.phase === "ringing" ? "WAKE UP ERIK" : "Wake-up check-in: are you up?"}`;
  if (await incident("firing", key, title)) {
    Object.assign(pages, { spell, lastAt: now, failedAt: 0 });
    pages.open.push({ key, title });
  } else pages.failedAt = now;
  save();
}

async function resolvePages() {
  const open = state.pages?.open ?? [];
  if (!open.length) return;
  const left = [];
  for (const p of open) if (!(await incident("resolved", p.key, p.title))) left.push(p);
  state.pages.open = left;
  save();
}

async function ringPhone(now, soft) {
  const run = state.run;
  if (!known.phone || now - phoneAt < (soft ? 60e3 : 30e3)) return;
  phoneAt = now;
  const q = L.questionText(run.question);
  const prefix = run.test ? "TEST: " : "";
  await call("notify", known.phone, {
    title: prefix + (soft ? "Check-in: are you up?" : "Wake up!"),
    message: DESKTOP_TOKEN ? "Get out of bed and solve the sum in the Wake-up app on your PC." : `What is ${q}? Tap to answer.`,
    data: { tag: "wake", channel: "alarm_stream", priority: "high", ttl: 0, persistent: true, sticky: "true", clickAction: SITE },
  });
  await call("notify", known.phone, {
    message: "TTS",
    data: {
      tts_text: DESKTOP_TOKEN
        ? `${run.test ? "Test. " : ""}${soft ? "Check in. Walk to your PC to answer." : "Wake up Erik! Get out of bed and walk to your PC."}`
        : `${run.test ? "Test. " : ""}${soft ? "Check in." : "Wake up Erik!"} What is ${q.replace("×", "times")}?`,
      media_stream: run.test ? "alarm_stream" : "alarm_stream_max",
      ttl: 0,
      priority: "high",
    },
  });
}

async function quiet() {
  const s = state.settings;
  if (s.speakers.length) await call("media_player", "media_stop", { entity_id: s.speakers });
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
    if (state.pages?.open?.length) await resolvePages(); // also after a restart
    return;
  }
  const soft = phase === "checkin";
  const rs = L.runSettings(state);
  const volume = (rs.volume / 100) * (soft ? 0.7 : 1);
  await Promise.all([
    ...state.settings.speakers.map((id) => keepPlaying(id, volume, now)),
    ringPhone(now, soft),
    pageErik(now),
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

function view(isDesktop = false) {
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
    desktopOnly: Boolean(DESKTOP_TOKEN),
    settings: state.settings,
    lightPatterns: L.LIGHT_PATTERNS,
    lightsNow: (() => {
      const sts = everydayLights().map((id) => known.states.get(id)).filter(Boolean);
      const on = sts.filter((st) => st.state === "on");
      return { count: sts.length, on: on.length, brightness: on.length ? Math.round(on.reduce((n, st) => n + (st.attributes.brightness ?? 0), 0) / on.length / 2.55) : 0 };
    })(),
    run: run && {
      test: run.test,
      phase: run.phase,
      question: (run.phase === "ringing" || run.phase === "checkin") && (!DESKTOP_TOKEN || isDesktop) ? L.questionText(run.question) : null,
      done: run.done,
      checkins: rs.checkins,
      canEmergencyOff: L.canEmergencyOff(state),
      nextCheckinAt: run.nextCheckinAt,
      deadlineAt: run.deadlineAt,
      startedAt: run.startedAt,
    },
    next: next && { at: next.toISOString(), text: `${L.dayKey(next) === L.dayKey(now) ? "today" : "tomorrow"} ${hhmm(next)}` },
    locked: L.locked(state, now),
    readiness: readiness(),
    phone: known.phone,
    devices: { speakers: [...list("media_player."), ...list("spotify.")], lights: list("light.") },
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
      const json = JSON.stringify(view(false)).replace(/</g, "\\u003c");
      return send(res, 200, PAGE.replace("<!--DATA-->", `<script>window.__DATA__=${json}</script>`), "text/html; charset=utf-8");
    }
    const isDesktop = hasDesktopToken(req);
    if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, view(isDesktop));
    if (req.method !== "POST") return send(res, 404, { error: "not found" });
    const input = await body(req);
    const now = new Date();
    if (url.pathname === "/api/answer") {
      if (!isDesktop) return send(res, 403, { error: "Get out of bed: solve the sum in the Wake-up desktop app on your PC." });
      const result = L.answer(state, now, input.answer, { minuteMs: MINUTE_MS });
      save();
      loop();
      return send(res, 200, { result, state: view(true) });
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
      return send(res, 200, view(isDesktop));
    }
    if (url.pathname === "/api/test") {
      const why = L.locked(state, now);
      if (why) return send(res, 409, { error: `Locked: ${why}` });
      L.start(state, now, { test: true });
      save();
      loop();
      return send(res, 200, view(isDesktop));
    }
    // Everyday light: on/off, brightness and warmth for all the lights at once.
    if (url.pathname === "/api/lights") {
      const phase = state.run?.phase;
      if (phase === "ringing" || phase === "checkin") return send(res, 409, { error: "The alarm has the lights now. Answer the sum first." });
      if (preview) return send(res, 409, { error: "A light preview is running; try again in a few seconds." });
      let s;
      try {
        s = L.cleanSettings(state.settings, { normalBrightness: input.brightness, normalKelvin: input.kelvin });
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
      const ids = everydayLights();
      if (!ids.length) return send(res, 400, { error: "No lights in Home Assistant." });
      state.settings = s;
      save();
      if (input.on === false) await call("light", "turn_off", { entity_id: ids });
      else await call("light", "turn_on", { entity_id: ids, brightness_pct: s.normalBrightness, color_temp_kelvin: s.normalKelvin });
      settleTo(normalTargets(ids, input.on !== false)); // and make sure every bulb got it
      await Promise.all(ids.map((id) => entityState(id)));
      return send(res, 200, view(isDesktop));
    }
    if (url.pathname === "/api/lights/preview") {
      if (state.run) return send(res, 409, { error: "Not while the alarm or a test is running." });
      let s;
      try {
        s = L.cleanSettings(state.settings, input);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
      if (!s.lights.length) return send(res, 400, { error: "Choose some lights first." });
      const saved = preview?.saved ?? (await Promise.all(s.lights.map((id) => entityState(id)))).filter(Boolean);
      flash = { at: 0, step: -1 };
      preview = { until: Date.now() + PREVIEW_MS, settings: s, saved };
      return send(res, 200, view(isDesktop));
    }
    if (url.pathname === "/api/away") {
      const why = L.setAway(state, now, Boolean(input.away));
      if (why) return send(res, 409, { error: `Not now: ${why}.` });
      save();
      loop();
      return send(res, 200, view(isDesktop));
    }
    if (url.pathname === "/api/emergency-off") {
      const why = L.emergencyOff(state, now, input.phrase);
      if (why) return send(res, 409, { error: `Not now: ${why}.` });
      save();
      loop();
      return send(res, 200, view(isDesktop));
    }
    if (url.pathname === "/api/test/stop") {
      if (!L.stopTest(state, now)) return send(res, 409, { error: "Only a test run can be stopped. Answer the sums to finish the alarm." });
      save();
      loop();
      return send(res, 200, view(isDesktop));
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
}).listen(PORT, () => console.log(`wake on :${PORT}, Home Assistant ${HA}`));

if (state.run) console.log(`Resuming a ${state.run.test ? "test" : "real"} run in phase ${state.run.phase}`);
refresh().then(loop);
setInterval(loop, TICK_MS);
setInterval(lightLoop, Math.min(100, TICK_MS));
