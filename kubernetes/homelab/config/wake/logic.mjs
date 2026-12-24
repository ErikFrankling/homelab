// The wake-up alarm's rules, without any I/O (server.mjs does the devices).
//
// A run starts at the wake time and is in one of three phases:
//   ringing  everything rings until the sum on the page is answered
//   awake    quiet; the next check-in comes after `checkinMinutes`
//   checkin  a softer ring with a new sum, `answerMinutes` to answer it
// A check-in left unanswered goes back to ringing and the count starts over.
// The run ends after `checkins` check-ins in a row are answered, or with the
// emergency off (a meeting, away from home): it ends a real run at any time,
// ringing too, with the phrase typed. A test run can always be stopped. Settings are locked during a run and in the hour before the wake
// time, so the alarm can't be switched off half-asleep.

export const DEFAULT_SETTINGS = {
  enabled: true,
  time: "07:00",
  checkinMinutes: 10,
  checkins: 6,
  answerMinutes: 3,
  volume: 100,
  // Played on the speakers through Sonos' Spotify service; empty or failing
  // falls back to the beep alarm.
  song: "https://open.spotify.com/track/0nrRP2bk19rLc0orkWPQk2",
  speakers: [],
  lights: [],
  // How the lights ring (Erik, 2026-12-03: "customize the blinking patterns
  // and colors in the UI"). Colour bulbs step through lightColors; white-only
  // bulbs use whiteKelvin.
  lightPattern: "blink",
  lightSpeedMs: 1500,
  lightColors: ["#ff0000"],
  whiteKelvin: 6500,
  // Everyday light (Erik, 2026-12-04: "a slider for luminosity and warmth
  // that steer all together"): set from the Lights card, and what the lights
  // go back to once the alarm is answered.
  normalBrightness: 100,
  normalKelvin: 4000,
};
export const LIGHT_PATTERNS = {
  blink: "Blink on and off",
  alternate: "Alternate (half on, half off)",
  pulse: "Pulse bright and dim",
  steady: "Steady on (colours cycle)",
};

export const LOCK_MINUTES = 60; // before the wake time
export const LATE_START_MINUTES = 45; // the pod was down at the wake time
export const TEST = { checkinMinutes: 1, checkins: 2, answerMinutes: 1, maxVolume: 30 };

const pad = (n) => String(n).padStart(2, "0");
export const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function wakeAt(settings, now) {
  const [h, m] = settings.time.split(":").map(Number);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
}

// The next time the alarm will go off, or null when it is switched off.
export function nextAlarm(state, now) {
  if (!state.settings.enabled) return null;
  const t = wakeAt(state.settings, now);
  if (t > now || (state.lastStartDay !== dayKey(now) && now - t < LATE_START_MINUTES * 60e3)) return t;
  return new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, t.getHours(), t.getMinutes());
}

export function locked(state, now) {
  if (state.run) return state.run.test ? "a test is running" : "the alarm is running: answer the sums to finish it";
  const next = nextAlarm(state, now);
  if (next && next - now <= LOCK_MINUTES * 60e3) return `settings are locked in the hour before the alarm (${next.toTimeString().slice(0, 5)})`;
  return null;
}

export function newQuestion(rand = Math.random) {
  const r = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  // Small enough to do in the head half-asleep (Erik, 2026-12-04: "a bit too
  // big"), still not guessable: like 7 × 12 + 19, answers from 23 to 133.
  return { a: r(3, 9), b: r(4, 12), c: r(11, 25) };
}
export const questionText = (q) => `${q.a} × ${q.b} + ${q.c}`;
export const expected = (q) => q.a * q.b + q.c;

export function runSettings(state) {
  const s = state.settings;
  if (!state.run?.test) return { checkinMinutes: s.checkinMinutes, checkins: s.checkins, answerMinutes: s.answerMinutes, volume: s.volume };
  return { ...TEST, volume: Math.min(s.volume, TEST.maxVolume) };
}

function log(state, now, text) {
  state.history = [...(state.history || []), { at: now.toISOString(), text }].slice(-60);
}

export function start(state, now, { test = false, rand } = {}) {
  state.run = { test, phase: "ringing", startedAt: now.toISOString(), question: newQuestion(rand), done: 0, answeredOnce: false, nextCheckinAt: null, deadlineAt: null, ringSince: now.toISOString() };
  if (!test) state.lastStartDay = dayKey(now);
  log(state, now, test ? "Test started" : "Alarm started");
}

// Moves time forward: starts the alarm, makes check-ins due, and turns a
// missed check-in back into ringing. Returns true when something changed.
export function tick(state, now, { minuteMs = 60e3, rand } = {}) {
  const run = state.run;
  if (!run) {
    const t = wakeAt(state.settings, now);
    if (state.settings.enabled && now >= t && now - t < LATE_START_MINUTES * 60e3 && state.lastStartDay !== dayKey(now)) {
      start(state, now, { rand });
      return true;
    }
    return false;
  }
  const rs = runSettings(state);
  if (run.phase === "awake" && now >= new Date(run.nextCheckinAt)) {
    run.phase = "checkin";
    run.question = newQuestion(rand);
    run.deadlineAt = new Date(now.getTime() + rs.answerMinutes * minuteMs).toISOString();
    log(state, now, `Check-in ${run.done + 1} of ${rs.checkins}`);
    return true;
  }
  if (run.phase === "checkin" && now >= new Date(run.deadlineAt)) {
    run.phase = "ringing";
    run.ringSince = now.toISOString();
    run.done = 0;
    run.deadlineAt = null;
    run.question = newQuestion(rand);
    log(state, now, "Check-in missed: ringing again, the count starts over");
    return true;
  }
  return false;
}

