// End-to-end test of the wake-up alarm (kubernetes/homelab/config/wake)
// against a fake Home Assistant, with a run "minute" of 1.5 seconds.
//   node ops/wake/test.mjs
// Exit 0 when every check passes. Leaves nothing behind.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER = new URL("../../kubernetes/homelab/config/wake/server.mjs", import.meta.url).pathname;
const SONG = "https://open.spotify.com/track/0nrRP2bk19rLc0orkWPQk2";
const BEEP = "http://beep.test/alarm.mp3";
const dir = mkdtempSync(join(tmpdir(), "wake-test-"));
const DATA = join(dir, "state.json");

// --- Fake Home Assistant ---
const ha = {
  spotifyWorks: true,
  pages: [],
  calls: [],
  librespot: { loggedIn: false, stopped: true, paused: false, uri: null, volume: 20, repeat: false, calls: [] },
  states: {
    "media_player.bedroom": { entity_id: "media_player.bedroom", state: "idle", attributes: { friendly_name: "Bedroom", volume_level: 0.1, is_volume_muted: false } },
    "light.bedroom": { entity_id: "light.bedroom", state: "off", attributes: { friendly_name: "Bedroom light", supported_color_modes: ["color_temp", "xy"] } },
    "light.ceiling": { entity_id: "light.ceiling", state: "off", attributes: { friendly_name: "Ceiling (white only)", supported_color_modes: ["color_temp"] } },
  },
};
const haServer = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const json = (b) => (res.writeHead(200, { "Content-Type": "application/json" }), res.end(JSON.stringify(b)));
  // Fake go-librespot on the PC (the JBL): /librespot/...
  if (req.url.startsWith("/librespot/")) {
    const sp = ha.librespot;
    const path = req.url.slice(10);
    const data = JSON.parse(raw || "{}");
    sp.calls.push({ path, data, at: Date.now() });
    if (path === "/status") return sp.loggedIn ? json({ username: "erik", stopped: sp.stopped, paused: sp.paused, track: sp.uri ? { uri: sp.uri } : null, volume: sp.volume, volume_steps: 100, repeat_track: sp.repeat }) : res.writeHead(204).end();
    if (path === "/player/play") Object.assign(sp, { uri: data.uri, stopped: false, paused: false, repeat: false });
    if (path === "/player/repeat_track") sp.repeat = data.repeat_track;
    if (path === "/player/volume") sp.volume = data.volume;
    if (path === "/player/pause") sp.paused = true;
    return res.writeHead(200).end();
  }
  // Fake incident.io alert source.
  if (req.url === "/incident") {
    if (req.headers.authorization !== "Bearer inc-token") return res.writeHead(401).end("{}");
    ha.pages.push({ ...JSON.parse(raw), at: Date.now() });
    return json({ status: "success" });
  }
  if (req.headers.authorization !== "Bearer test-token") return res.writeHead(401).end("{}");
  if (req.url === "/api/states") return json(Object.values(ha.states));
  if (req.url === "/api/services") return json([{ domain: "notify", services: { mobile_app_pixel: {}, notify: {} } }, { domain: "light", services: {} }]);
  if (req.url.startsWith("/api/states/")) return json(ha.states[req.url.slice(12)] ?? {});
  const [, , , domain, service] = req.url.split("/");
  const data = JSON.parse(raw || "{}");
  ha.calls.push({ domain, service, data, at: Date.now() });
  if (domain === "light") {
    for (const id of [data.entity_id].flat()) {
      const l = ha.states[id];
      if (!l) continue;
      if (ha.dropLight === id) { ha.dropLight = null; ha.dropped = true; continue; } // a Thread bulb missing a command
      if (service === "turn_off") l.state = "off";
      if (service === "turn_on") {
        l.state = "on";
        if (data.brightness_pct != null) l.attributes.brightness = Math.round(data.brightness_pct * 2.55);
        if (data.brightness != null) l.attributes.brightness = data.brightness;
        if (data.color_temp_kelvin) Object.assign(l.attributes, { color_mode: "color_temp", color_temp_kelvin: data.color_temp_kelvin });
        if (data.rgb_color || data.hs_color) Object.assign(l.attributes, { color_mode: "hs", color_temp_kelvin: null });
      }
    }
  }
  const mp = ha.states["media_player.bedroom"];
  if (domain === "media_player") {
    if (service === "volume_set") mp.attributes.volume_level = data.volume_level;
    if (service === "volume_mute") mp.attributes.is_volume_muted = data.is_volume_muted;
    if (service === "media_stop") mp.state = "idle";
    if (service === "play_media") {
      mp.attributes.media_content_id = data.media_content_id;
      mp.state = data.media_content_id === SONG && !ha.spotifyWorks ? "idle" : "playing";
    }
  }
  json([]);
});
await new Promise((r) => haServer.listen(0, "127.0.0.1", r));
const HA_URL = `http://127.0.0.1:${haServer.address().port}`;

