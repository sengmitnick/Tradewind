"""Local HTTP protocol and media clock regressions. No model or credentials required."""
import asyncio
from contextlib import redirect_stdout
from fractions import Fraction
import io
import json
import unittest
from unittest.mock import patch

from aiohttp.test_utils import TestClient, TestServer
from aiortc.codecs.opus import OpusEncoder
import av

from .media import decode_segment, MediaInput, InvalidSegment
from .server import create_app, Events, WORKER


def segment(audio_only=False):
    output = io.BytesIO()
    with av.open(output, "w", format="mp4") as mux:
        audio = mux.add_stream("aac", rate=16000)
        audio.layout = "mono"
        if not audio_only:
            video = mux.add_stream("libx264", rate=10)
            video.width, video.height, video.pix_fmt = 160, 120, "yuv420p"
        for i in range(5):
            sound = av.AudioFrame(format="s16", layout="mono", samples=1600)
            sound.sample_rate, sound.pts, sound.time_base = 16000, i * 1600, Fraction(1, 16000)
            sound.planes[0].update(bytes(sound.planes[0].buffer_size))
            for packet in audio.encode(sound):
                mux.mux(packet)
            if not audio_only:
                frame = av.VideoFrame(160, 120, "yuv420p")
                for plane in frame.planes:
                    plane.update(bytes([60 + i]) * plane.buffer_size)
                frame.pts = i
                for packet in video.encode(frame):
                    mux.mux(packet)
        for stream in ((audio,) if audio_only else (video, audio)):
            for packet in stream.encode():
                mux.mux(packet)
    return output.getvalue()


class StubPeer:
    def __init__(self, audio, video, emit):
        self.audio, self.video, self.emit = audio, video, emit
        self.closed = False

    async def start(self):
        await asyncio.gather(self.audio.recv(), self.video.recv())
        await self.emit({"type": "ready"})
        await self.emit({"type": "response_started"})
        await self.emit({"type": "audio", "data": "AAAAAA=="})
        await self.emit({"type": "response_done"})

    async def close(self):
        self.closed = True


class HttpTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.secret = "synthetic-private-worker-test-secret"
        self.app = create_app(self.secret, StubPeer)
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()
        self.headers = {"X-Omni-Internal": self.secret, "X-Omni-Owner": "owner-1", "X-Omni-Grant": "grant-1"}
        self.start_data = {"mimeType": "video/mp4"}

    async def asyncTearDown(self):
        await self.client.close()

    async def start(self, **headers):
        return await self.client.post("/calls", json=self.start_data, headers={**self.headers, **headers})

    async def test_grants_and_authorization(self):
        r = await self.client.post("/calls", json=self.start_data)
        self.assertEqual(r.status, 403)
        r = await self.start()
        self.assertEqual(r.status, 201)
        first = await r.json()
        again = await self.start()
        self.assertEqual(again.status, 200)
        self.assertEqual((await again.json())["token"], first["token"])
        self.assertEqual((await self.start(**{"X-Omni-Grant": "other"})).status, 409)
        self.assertEqual((await self.start(**{"X-Omni-Owner": "other"})).status, 409)
        path = "/calls/" + first["id"]
        self.assertEqual((await self.client.get(path + "/events", headers=self.headers)).status, 404)
        authed = {**self.headers, "Authorization": "Bearer " + first["token"]}
        self.assertEqual((await self.client.delete(path, headers=authed)).status, 204)
        self.assertEqual((await self.start()).status, 409)
        self.assertTrue((await (await self.client.get(path + "/events", headers=authed)).json())["closed"])

    async def test_upload_retries_and_replay(self):
        call = await (await self.start()).json()
        path = "/calls/" + call["id"]
        auth = {**self.headers, "Authorization": "Bearer " + call["token"], "Content-Type": "video/mp4"}
        async def send(seq, data):
            return await self.client.post(path + f"/chunks/{seq}", headers=auth, data=data)
        init, clip = segment(True), segment()
        self.assertEqual((await send(1, clip)).status, 409)
        self.assertEqual((await send(0, b"broken")).status, 422)
        self.assertEqual(await (await send(0, init)).json(), {"nextSeq": 1})
        self.assertEqual(await (await send(0, init)).json(), {"nextSeq": 1})
        self.assertEqual((await send(0, clip)).status, 409)
        self.assertEqual(await (await send(1, clip)).json(), {"nextSeq": 2})
        for i in range(3):
            r = await self.client.get(path + "/events?after=0", headers=auth)
            page = await r.json()
            if page["cursor"] >= 4: break
        self.assertEqual([e["type"] for e in page["events"]], ["ready", "response_started", "audio", "response_done"])
        again = await (await self.client.get(path + "/events?after=1", headers=auth)).json()
        self.assertEqual(again["events"], page["events"][1:])
        self.assertEqual((await self.client.get(path + "/events?after=900", headers=auth)).status, 410)
        worker_call = self.app[WORKER].calls[call["id"]]
        self.assertTrue(worker_call.media.video.decoded > 0)
        await self.client.delete(path, headers=auth)
        self.assertTrue(worker_call.peer.closed)
        self.assertEqual((await send(2, clip)).status, 410)

    async def test_snapshot_and_default_wait(self):
        receipt = await (await self.start()).json()
        path = "/calls/" + receipt["id"]
        auth = {**self.headers, "Authorization": "Bearer " + receipt["token"]}
        call = self.app[WORKER].calls[receipt["id"]]
        with patch.object(call.journal, "wait", wraps=call.journal.wait) as wait:
            empty = await self.client.get(path + "/events?after=0&wait=0", headers=auth)
            self.assertEqual(await empty.json(), {"events": [], "cursor": 0, "more": False, "closed": False})
            await call.emit({"type": "ready"})
            snap = await self.client.get(path + "/events?after=0&wait=0", headers=auth)
            self.assertEqual((await snap.json())["events"], [{"id": 1, "type": "ready"}])
            wait.assert_not_called()
            with patch("omni_sidecar.server.POLL_SECONDS", .02):
                poll = await self.client.get(path + "/events?after=1", headers=auth)
            self.assertEqual((await poll.json())["cursor"], 1)
            wait.assert_awaited_once_with(1, call)
        for query in ("wait=", "wait=false", "wait=0&wait=1"):
            self.assertEqual((await self.client.get(path + "/events?" + query, headers=auth)).status, 400)
        self.assertEqual((await self.client.get(path + "/events?after=2&wait=0", headers=auth)).status, 410)
        call.uploading = True
        busy = await self.client.post(path + "/chunks/0", headers={**auth, "Content-Type": "video/mp4"}, data=b"media")
        self.assertEqual(busy.status, 429)
        self.assertEqual((await busy.json())["error"], "chunk_in_progress")
        call.uploading = False

    async def test_summary_counts_only_safe_metadata_and_is_written_once(self):
        receipt = await (await self.start()).json()
        path = "/calls/" + receipt["id"]
        auth = {**self.headers, "Authorization": "Bearer " + receipt["token"], "Content-Type": "video/mp4"}
        call = self.app[WORKER].calls[receipt["id"]]
        self.assertEqual((await self.client.post(path + "/chunks/0", headers=auth, data=b"private-invalid")).status, 422)
        clip = segment(True)
        for _ in range(2):
            self.assertEqual((await self.client.post(path + "/chunks/0", headers=auth, data=clip)).status, 200)
        log = io.StringIO()
        with redirect_stdout(log):
            for event in [{"type": "speech_started"}, {"type": "response_started"},
                          {"type": "transcript", "text": "private transcript"}, {"type": "audio", "data": "private audio"},
                          {"type": "response_done"}, {"type": "error", "message": "private failure"}]:
                await call.emit(event)
            await self.client.delete(path, headers=auth)
            await self.client.delete(path, headers=auth)
        lines = log.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        summary = json.loads(lines[0])
        self.assertEqual(summary, {
            "event": "glance_call_closed", "reason": "model_error", "segments": 1, "decode_errors": 1,
            "duration_ms": summary["duration_ms"], "model_ready": False, "speech_starts": 1,
            "replies_started": 1, "replies_completed": 1, "downlink_audio_events": 1,
            "audio_frames_decoded": call.media.audio.decoded, "video_frames_decoded": 0,
            "audio_packets_sent": 0, "audio_silence_samples": 0, "audio_dropped_samples": 0,
        })
        self.assertGreater(summary["audio_frames_decoded"], 0)
        self.assertGreaterEqual(summary["duration_ms"], 0)

    async def test_startup_idle_and_total_deadlines(self):
        receipt = await (await self.start()).json()
        call = self.app[WORKER].calls[receipt["id"]]
        auth = {**self.headers, "Authorization": "Bearer " + receipt["token"], "Content-Type": "video/mp4"}
        chunk = "/calls/" + receipt["id"] + "/chunks/0"
        self.assertEqual((await self.client.post(chunk, headers=auth, data=b"invalid")).status, 422)
        self.assertIsNone(call.timeout_reason(call.started + 25))
        self.assertIsNone(call.timeout_reason(call.started + 59.99))
        self.assertEqual(call.timeout_reason(call.started + 60), "startup_timeout")
        # Subtracting this fractional start from its deadline rounds below 60.
        with patch.object(call, "started", 37.1):
            self.assertEqual(call.timeout_reason(call.started + 60), "startup_timeout")
        self.assertEqual((await self.client.post(chunk, headers=auth, data=segment(True))).status, 200)
        self.assertIsNone(call.timeout_reason(call.last_chunk + 24.99))
        self.assertEqual(call.timeout_reason(call.last_chunk + 25), "uplink_idle")
        call.last_chunk = call.started + 299
        self.assertIsNone(call.timeout_reason(call.started + 299.99))
        self.assertEqual(call.timeout_reason(call.started + 300), "duration_limit")

    async def test_connection_error_delivers_final_event_then_closes(self):
        async def fail(peer):
            await peer.emit({"type": "error", "message": "合成故障"})
        with patch.object(StubPeer, "start", fail):
            call = await (await self.start()).json()
            path = "/calls/" + call["id"]
            auth = {**self.headers, "Authorization": "Bearer " + call["token"], "Content-Type": "video/mp4"}
            await self.client.post(path + "/chunks/0", headers=auth, data=segment())
            page = await (await self.client.get(path + "/events", headers=auth)).json()
            self.assertTrue(page["closed"])
            self.assertEqual(page["events"][0]["type"], "error")
            await asyncio.wait_for(self.client.delete(path, headers=auth), 2)
            self.assertTrue(self.app[WORKER].calls[call["id"]].peer.closed)

    async def test_stale_and_bounded_journal(self):
        journal = Events()
        with patch("omni_sidecar.server.MAX_EVENTS", 3):
            for i in range(4): journal.append({"type": "ready"})
        with self.assertRaises(ValueError): journal.page(0)
        self.assertEqual([e["id"] for e in journal.page(1)["events"]], [2, 3, 4])
        journal = Events()
        for i in range(32): journal.append({"type": "audio", "data": "Q" * 2500})
        page = journal.page(0)
        self.assertLess(len(page["events"]), 32)
        self.assertTrue(page["more"])
        self.assertFalse(journal.page(page["cursor"])["more"])


class MediaTest(unittest.IsolatedAsyncioTestCase):
    async def test_opus_frame_size_and_continuous_pts(self):
        media = MediaInput()
        clips = [segment(True), segment()]
        for clip in clips:
            frames, duration = decode_segment(clip)
            media.publish(frames, duration)
        encoder = OpusEncoder()
        self.assertGreater(media.video.decoded, 0)
        for i in range(8):
            pcm = await media.audio.recv()
            self.assertEqual((pcm.pts, pcm.samples, pcm.sample_rate), (i*960, 960, 48000))
            payloads, stamp = encoder.encode(pcm)
            self.assertEqual(len(payloads), 1)
        media.close()
        with self.assertRaises(InvalidSegment):
            decode_segment(b"not an mp4")


if __name__ == "__main__":
    unittest.main()
