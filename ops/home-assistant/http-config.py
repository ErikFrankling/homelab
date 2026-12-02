# Set and confirm Home Assistant's HTTP settings (stored in .storage/http
# since 2026.11, see docs/home-assistant.md). Run inside the HA container:
#   python http-config.py TOKEN configure   (HA restarts)
#   python http-config.py TOKEN promote     (within 5 minutes, after restart)
import asyncio, json, sys
import aiohttp

TOKEN, STEP = sys.argv[1], sys.argv[2]
CONFIG = {
    "server_port": 8123,
    "use_x_forwarded_for": True,
    "trusted_proxies": ["10.42.0.0/16", "10.43.0.0/16", "192.168.50.100/32", "127.0.0.1/32"],
}


async def main():
    async with aiohttp.ClientSession() as s:
        ws = await s.ws_connect("http://127.0.0.1:8123/api/websocket")
        await ws.receive_json()
        await ws.send_json({"type": "auth", "access_token": TOKEN})
        await ws.receive_json()
        await ws.send_json({"id": 1, "type": "http/config"})
        current = (await ws.receive_json())["result"]
        if STEP == "configure":
            stable = dict(current.get("stable") or {})
            for k in ("created_at", "error", "error_message"):
                stable.pop(k, None)
            await ws.send_json({"id": 2, "type": "http/config/configure",
                                "config": {**stable, **CONFIG}})
        else:
            await ws.send_json({"id": 2, "type": "http/config/promote"})
        print(json.dumps(await ws.receive_json()))


asyncio.run(main())
