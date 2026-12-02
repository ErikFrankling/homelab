# Home Assistant and the wake-up alarm

Home Assistant runs in the cluster (`kubernetes/homelab/apps/home-assistant.yaml`)
at https://ha.erikfrankling.duckdns.org (LAN and tailnet only). The Matter
server (matter.js) runs beside it in the same pod. Both use the host network,
which mDNS, Sonos/Cast and Matter need. HA listens on `192.168.50.100:8123`
and the Matter server on `127.0.0.1:5580`.

## No login

`trusted_networks` with `allow_bypass_login` lets the LAN, the tailnet and the
node in as the owner (`erik`) without a password form (homelab rule: no
separate app passwords on Erik's network). That only works when HA sees the
real client address, so HA must trust Traefik's X-Forwarded-For.

Since 2026.11, HA keeps its HTTP settings in `.storage/http`, not in YAML. A
new setting is only a trial: it is reverted after 5 minutes unless it is
promoted. They were set once over the websocket API:

```
http/config/configure  {"config": {"server_port": 8123, "use_x_forwarded_for": true,
  "trusted_proxies": ["10.42.0.0/16", "10.43.0.0/16", "192.168.50.100/32", "127.0.0.1/32"], ...}}
http/config/promote    (after the restart, within 5 minutes)
```

The owner (`erik`) password exists only for HA's own fallback login. It is
in SOPS secret `secrets/home-assistant-admin.enc.yaml` (`password`), together
with a long-lived API token for agents and tests (`agent-token`). Onboarding
was done with `ops/home-assistant/onboard.py`; the HTTP settings were set with
`ops/home-assistant/http-config.py` (`configure`, then `promote`).

## What is declared in Git

`config/home-assistant/` is mounted file by file from the
`home-assistant-config` ConfigMap. Editing any of these files restarts the
pod:

- `configuration.yaml`
- `wake_alarm.yaml`, the alarm package
- `wake-dashboard.yaml`, the "Wake-up" dashboard
- `alarm.mp3`, served at `/local/wake/alarm.mp3`

Devices, integrations, pairings and anything made in the UI live on PVC
`home-assistant-data`. The Matter fabric lives on PVC `matter-server-data`.
Both PVCs are excluded from pruning.

## The wake-up alarm

`wake_alarm.yaml` explains the flow at the top of the file:

1. At the wake time, the speakers play the alarm and the lights flash.
2. The phone speaks a sum over its alarm stream, and the alarm rings until
   the sum is answered. Only the `wake_abort` script stops it otherwise
   (Erik chose no NFC tag).
3. Then a new sum comes every 10 minutes for an hour. One left unanswered
   for 3 minutes restarts the alarm and the hour.

The dashboard's Test button runs the same flow with 1-minute check-ins, 2
check-ins and low volume.

At 22:30 an automation checks `sensor.wake_readiness` and warns Erik through
notify-gateway (source `wake-alarm`, token in `home-assistant-secrets`).

**Hardware hooks**, in `wake_alarm.yaml`:

- `group.wake_speakers`: the speaker entities
- `group.wake_lights`: the light entities
- `input_text.wake_phone_notify`: the phone's notify service, set in the UI,
  e.g. `mobile_app_pixel_9`

**End-to-end test:** `ops/home-assistant/run-scenario.sh BASE TOKEN` sets the
alarm one minute ahead and checks the whole flow. It covers ringing, a wrong
answer, a right answer, a missed check-in that starts over, and finishing.
It needs about 6 minutes and changes the check-in settings to 1 minute, 2
check-ins and 1 minute to answer. Set them back afterwards.

## Devices

- **Sonos:** auto-discovered; add it under Settings → Devices.
- **IKEA DIRIGERA:** in the IKEA app, turn on Matter bridge and get a pairing
  code. Add it in HA under Settings → Devices → Add → Matter, using
  "already in use by another app" with that code. The Matter integration
  connects to `ws://127.0.0.1:5580/ws`.
- **Phone:** install the Home Assistant app and open
  `https://ha.erikfrankling.duckdns.org`. On the LAN or tailnet it signs in
  without a password. Then set `input_text.wake_phone_notify` to the new
  `notify.mobile_app_*` name, without the `notify.` prefix.