// --- The wake server ---
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const DESKTOP_TOKEN = "test-desktop-token";
let proc;
async function startServer() {
  proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(PORT), DATA_FILE: DATA, HA_URL, HA_TOKEN: "test-token", BEEP_URL: BEEP, MINUTE_MS: "1500", TICK_MS: "200", SONG_START_MS: "1000", NOTIFY_AUTHORIZATION: "", INCIDENT_IO_URL: `${HA_URL}/incident`, INCIDENT_IO_TOKEN: "inc-token", DESKTOP_TOKEN, SPOTIFY_SPEAKER_URL: `${HA_URL}/librespot`, PAGE_EVERY_MS: "2500", PREVIEW_MS: "1500", SETTLE_EVERY_MS: "400", TZ: "Europe/Stockholm" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(`  [server] ${d}`));
  proc.stderr.on("data", (d) => process.stdout.write(`  [server!] ${d}`));
  await until(async () => (await fetch(`${BASE}/healthz`).catch(() => null))?.ok, "server up");
}
async function stopServer() {
  proc.kill();
  await new Promise((r) => proc.once("exit", r));
}

// --- Helpers ---
let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  check(false, `timed out waiting for: ${what}`);
  return false;
}
const state = async (desktop = false) => (await fetch(`${BASE}/api/state`, desktop ? { headers: { "X-Wake-Desktop-Token": DESKTOP_TOKEN } } : {})).json();
const post = async (path, body, headers = {}) => {
  const res = await fetch(BASE + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
  return { status: res.status, body: await res.json() };
};
const answerDesktop = (ans) => post("/api/answer", { answer: ans }, { "X-Wake-Desktop-Token": DESKTOP_TOKEN });
const expected = () => {
  const q = JSON.parse(readFileSync(DATA, "utf8")).run.question;
  return q.a * q.b + q.c;
};
const called = (domain, service, pred = () => true, since = 0) => ha.calls.some((c) => c.at >= since && c.domain === domain && c.service === service && pred(c.data));
const phase = async () => (await state()).run?.phase ?? "idle";

try {
  await startServer();
  let s = await state();
  let r;
  check(s.readiness.problems.includes("no speaker chosen"), "readiness: no speaker chosen before setup");
  check(s.phone === "mobile_app_pixel", "the phone's notify service is found by itself");
  check(s.devices.speakers.some((d) => d.id === "spotify.jbl"), "the PC speaker is listed with the speakers");
  r = await post("/api/settings", { speakers: ["spotify.jbl"] });
  check(r.status === 200 && r.body.readiness.problems.some((p) => /JBL.*not signed in to Spotify/.test(p)), "readiness: the PC speaker must be signed in to Spotify once");
  ha.librespot.loggedIn = true;

  // A real alarm, set to go off now.
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  r = await post("/api/settings", { speakers: ["media_player.bedroom", "spotify.jbl"], lights: ["light.bedroom", "light.ceiling"], checkinMinutes: 2, checkins: 2, answerMinutes: 2, volume: 100, time: hhmm, enabled: true, song: SONG });
  check(r.status === 200, "settings saved");
  check(r.body.run?.phase === "ringing", "the alarm rings at the wake time");
  await until(() => called("media_player", "play_media", (d) => d.media_content_id === SONG), "the song plays on the speaker");
  check(called("media_player", "volume_set", (d) => d.volume_level === 1), "at full volume");
  check(called("media_player", "repeat_set", (d) => d.repeat === "one"), "on repeat");
  const sp = ha.librespot;
  await until(() => sp.uri === "spotify:track:0nrRP2bk19rLc0orkWPQk2" && sp.repeat && sp.volume === 100 && !sp.paused, "the JBL on the PC plays the song on repeat at full volume");
  await until(() => called("notify", "mobile_app_pixel", (d) => d.data?.media_stream === "alarm_stream_max"), "the phone speaks the sum at max alarm volume");
  check(called("notify", "mobile_app_pixel", (d) => d.data?.channel === "alarm_stream" && /PC/.test(d.message)), "the phone tells Erik to go to his PC");
  await until(() => called("light", "turn_on", (d) => d.rgb_color?.[0] === 255 && d.entity_id.join() === "light.bedroom") && called("light", "turn_off"), "the colour light blinks red");
  check(called("light", "turn_on", (d) => d.color_temp_kelvin === 6500 && d.entity_id.join() === "light.ceiling"), "the white-only light blinks cold white");
  await until(() => ha.pages.some((p) => p.status === "firing" && p.title === "WAKE UP ERIK"), "incident.io pages Erik");
  await until(() => ha.pages.filter((p) => p.status === "firing").length >= 2, "and pages again while it keeps ringing", 5000);
  check(new Set(ha.pages.map((p) => p.deduplication_key)).size === ha.pages.length, "each page has its own key");

  // No way out, and the website cannot answer the math.
  check((await state(false)).desktopOnly === true && (await state(false)).run.question === null, "website state hides the math question when desktop-only");
  check(/^\d+ × \d+ \+ \d+$/.test((await state(true)).run.question), "desktop state includes the math question");
  check((await post("/api/answer", { answer: String(expected()) })).status === 403 && (await phase()) === "ringing", "website cannot submit a math answer (403)");
  check((await post("/api/answer", { answer: String(expected()) }, { "X-Wake-Desktop-Token": "wrong" })).status === 403 && (await phase()) === "ringing", "wrong desktop token is refused (403)");
  check((await post("/api/settings", { enabled: false })).status === 409, "can't switch the alarm off while it rings");
  check((await post("/api/test/stop")).status === 409, "can't stop a real alarm as if it were a test");
  check((await post("/api/test")).status === 409, "can't start a test over it");
  check(!("stop" in (await state())), "the API has no stop for a real run");
  check((await post("/api/emergency-off", { phrase: "off" })).status === 409 && (await state()).run.canEmergencyOff && (await phase()) === "ringing", "while it rings the emergency off is offered and needs the phrase");

  // Turning the speaker down, muting or pausing it doesn't help.
  let t = Date.now();
  ha.states["media_player.bedroom"].attributes.volume_level = 0.15;
  ha.states["media_player.bedroom"].attributes.is_volume_muted = true;
  await until(() => called("media_player", "volume_set", (d) => d.volume_level === 1, t) && called("media_player", "volume_mute", (d) => d.is_volume_muted === false, t), "volume turned back up and unmuted");
  t = Date.now();
  ha.states["media_player.bedroom"].state = "paused";
  await until(() => called("media_player", "play_media", (d) => d.media_content_id === SONG, t), "paused song starts again", 4000);
  t = Date.now();
  sp.paused = true;
  sp.volume = 10;
  await until(() => sp.calls.some((c) => c.at >= t && c.path === "/player/play") && sp.volume === 100 && sp.repeat, "the JBL paused and turned down: playing again at full volume, on repeat", 4000);

  // Wrong answer from desktop: still ringing, with a new sum.
  r = await answerDesktop(String(expected() + 1));
  check(r.body.result === "wrong" && r.body.state.run.phase === "ringing", "a wrong answer keeps it ringing");

  // Right answer from desktop: quiet, awake.
  t = Date.now();
  ha.dropLight = "light.bedroom"; // the first "back to normal" for this bulb gets lost
  r = await answerDesktop(String(expected()));
  check(r.body.result === "correct" && r.body.state.run.phase === "awake", "the right answer: awake");
  await until(() => ha.dropped && ["light.bedroom", "light.ceiling"].every((id) => ha.states[id].state === "on" && ha.states[id].attributes.color_mode === "color_temp" && ha.states[id].attributes.color_temp_kelvin === 4000), "a bulb that missed the command is set again until every light is back to the everyday light", 6000);
  await new Promise((r) => setTimeout(r, 1200));
  check(ha.states["light.bedroom"].attributes.color_mode === "color_temp", "and no late blink turns it red again");
  await until(() => called("media_player", "media_stop", () => true, t), "the speaker stops");
  check(called("light", "turn_on", (d) => d.color_temp_kelvin === 4000, t) || (await until(() => called("light", "turn_on", (d) => d.color_temp_kelvin === 4000, t), "lights steady")), "the lights go back to the everyday light (4000 K)");
  check(called("notify", "mobile_app_pixel", (d) => d.message === "clear_notification", t), "the phone notification is cleared");
  await until(() => ha.librespot.paused, "the JBL stops once answered");
  await until(() => { const fired = ha.pages.filter((p) => p.status === "firing").map((p) => p.deduplication_key); const resolved = new Set(ha.pages.filter((p) => p.status === "resolved").map((p) => p.deduplication_key)); return fired.length > 0 && fired.every((k) => resolved.has(k)); }, "every incident.io page is resolved");
  check((await post("/api/settings", { enabled: false })).status === 409, "can't switch off while awake between check-ins");
  check((await post("/api/emergency-off", { phrase: "off" })).status === 409 && (await phase()) === "awake", "the emergency off needs the phrase");

  // A restart doesn't end it.
  await stopServer();
  await startServer();
  check((await phase()) === "awake", "after a restart the run carries on");

  // Check-in due, then missed: rings again and the count starts over.
  t = Date.now();
  await until(async () => (await phase()) === "checkin", "check-in comes due");
  await until(() => called("media_player", "volume_set", (d) => Math.abs(d.volume_level - 0.7) < 0.01, t), "check-in rings at 70%");
  await until(() => ha.pages.some((p) => p.status === "firing" && /check-in/.test(p.title) && p.at >= t), "a check-in pages Erik once");
  await until(async () => (await phase()) === "ringing", "a missed check-in rings the full alarm again", 6000);
  check((await state()).run.done === 0, "and the count starts over");

  // Answer it, then every check-in: done.
  await answerDesktop(String(expected()));
  for (let i = 1; i <= 2; i++) {
    await until(async () => (await phase()) === "checkin", `check-in ${i} comes due`);
    r = await answerDesktop(String(expected()));
    check(r.body.result === "correct", `check-in ${i} answered`);
  }
  s = await state();
  check(s.run === null && s.history.some((h) => /Good morning/.test(h.text)), "all check-ins answered: the alarm is over");
  check(s.readiness.ready, "readiness: ready with speaker, light and phone");
  check(s.next?.text.startsWith("tomorrow"), `next alarm tomorrow (${s.next?.text})`);
  r = await post("/api/settings", { song: "wake-me-up.mp3" });
  check(r.status === 200 && r.body.settings.song === "wake-me-up.mp3", "the sound can be a file in the PC's alarm folder");
  check((await post("/api/settings", { song: "../etc/passwd" })).status === 400, "a path outside the alarm folder is refused");
  await post("/api/settings", { song: SONG });

  // Light pattern and colours from the page, tried with the preview.
  check((await post("/api/lights/preview", { lightColors: ["red"] })).status === 400, "a bad colour is refused");
  const look = () => ["light.bedroom", "light.ceiling"].map((id) => { const l = ha.states[id]; return [l.state, l.attributes.color_mode, l.attributes.color_temp_kelvin, l.attributes.brightness].join(); }).join(" ");
  const beforePreview = look();
  t = Date.now();
  r = await post("/api/lights/preview", { lightPattern: "alternate", lightColors: ["#00ff00", "#0000ff"], lightSpeedMs: 400, whiteKelvin: 2700 });
  check(r.status === 200, "a light preview starts");
  await until(() => called("light", "turn_on", (d) => d.entity_id.join() === "light.bedroom" && d.rgb_color?.join() === "0,255,0", t) && called("light", "turn_off", (d) => d.entity_id.join() === "light.ceiling", t), "alternate: one light on in the chosen colour while the other is off");
  await until(() => called("light", "turn_on", (d) => d.entity_id.join() === "light.ceiling" && d.color_temp_kelvin === 2700, t), "the white-only light uses the chosen white");
  await until(() => called("light", "turn_on", (d) => d.rgb_color?.join() === "0,0,255", t), "the second colour comes next");
  const steps = ha.calls.filter((c) => c.at >= t && c.domain === "light").length;
  await new Promise((r) => setTimeout(r, 2500));
  const after = Date.now();
  await until(() => look() === beforePreview, `after the preview the lights go back to how they were (${beforePreview})`, 4000);
  await new Promise((r) => setTimeout(r, 800));
  check(!ha.calls.some((c) => c.at >= after && c.domain === "light"), `and the preview stops (${steps} light calls during it)`);
  // Everyday light: all lights together, and what the alarm goes back to.
  t = Date.now();
  r = await post("/api/lights", { brightness: 40, kelvin: 2700 });
  check(r.status === 200 && r.body.settings.normalBrightness === 40 && r.body.settings.normalKelvin === 2700, "brightness and warmth are saved");
  check(called("light", "turn_on", (d) => d.entity_id.length === 2 && d.brightness_pct === 40 && d.color_temp_kelvin === 2700, t), "and set on all the lights at once");
  r = await post("/api/lights", { on: false });
  check(r.status === 200 && called("light", "turn_off", (d) => Array.isArray(d.entity_id) && d.entity_id.length === 2, t), "the off button turns them all off");
  check((await post("/api/lights", { kelvin: 9000 })).status === 400, "a warmth out of range is refused");
  r = await post("/api/settings", { normalBrightness: 100, normalKelvin: 4000 });
  r = await post("/api/settings", { lightPattern: "pulse", lightColors: ["#ff00ff"], lightSpeedMs: 600 });
  check(r.status === 200 && r.body.settings.lightPattern === "pulse" && r.body.settings.lightColors.join() === "#ff00ff", "the light settings are saved");

  // Test run where Spotify won't start: beep instead, low volume, stoppable.
  ha.spotifyWorks = false;
  t = Date.now();
  r = await post("/api/test");
  check(r.status === 200 && r.body.run?.test, "a test run starts");
  check((await post("/api/lights/preview", {})).status === 409, "no light preview during a run");
  check((await post("/api/lights", { brightness: 50 })).status === 409, "the everyday controls wait while the alarm asks");
  await until(() => called("light", "turn_on", (d) => d.rgb_color?.join() === "255,0,255" && d.brightness_pct === 15, t), "the run uses the saved pattern: magenta pulsing down");
  await until(() => called("media_player", "play_media", (d) => d.media_content_id === BEEP, t), "the song fails: the beep alarm plays instead", 6000);
  check(!called("media_player", "volume_set", (d) => d.volume_level > 0.3, t), "a test never goes above 30%");
  r = await post("/api/test/stop");
  check(r.status === 200 && r.body.run === null, "a test can be stopped");
  check(ha.pages.some((p) => p.status === "firing" && p.title.startsWith("TEST: ") && p.at >= t), "a test page says TEST");
  await until(() => ha.pages.filter((p) => p.status === "resolved" && p.title.startsWith("TEST: ")).length > 0, "the test page is resolved when the test stops");
  check((await post("/api/emergency-off", { phrase: "I am up" })).status === 409, "the emergency off is for a real run, not a test or no run");

  // The emergency off on its own (a second real run in one day needs the clock).
  const L = await import(new URL("../../kubernetes/homelab/config/wake/logic.mjs", import.meta.url).pathname);
  const st = { settings: { ...L.DEFAULT_SETTINGS }, history: [] };
  const at = new Date();
  L.start(st, at);
  check(L.emergencyOff(st, at, "nope") && st.run.phase === "ringing", "logic: not without the phrase while ringing");
  check(L.emergencyOff(st, at, "I am up") === null && st.run === null, "logic: ends it while ringing, before any sum (away from home)");
  // Away mode: off and back on with one button, even in the locked hour; not over a running alarm.
  {
    const aw = { settings: { ...L.DEFAULT_SETTINGS, time: "07:00" }, history: [] };
    const six = new Date(2026, 11, 24, 6, 30);
    check(L.locked(aw, six) && L.setAway(aw, six, true) === null && !aw.settings.enabled && L.nextAlarm(aw, six) === null, "logic: away switches the alarm off, in the locked hour too");
    check(!L.tick(aw, new Date(2026, 11, 24, 7, 0)) && !aw.run, "logic: away: no alarm at the wake time");
    check(L.setAway(aw, six, false) === null && aw.settings.enabled && L.nextAlarm(aw, six), "logic: back: the alarm is on again");
    L.start(aw, six);
    check(L.setAway(aw, six, true) && aw.settings.enabled && aw.run, "logic: away is refused over a running alarm (emergency off first)");
  }
  L.start(st, at);
  L.answer(st, at, String(L.expected(st.run.question)));
  check(L.emergencyOff(st, at, "nope") && st.run.phase === "awake", "logic: not without the phrase");
  check(L.emergencyOff(st, at, " i am UP ") === null && st.run === null && /Emergency off/.test(st.history.at(-1).text), "logic: ends the run once awake");
  L.start(st, at); L.answer(st, at, String(L.expected(st.run.question)));
  L.tick(st, new Date(at.getTime() + 11 * 60e3));
  check(st.run.phase === "checkin" && L.emergencyOff(st, at, "I am up") === null && st.run === null, "logic: ends it during a check-in too");
  // Once the first ring has been answered on PC, emergency off stays allowed even if a later check-in is missed while away from PC.
  L.start(st, at); L.answer(st, at, String(L.expected(st.run.question)));
  L.tick(st, new Date(at.getTime() + 11 * 60e3));
  L.tick(st, new Date(at.getTime() + 15 * 60e3));
  check(st.run.phase === "ringing" && L.canEmergencyOff(st) && L.emergencyOff(st, at, "I am up") === null && st.run === null, "logic: emergency off still works after a missed check-in once answered on PC");

  // 0 check-ins (no follow-up check-ins: ends after first PC answer) and widened bounds.
  const s0 = L.cleanSettings(L.DEFAULT_SETTINGS, { checkins: 0, checkinMinutes: 90, answerMinutes: 20 });
  check(s0.checkins === 0 && s0.checkinMinutes === 90 && s0.answerMinutes === 20, "logic: 0 check-ins and widened minute bounds accepted");
  const st0 = { settings: s0, history: [] };
  L.start(st0, at);
  check(L.answer(st0, at, String(L.expected(st0.run.question))) === "correct" && st0.run === null, "logic: 0 check-ins ends immediately after first answer");
} catch (e) {
  check(false, e.stack);
} finally {
  if (proc && proc.exitCode === null) await stopServer();
  haServer.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
