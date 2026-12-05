"""Publish continuous glasses video and microphone audio to a Shengwang duplex WHIP session."""
import asyncio
import base64
from collections import deque
from dataclasses import dataclass
import os
import re
import time
from urllib.parse import quote, urlencode, urljoin, urlsplit

import aiohttp
from aiortc import RTCBundlePolicy, RTCConfiguration, RTCPeerConnection, RTCRtpSender, RTCSessionDescription
from aiortc.mediastreams import MediaStreamError
from av import AudioResampler


SESSION_ID = re.compile(r"[A-Za-z0-9_-]{8,128}", re.ASCII)
CREDENTIAL = re.compile(r"[A-Za-z0-9._=-]{16,2048}", re.ASCII)
MAX_SDP = 262144
PCM_RATE = 24000
BATCH_BYTES = PCM_RATE * 2 // 10  # Deliver 100 ms per journal event.
QUIET_SECONDS = .85


class CallFailure(Exception):
    """Messages from this class are safe to show to the wearer."""


def renew_delay(lease):
    value = lease["renewAfterMs"]
    if type(value) is not int or value <= 0:
        raise ValueError("invalid lease")
    return max(.25, min(value / 1000, 35))


@dataclass(repr=False)
class Reservation:
    id: str
    token: str
    publish_url: str
    whip_token: str
    token_expires: int
    renew_seconds: float

    @classmethod
    def parse(cls, receipt):
        try:
            sid, capability = receipt["id"], receipt["token"]
            whip = receipt["whip"]
            origin = urlsplit(whip["baseURL"])
            uid, channel, token = whip["uid"], whip["channel"], whip["token"]
            expires = whip["tokenExpiresAt"]
            if (not SESSION_ID.fullmatch(sid) or not CREDENTIAL.fullmatch(capability)
                    or origin.scheme != "https" or not origin.hostname or origin.username is not None
                    or origin.password is not None or origin.path not in ("", "/") or origin.query or origin.fragment
                    or not SESSION_ID.fullmatch(channel) or not isinstance(uid, str) or not SESSION_ID.fullmatch(uid)
                    or not CREDENTIAL.fullmatch(token) or type(expires) is not int or expires <= 0):
                raise ValueError
            url = (f"https://{origin.netloc}/pub/{quote(channel, safe='')}?"
                   + urlencode({"stringuid": uid, "duplex": "true"}))
            return cls(sid, capability, url, token, expires, renew_delay(receipt["lease"]))
        except (KeyError, TypeError, ValueError, AttributeError):
            raise ValueError("invalid private RTC reservation") from None


class ReplyAudio:
    """Trim idle RTC silence, keep consonant onsets and emit bounded mono PCM batches."""

    def __init__(self, emit):
        self.emit = emit
        self.preroll = deque(maxlen=5)
        self.pending = bytearray()
        self.deadline = None

    async def flush(self):
        if self.pending:
            data = base64.b64encode(self.pending).decode("ascii")
            self.pending.clear()
            await self.emit({"type": "audio", "data": data})

    async def finish(self):
        if self.deadline is not None:
            await self.flush()
            self.deadline = None
            await self.emit({"type": "response_done"})
        self.preroll.clear()

    async def feed(self, pcm, now):
        samples = memoryview(pcm).cast("h")
        if not samples:
            return
        voiced = sum(sample * sample for sample in samples) > len(samples) * 75 ** 2
        if self.deadline is not None and now >= self.deadline:
            await self.finish()
        if voiced:
            if self.deadline is None:
                await self.emit({"type": "response_started"})
                self.pending.extend(b"".join(self.preroll))
                self.preroll.clear()
            self.deadline = now + QUIET_SECONDS
        if self.deadline is None:
            self.preroll.append(pcm)
            return
        self.pending.extend(pcm)
        if len(self.pending) >= BATCH_BYTES:
            await self.flush()


