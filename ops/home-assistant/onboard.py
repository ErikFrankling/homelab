# Onboard a fresh Home Assistant and print a long-lived token.
# Usage (inside the HA container): python onboard.py http://127.0.0.1:8123 PASSWORD
import asyncio, json, sys
import aiohttp

BASE, PASSWORD = sys.argv[1], sys.argv[2]
CID = BASE + "/"


async def main():
    async with aiohttp.ClientSession() as s:
        r = await s.post(f"{BASE}/api/onboarding/users", json={
            "client_id": CID, "name": "Erik", "username": "erik",
            "password": PASSWORD, "language": "en"})
        code = (await r.json())["auth_code"]
        r = await s.post(f"{BASE}/auth/token", data={
            "grant_type": "authorization_code", "code": code, "client_id": CID})
        access = (await r.json())["access_token"]
        h = {"Authorization": f"Bearer {access}"}
        await s.post(f"{BASE}/api/onboarding/core_config", headers=h)
        await s.post(f"{BASE}/api/onboarding/analytics", headers=h)
        await s.post(f"{BASE}/api/onboarding/integration", headers=h,
                     json={"client_id": CID, "redirect_uri": CID})
        ws = await s.ws_connect(f"{BASE}/api/websocket")
        await ws.receive_json()
        await ws.send_json({"type": "auth", "access_token": access})
        await ws.receive_json()
        await ws.send_json({"id": 1, "type": "auth/long_lived_access_token",
                            "client_name": "agents", "lifespan": 3650})
        print((await ws.receive_json())["result"])


asyncio.run(main())
