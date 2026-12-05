"""Offline duplex WHIP, audio turn boundaries and private reservation ownership."""
import asyncio
import base64
import os
import time
import unittest
from fractions import Fraction
from unittest.mock import patch

import av
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from aiortc import RTCBundlePolicy, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import AudioStreamTrack

from .server import WORKER, create_app
from .shengwang import ReplyAudio, Reservation, ShengwangPeer
from .test_server import segment


def reservation():
    return {
        "id": "test-session-abcdef", "token": "private-capability-value",
        "whip": {"baseURL": "https://rtc.example", "channel": "test-channel",
                 "uid": "aiui-test", "token": "private-whip-credential",
                 "tokenExpiresAt": int((time.time() + 90) * 1000)},
        "lease": {"renewAfterMs": 30000},
    }


class ReplyTest(unittest.IsolatedAsyncioTestCase):
    async def test_silence_onset_quiet_gaps_and_two_turns(self):
        events = []
        async def record(event):
            events.append(event)
        turns = ReplyAudio(record)
        quiet = bytes(960)
        voice = b"\xf4\x01" * 480
        for i in range(20):
            await turns.feed(quiet, i * .02)
        self.assertEqual(events, [])
        for at in (.5, .52, .54):
            await turns.feed(voice, at)
        await turns.feed(quiet, .60)
        await turns.feed(voice, 1.10)
        await turns.feed(quiet, 2.20)
        await turns.feed(voice, 2.25)
        await turns.finish()
        kinds = [event["type"] for event in events]
        self.assertEqual(kinds.count("response_started"), 2)
        self.assertEqual(kinds.count("response_done"), 2)
        audio = b"".join(base64.b64decode(e["data"]) for e in events if e["type"] == "audio")
        self.assertTrue(audio.startswith(quiet * 5 + voice))
        self.assertEqual(audio.count(voice), 5)

    async def test_credentials_reject_invalid_and_hide_headers(self):
        for change in ({"baseURL": "http://remote"}, {"baseURL": "https://user@host"},
                       {"uid": "bad?string"}, {"channel": "a/b"}, {"token": "bad\nheader"}):
            receipt = reservation()
            receipt["whip"].update(change)
            with self.assertRaises(ValueError):
                Reservation.parse(receipt)
        parsed = Reservation.parse(reservation())
        self.assertEqual(parsed.publish_url, "https://rtc.example/pub/test-channel?stringuid=aiui-test&duplex=true")
        self.assertNotIn("private", repr(parsed))


class AnswerAudio(AudioStreamTrack):
    def __init__(self):
        super().__init__()
        self.voiced = False

    async def recv(self):
        pacing = await super().recv()
        result = av.AudioFrame(format="s16", layout="mono", samples=960)
        result.sample_rate = 48000
        result.time_base = Fraction(1, 48000)
        result.pts = pacing.pts * 6
        # Vary the samples to survive Opus's DC filtering.
        sample = b"\x84\x14" * 24 + b"\x7c\xeb" * 24
        result.planes[0].update(sample * 20 if self.voiced else bytes(1920))
        return result


class VideoRouteTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.control = []
        async def action(request):
            self.assertEqual(request.headers["Authorization"], "Bearer private-capability-value")
            name = request.match_info["action"]
            self.control.append(name)
            return web.json_response({"start": {"agent": "running"}, "renew": {"lease": {"renewAfterMs": 30000}},
                                      "stop": {"stopped": True}}[name])
        app = web.Application()
        app.router.add_post("/v1/glance/voice/sessions/test-session-abcdef/{action}", action)
        self.gateway = TestServer(app)
        await self.gateway.start_server()
        self.config = patch.dict(os.environ, {"GLANCE_CONTROL_ORIGIN": str(self.gateway.make_url("/")).rstrip("/")})
        self.config.start()
        self.app = create_app("test-internal-grant-secret-24-characters")
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()
        self.headers = {"X-Omni-Internal": "test-internal-grant-secret-24-characters",
                        "X-Omni-Owner": "device", "X-Omni-Grant": "grant"}
        self.body = {"mimeType": "video/mp4", "provider": "shengwang", "agora": reservation()}

    async def asyncTearDown(self):
        await self.client.close()
        await self.gateway.close()
        self.config.stop()

    async def admit(self, body=None):
        return await self.client.post("/calls", headers=self.headers, json=body or self.body)

    async def test_admission_retry_and_release_without_chunks(self):
        for body in ({**self.body, "provider": "other"}, {**self.body, "agora": {}},
                     {"mimeType": "video/mp4", "agora": self.body["agora"]}):
            self.assertEqual((await self.admit(body)).status, 400)
        self.body["agora"]["lease"]["renewAfterMs"] = 250
        request = await self.admit()
        self.assertEqual(request.status, 201)
        receipt = await request.json()
        self.assertEqual(receipt["provider"], "shengwang")
        self.assertNotIn("agora", receipt)
        self.assertNotIn("private", str(receipt))
        retry = await self.admit()
        self.assertEqual(retry.status, 200)
        self.assertEqual((await retry.json())["token"], receipt["token"])
        for other in ({"mimeType": "video/mp4"}, {**self.body, "agora": {**self.body["agora"], "id": "other-test-id"}}):
            self.assertEqual((await self.admit(other)).status, 409)
        await asyncio.sleep(.30)
        auth = {**self.headers, "Authorization": "Bearer " + receipt["token"]}
        for _ in range(2):
            self.assertEqual((await self.client.delete("/calls/" + receipt["id"], headers=auth)).status, 204)
        self.assertEqual(self.control, ["renew", "stop"])

    async def test_real_local_rtp_media_and_ready_after_agent(self):
        remote = RTCPeerConnection(RTCConfiguration(iceServers=[], bundlePolicy=RTCBundlePolicy.MAX_BUNDLE))
        self.addAsyncCleanup(remote.close)
        incoming = {}
        reply = AnswerAudio()
        @remote.on("track")
        def receive(track):
            incoming[track.kind] = track
        async def exchange(peer, offer):
            await remote.setRemoteDescription(RTCSessionDescription(sdp=offer, type="offer"))
            remote.addTrack(reply)
            await remote.setLocalDescription(await remote.createAnswer())
            return remote.localDescription.sdp
        with patch.object(ShengwangPeer, "_exchange", exchange):
            receipt = await (await self.admit()).json()
            path = "/calls/" + receipt["id"]
            auth = {**self.headers, "Authorization": "Bearer " + receipt["token"]}
            clip = segment()
            for seq in range(2):
                result = await self.client.post(f"{path}/chunks/{seq}", data=clip,
                                                headers={**auth, "Content-Type": "video/mp4"})
                self.assertEqual(result.status, 200)
            call = self.app[WORKER].calls[receipt["id"]]
            await asyncio.wait_for(call.peer.agent_ready.wait(), 6)
            self.assertEqual(self.control, ["start"])
            self.assertEqual([row[0]["type"] for row in call.journal.rows], ["ready"])
            sound, picture = await asyncio.wait_for(asyncio.gather(incoming["audio"].recv(), incoming["video"].recv()), 3)
            self.assertEqual((sound.sample_rate, picture.width), (48000, 160))
            reply.voiced = True
            await asyncio.sleep(.45)
            reply.voiced = False
            # Stop remote RTP completely, including silence. The turn must still end.
            remote.getSenders()[0].replaceTrack(None)
            async with asyncio.timeout(3):
                while self.app[WORKER].calls[receipt["id"]].event_counts["response_done"] == 0:
                    await asyncio.sleep(.03)
            rows = [row[0] for row in call.journal.rows]
            self.assertEqual(rows[1]["type"], "response_started")
            self.assertEqual(rows[-1]["type"], "response_done")
            self.assertGreater(sum(len(base64.b64decode(row["data"])) for row in rows if row["type"] == "audio"), 9600)
            self.assertEqual((await self.client.delete(path, headers=auth)).status, 204)
            self.assertEqual(self.control, ["start", "stop"])