class ShengwangPeer:
    def __init__(self, audio, video, emit, reservation):
        self.audio, self.video, self.emit = audio, video, emit
        self.reservation = reservation
        origin = os.getenv("GLANCE_CONTROL_ORIGIN", "http://127.0.0.1:4387").rstrip("/")
        self.control_url = f"{origin}/v1/glance/voice/sessions/{reservation.id}"
        self.http = aiohttp.ClientSession(trust_env=False, timeout=aiohttp.ClientTimeout(total=12))
        self.pc = None
        self.resource_url = None
        self.connected = asyncio.Event()
        self.agent_ready = asyncio.Event()
        self.closed = False
        self.failed = False
        self.tasks = set()
        self._watch(self._renew(), "视频通话续租失败，请重新发起")

    def _watch(self, coroutine, failure_message):
        def finished(task):
            self.tasks.discard(task)
            if not task.cancelled() and task.exception() is not None:
                self._fail(failure_message)

        task = asyncio.create_task(coroutine)
        self.tasks.add(task)
        task.add_done_callback(finished)

    def _fail(self, message):
        if not self.closed and not self.failed:
            self.failed = True
            self._watch(self.emit({"type": "error", "message": message}), message)

    async def _control(self, action):
        async with self.http.post(f"{self.control_url}/{action}", json={},
                                  headers={"Authorization": "Bearer " + self.reservation.token},
                                  allow_redirects=False) as response:
            if not 200 <= response.status < 300:
                raise CallFailure("声网助手服务暂不可用，请重新发起通话")
            return await response.json()

    async def _renew(self):
        delay = self.reservation.renew_seconds
        while True:
            await asyncio.sleep(delay)
            receipt = await self._control("renew")
            delay = renew_delay(receipt["lease"])

    async def _exchange(self, offer):
        reservation = self.reservation
        if reservation.token_expires < (time.time() + 15) * 1000:
            refreshed = await self._control("token")
            if not CREDENTIAL.fullmatch(refreshed["token"]):
                raise CallFailure("视频通话凭证无效，请重新发起")
            reservation.whip_token = refreshed["token"]
        headers = {"Authorization": "Bearer " + reservation.whip_token, "Content-Type": "application/sdp"}
        async with self.http.post(reservation.publish_url, data=offer.encode(), headers=headers,
                                  allow_redirects=False) as response:
            if not 200 <= response.status < 300:
                raise CallFailure("声网未接受音视频连接，请重新发起")
            location = response.headers.get("Location")
            if location:
                candidate = urlsplit(urljoin(reservation.publish_url, location))
                origin = urlsplit(reservation.publish_url)
                if candidate.scheme == origin.scheme and candidate.netloc == origin.netloc:
                    self.resource_url = candidate.geturl()
            try:
                await response.content.readexactly(MAX_SDP + 1)
            except asyncio.IncompleteReadError as exc:
                answer = exc.partial
                if answer.startswith(b"v=0"):
                    return answer.decode()
            raise CallFailure("声网音视频协商响应无效，请重新发起")

    async def _receive(self, track):
        await self.agent_ready.wait()
        resampler = AudioResampler(format="s16", layout="mono", rate=PCM_RATE)
        reply = ReplyAudio(self.emit)
        loop = asyncio.get_running_loop()
        try:
            while not self.closed:
                # The gateway may stop sending RTP as soon as speech ends. Complete
                # that reply on the same deadline even if no silence packets arrive.
                try:
                    async with asyncio.timeout_at(reply.deadline):
                        frame = await track.recv()
                except TimeoutError:
                    await reply.finish()
                    continue
                for sample in resampler.resample(frame):
                    pcm = bytes(memoryview(sample.planes[0])[:sample.samples * 2])
                    await reply.feed(pcm, loop.time())
        except MediaStreamError:
            await reply.finish()
            if not self.closed:
                raise CallFailure("声网音频已断开，请重新发起") from None

    async def start(self):
        self.pc = pc = RTCPeerConnection(RTCConfiguration(iceServers=[], bundlePolicy=RTCBundlePolicy.MAX_BUNDLE))

        @pc.on("connectionstatechange")
        def state_changed():
            if pc.connectionState in ("connected", "closed", "failed"):
                self.connected.set()
            if pc.connectionState == "failed" and self.agent_ready.is_set() and not self.closed:
                self._fail("声网音视频连接已中断，请重新发起")

        @pc.on("track")
        def track_received(track):
            if track.kind == "audio":
                self._watch(self._receive(track), "声网回传音频已中断，请重新发起")

        audio = pc.addTransceiver(self.audio, direction="sendrecv")
        video = pc.addTransceiver(self.video, direction="sendonly")
        codecs = RTCRtpSender.getCapabilities("video").codecs
        video.setCodecPreferences(sorted(codecs, key=lambda c: c.mimeType.lower() != "video/h264"))
        await pc.setLocalDescription(await pc.createOffer())
        answer = await self._exchange(pc.localDescription.sdp)
        await pc.setRemoteDescription(RTCSessionDescription(sdp=answer, type="answer"))
        if audio.currentDirection != "sendrecv" or video.currentDirection != "sendonly":
            raise CallFailure("声网未接通双向音频和摄像头视频，请重新发起")
        await asyncio.wait_for(self.connected.wait(), 18)
        if pc.connectionState != "connected":
            raise CallFailure("声网音视频未连接，请重新发起")
        started = await self._control("start")
        if started.get("agent") != "running" or pc.connectionState != "connected":
            raise CallFailure("声网视频助手未接通，请重新发起")
        await self.emit({"type": "ready"})
        self.agent_ready.set()

    async def close(self):
        if self.closed:
            return
        self.closed = True
        tasks = list(self.tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        async def stop_agent():
            if not (await self._control("stop")).get("stopped"):
                raise CallFailure("stop pending")

        async def delete_resource():
            if self.resource_url:
                headers = {"Authorization": "Bearer " + self.reservation.whip_token}
                async with self.http.delete(self.resource_url, headers=headers, allow_redirects=False,
                                            timeout=aiohttp.ClientTimeout(total=3)):
                    pass

        try:
            jobs = [stop_agent(), delete_resource()]
            if self.pc:
                jobs.append(self.pc.close())
            outcomes = await asyncio.gather(*jobs, return_exceptions=True)
            if isinstance(outcomes[0], Exception):
                # Node's independent lease sweeper retries cloud leave on failure.
                print('{"event":"glance_video_stop_pending"}', flush=True)
        finally:
            await self.http.close()
