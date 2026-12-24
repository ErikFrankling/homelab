# Wake-up alarm

https://wake.erikfrankling.duckdns.org (LAN and tailnet only, no login) is an
alarm built to be hard to sleep through. It is a small Node service
(`kubernetes/homelab/apps/wake.yaml`, code in `config/wake/`, no dependencies
and no build). Home Assistant (`docs/home-assistant.md`) only drives the
devices: the service calls its REST API with a long-lived token
(`wake-alarm`, secret `wake-secrets`).

## How it behaves

1. At the wake time the speakers play the song (a Spotify link, played
   through Sonos' Spotify service) on repeat at full volume. The lights
   blink on and off (red on colour bulbs, white on the rest), and the phone
   (Home Assistant app) shows a sum on its alarm channel and speaks it at
   maximum alarm volume. incident.io On-call pages Erik (alert source "Wake
   up alarm (Cloudflare)", token in `wake-secrets`), through Do Not Disturb.
2. It rings until the sum is answered in the **Wake-up Alarm desktop app** on
   the PC (`dotfiles` repo, `modules/home-manager/wake-desktop/`): `/api/answer`
   requires the PC-only `DESKTOP_TOKEN` (`X-Wake-Desktop-Token`, secret
   `wake-secrets` key `desktop-token` and PC sops `wake-desktop-token`), so the
   website and phone cannot submit math answers. This forces Erik out of bed to
   his PC. A wrong answer gives a new sum.
3. Turning the speaker down, muting it or pausing it does nothing: every 2
   seconds the service turns it back up and starts it again.
4. Then a check-in comes every 10 minutes, 6 times: a new sum at 70% volume
   with 3 minutes to answer. A missed one rings the full alarm again, and
   the count starts over.
5. incident.io pages again every 5 minutes while it rings, and once at each
   check-in. Every page of a run is resolved once it is answered (or a test
   is stopped).
6. If the song does not start within 20 seconds (Spotify not linked in the
   Sonos app, no internet), the speaker plays the beep alarm
   (`config/home-assistant/alarm.mp3`, served by Home Assistant) instead.

**No way out, except the emergency off.** Settings
(including switching the alarm off) are locked while a run is on and in the
hour before the wake time. State is `/data/state.json` on PVC `wake-data`, so a
restart carries on where it was. If the pod is down at the wake time, it
starts as soon as it is back, up to 45 minutes late. The only way out besides
the sums is the cluster itself (scaling the deployment down, editing the
state file), deliberately out of reach from bed.

**Out of town** (Erik, 2026-12-24: "a button to turn it on and off when I'm
out of town"): "I'm away: alarm off" at the top of the page switches the whole
alarm off (no speaker, lights, phone or pages) until "I'm back: alarm on". It
works in the locked hour before the alarm too; over a running alarm, the
emergency off comes first.

**Emergency off** (for a meeting; Erik, 2026-12-03: "a way to actually
guarantee it will be quiet"): a button on the page (with an inline `"I am up"`
confirmation box, no browser `prompt()`) at any point of a real run, ringing
included (Erik, 2026-12-24, away from home while it rang: the old rule, only
after the first sum on the PC, left him no way to turn it off). It ends the day's run, quiets
the devices and resolves the incident.io pages, so nothing more sounds that
day. For a meeting you know about, switch the alarm off or move it in Settings
the evening before.

**Test** (on the page): the whole flow, incident.io page included (titled
"TEST:"), at 30% volume with 1-minute check-ins, 2 of them, 1 minute to
answer. A test can be stopped.

**Readiness:** the page shows whether the speakers, lights and phone are
reachable. At 22:30, if the alarm is on and something is missing, Erik gets a
notification through notify-gateway (source `wake-alarm`).

This replaced the Cloudflare Worker `wake-up-alarm` (`~/projects/wake-up-alarm`
on the PC), which paged every 5 minutes from 08:30 to 09:25 whatever
happened; its cron is now empty, so it no longer pages.

## Devices

Choose speakers and lights on the page; it lists the `media_player.*` and
`light.*` entities Home Assistant has. The phone is found by itself: the first
`notify.mobile_app_*` service.

Spotify share links need Spotify linked in the Sonos app (Premium).

**JBL on the PC, now** (2026-12-04): `media_player.wake_jbl`, MPD on the PC playing
on the JBL, added to Home Assistant with its MPD integration. It plays the sound
from the settings, so it needs no Spotify: a plain file name (`wake-me-up.mp3`,
Erik's own copy of the song) is a file in the PC's `~/.local/share/wake-alarm`,
which stays on the PC (MPD's music folder, indexed on its own); a link is any
audio file; empty = `alarm.mp3`. Other speakers cannot play a file name and
fall back to the beep. The go-librespot speaker below signed in but Spotify refused every
track ("refused the audio key", code 1: no Premium or third-party players
blocked), so it is off.

**Lights card** (Erik, 2026-12-04): on/off, brightness and warmth for all the
lights at once (`POST /api/lights {on, brightness, kelvin}`, 409 while the alarm
asks). The alarm goes back to that brightness and warmth once answered. The
ring pattern, speed, colours and white tone are in Settings, with a preview
(`POST /api/lights/preview`).

**JBL on the PC** (`spotify.jbl`, "JBL (PC, Spotify)"; Erik, 2026-12-03: "It's a
bluetooth JBL speaker"): the JBL Clip 3 is connected to the PC over Bluetooth,
and go-librespot there is a Spotify Connect speaker named "Wake alarm" with an
HTTP API (`SPOTIFY_SPEAKER_URL`, :3678, firewalled to the k3s node). This
server plays the song on it, sets repeat and full volume, and restarts it when
paused or turned down. It can only play Spotify (Premium), so it has no beep
fallback. It signs in once when "Wake alarm" is picked as the speaker in the
Spotify app; until then readiness says so. The PC keeps the JBL connected and
plays it a 25 Hz tone at -30 dB without a break, because the Clip 3 switches
itself off after 10-20 minutes of silence (dotfiles repo,
`modules/home-manager/wake-speaker.nix`). A JBL switched off or out of battery
stays silent until its power button is pressed.

## Testing

`node ops/wake/test.mjs` runs the server against a fake Home Assistant with
a run minute of 1.5 seconds. It covers ringing, the speaker being turned
down, muted and paused, the locks, wrong and right answers, a restart in the
middle, a missed check-in, finishing, and the beep fallback. Exit 0 when it
all passes.

Against the live service, the Test button (or `POST /api/test`) runs a real
test; the expected answer is in the state file:

```
kubectl -n homelab exec deploy/wake -- cat /data/state.json
```

## API

- `GET /api/state`: everything the page shows (`run.question` is only included with `X-Wake-Desktop-Token` when `DESKTOP_TOKEN` is set)
- `POST /api/answer {"answer": "231"}`: requires `X-Wake-Desktop-Token` when `DESKTOP_TOKEN` is set (403 from the website)
- `POST /api/settings {...}`: 409 while locked
- `POST /api/test`, `POST /api/test/stop` (test runs only)
- `POST /api/emergency-off {"phrase": "I am up"}`: ends a real run (ringing too), 409 without the phrase
- `POST /api/away {"away": true|false}`: away mode, the alarm off until back; works in the locked hour, 409 over a running alarm
- `GET /healthz`
