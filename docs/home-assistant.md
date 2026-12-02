# Home Assistant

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
`home-assistant-config` ConfigMap. Editing either file restarts the pod:

- `configuration.yaml`
- `alarm.mp3`, the wake-up alarm's fallback beep, served at
  `http://192.168.50.100:8123/local/wake/alarm.mp3` so the speakers can
  fetch it

Devices, integrations, pairings and anything made in the UI live on PVC
`home-assistant-data`. The Matter fabric lives on PVC `matter-server-data`.
Both PVCs are excluded from pruning.

The wake-up alarm is its own service and only calls this API (token
`wake-alarm` in secret `wake-secrets`): see `docs/wake.md`.

## Devices

- **Sonos:** auto-discovered; add it under Settings → Devices.
- **IKEA DIRIGERA:** in the IKEA app, turn on Matter bridge and get a pairing
  code. Add it in HA under Settings → Devices → Add → Matter, using
  "already in use by another app" with that code. The Matter integration
  connects to `ws://127.0.0.1:5580/ws`.
- **Phone:** install the Home Assistant app and open
  `https://ha.erikfrankling.duckdns.org`. On the LAN or tailnet it signs in
  without a password. The wake-up alarm finds the phone's
  `notify.mobile_app_*` service by itself.