// Returns "correct", "wrong" or "not-asking".
export function answer(state, now, value, { minuteMs = 60e3, rand } = {}) {
  const run = state.run;
  if (!run || (run.phase !== "ringing" && run.phase !== "checkin")) return "not-asking";
  const given = Number(String(value ?? "").trim());
  if (!Number.isInteger(given) || given !== expected(run.question)) {
    run.question = newQuestion(rand);
    log(state, now, "Wrong answer");
    return "wrong";
  }
  const rs = runSettings(state);
  run.answeredOnce = true;
  if (run.phase === "checkin") run.done += 1;
  if (run.done >= rs.checkins) {
    log(state, now, run.test ? "Test finished" : "Good morning: all check-ins done");
    state.run = null;
    state.lastFinished = now.toISOString();
    return "correct";
  }
  run.phase = "awake";
  run.deadlineAt = null;
  run.nextCheckinAt = new Date(now.getTime() + rs.checkinMinutes * minuteMs).toISOString();
  log(state, now, run.done === 0 ? "Answered: awake" : `Check-in ${run.done} of ${rs.checkins} answered`);
  return "correct";
}

export const EMERGENCY_PHRASE = "I am up";

// Emergency off works for any real run, even while it rings (Erik, 2026-12-24,
// away from home with the alarm ringing: "I can't turn it off ... turn it
// off"): the typed phrase is the only guard.
export function canEmergencyOff(state) {
  return Boolean(state.run && !state.run.test);
}

// Returns null when it ended the run, else why not.
export function emergencyOff(state, now, phrase) {
  const run = state.run;
  if (!run || run.test) return "no alarm is running";
  if (!canEmergencyOff(state)) return "it is ringing: answer the first sum on your PC first";
  if (String(phrase ?? "").trim().toLowerCase() !== EMERGENCY_PHRASE.toLowerCase()) return `type "${EMERGENCY_PHRASE}" to confirm`;
  log(state, now, `Emergency off after ${run.done} of ${runSettings(state).checkins} check-ins`);
  state.run = null;
  state.lastFinished = now.toISOString();
  return null;
}

// Away mode (Erik, 2026-12-24: "a button to turn it on and off when I'm out
// of town"): the alarm is switched off until switched back on. Unlike the
// settings it works in the hour before the alarm too; during a run, the
// emergency off ends today's run first. Returns null, else why not.
export function setAway(state, now, away) {
  if (state.run && !state.run.test) return "the alarm is running: turn today's off with the emergency off first";
  if (state.run?.test) state.run = null;
  state.settings = { ...state.settings, enabled: !away };
  log(state, now, away ? "Away: the alarm is off until you are back" : "Back: the alarm is on");
  return null;
}

export function stopTest(state, now) {
  if (!state.run?.test) return false;
  state.run = null;
  log(state, now, "Test stopped");
  return true;
}

// Checks and cleans a settings update. Throws a message on bad input.
export function cleanSettings(current, input) {
  const s = { ...current };
  const int = (k, lo, hi) => {
    if (input[k] === undefined) return;
    const v = Number(input[k]);
    if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`${k} must be a whole number from ${lo} to ${hi}`);
    s[k] = v;
  };
  if (input.enabled !== undefined) s.enabled = Boolean(input.enabled);
  if (input.time !== undefined) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new Error("time must be HH:MM");
    s.time = input.time;
  }
  int("checkinMinutes", 1, 120);
  int("checkins", 0, 24);
  int("answerMinutes", 1, 30);
  int("volume", 10, 100);
  int("lightSpeedMs", 200, 5000);
  int("whiteKelvin", 2200, 6500);
  int("normalBrightness", 1, 100);
  int("normalKelvin", 2200, 6500);
  if (input.lightPattern !== undefined) {
    if (!(input.lightPattern in LIGHT_PATTERNS)) throw new Error(`lightPattern must be one of ${Object.keys(LIGHT_PATTERNS).join(", ")}`);
    s.lightPattern = input.lightPattern;
  }
  if (input.lightColors !== undefined) {
    const c = input.lightColors;
    if (!Array.isArray(c) || c.length < 1 || c.length > 6 || !c.every((x) => /^#[0-9a-f]{6}$/i.test(x))) throw new Error("lightColors must be 1 to 6 colours like #ff0000");
    s.lightColors = c.map((x) => x.toLowerCase());
  }
  if (input.song !== undefined) {
    const song = String(input.song).trim();
    // A plain file name is a file in the PC's alarm folder, which its MPD
    // (media_player.wake_jbl) plays: songs stay on the PC, off the network.
    const file = /^[\w][\w .()-]*\.(mp3|m4a|opus|ogg|flac|wav)$/i.test(song);
    if (song && !file && !/^https?:\/\//.test(song) && !/^spotify:/.test(song)) throw new Error("the sound must be a file name in the PC's alarm folder, a link, or empty");
    s.song = song;
  }
  for (const k of ["speakers", "lights"]) {
    if (input[k] === undefined) continue;
    // spotify.jbl: the JBL on the PC through go-librespot (server.mjs)
    const prefixes = k === "speakers" ? ["media_player.", "spotify."] : ["light."];
    if (!Array.isArray(input[k]) || !input[k].every((e) => typeof e === "string" && prefixes.some((p) => e.startsWith(p)))) throw new Error(`${k} must be ${prefixes.join(" or ")}* entity ids`);
    s[k] = [...new Set(input[k])];
  }
  return s;
}
