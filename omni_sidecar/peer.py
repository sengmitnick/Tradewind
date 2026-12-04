"""One full-duplex Bailian WebRTC call with RTP tracks supplied by the media worker."""

import asyncio
import base64
import json
import os
import re
import uuid
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import MediaStreamError
from av import AudioResampler


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _exchange_sdp(offer):
    host = os.environ.get("OMNI_HOST", "")
    key = os.environ.get("DASHSCOPE_API_KEY")
    if not key or not re.fullmatch(r"[a-zA-Z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com", host):
        raise ValueError("请配置百炼业务空间域名和服务端 API Key")
    request = Request(
        f"https://{host}/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime",
        data=offer.encode(), method="POST",
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/sdp"},
    )
    try:
        with build_opener(_NoRedirect).open(request, timeout=20) as response:
            answer = response.read(262145)
            if response.status != 200 or len(answer) > 262144 or not answer.startswith(b"v=0"):
                raise ValueError("百炼 SDP 响应格式无效")
            return "\r\n".join(answer.decode().strip().splitlines()) + "\r\n"
    except HTTPError as exc:
        raise RuntimeError(f"百炼 SDP 鉴权或协商失败（HTTP {exc.code}）") from None


class OmniPeer:
    """start() negotiates the session; close() releases both supplied tracks."""

    def __init__(self, audio_track, video_track, send_event):
        self.audio_track = audio_track
        self.video_track = video_track
        self.send_event = send_event
        self.pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.control = None
        self.video_sender = None
        self.sending_video = False
        self.initial_audio = True
        self.ready = asyncio.Event()
        self.error = None
        self.started = self.closed = self.update_sent = self.responding = False
        self.text = ""
        self.events = asyncio.Queue(maxsize=256)
        self.tasks = set()
        self.turn = 0
        self.down_pcm_bytes = 0
        self.seen = set()

    def _task(self, coroutine):
        task = asyncio.create_task(coroutine)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    def _fail(self, message):
        if self.closed or self.error:
            return
        self.error = message
        self.ready.set()
        if self.started:
            self._task(self._end_with_error(message))

    async def _end_with_error(self, message):
        try:
            await asyncio.wait_for(self.send_event({"type": "error", "message": message}), 2)
        except Exception:
            # A disconnected wearer cannot receive the final status.
            pass
        finally:
            await self.close()

    def _emit(self, event):
        if self.closed or self.error:
            return
        try:
            self.events.put_nowait(event)
        except asyncio.QueueFull:
            self._fail("眼镜接收回复过慢，通话已结束")

    async def _drain(self):
        try:
            while True:
                await asyncio.wait_for(self.send_event(await self.events.get()), 4)
        except Exception:
            self._fail("无法将模型回复传给眼镜")

    async def _receive_audio(self, track):
        resampler = AudioResampler(format="s16", layout="mono", rate=24000)
        try:
            while not self.closed:
                frame = await track.recv()
                for pcm in resampler.resample(frame):
                    data = bytes(pcm.planes[0])[:pcm.samples * 2]
                    self.down_pcm_bytes += len(data)
                    if self.started:
                        self._emit({"type": "audio", "data": base64.b64encode(data).decode("ascii")})
        except MediaStreamError:
            if not self.closed:
                self._fail("模型语音轨道已结束")
        except Exception:
            self._fail("模型语音轨道解码失败")

    def _video(self, enable):
        if not self.started or self.closed or self.video_sender is None or self.sending_video == enable:
            return
        if enable:
            self.video_track.keep_recent()
        self.video_sender.replaceTrack(self.video_track if enable else None)
        self.sending_video = enable

    async def _start_video_after_audio(self):
        # Empty Opus comfort-noise packets do not open Bailian's audio input buffer.
        # The first real microphone samples need a small transport lead over video.
        await self.audio_track.mic_signal.wait()
        await asyncio.sleep(.25)
        if self.initial_audio:
            self._video(True)

    def _configure_if_ready(self):
        if (self.closed or self.error or self.update_sent or not self.control or
                self.control.readyState != "open" or self.pc.connectionState != "connected"):
            return
        self.update_sent = True
        self.control.send(json.dumps({
            "event_id": "ev_" + uuid.uuid4().hex, "type": "session.update",
            "session": {
                "modalities": ["text", "audio"], "voice": "Tina",
                "turn_detection": {"type": "server_vad"},
                "instructions": "你是佩戴者的实时视觉助手。结合当前视频和用户刚才说的话，用简短自然的中文回答。看不清时请说明。",
            },
        }))

    def _bind(self, channel):
        channel.on("open", self._configure_if_ready)

        @channel.on("message")
        def message(raw):
            if self.closed or not isinstance(raw, str) or len(raw) > 131072:
                return
            try:
                event = json.loads(raw)
            except ValueError:
                return
            if not isinstance(event, dict):
                return
            event_id = event.get("event_id")
            if event_id:
                if event_id in self.seen:
                    return
                if len(self.seen) >= 1024:
                    self.seen.clear()
                self.seen.add(event_id)
            kind = event.get("type")
            if kind == "session.created":
                self.control = channel
                self._configure_if_ready()
            elif kind == "session.updated" and self.update_sent:
                self.ready.set()
            elif kind == "error":
                details = event.get("error") or {}
                if not isinstance(details, dict):
                    details = {}
                code = str(details.get("code") or event.get("code") or details.get("type") or "unknown")
                message = str(details.get("message") or event.get("message") or "").strip().lower()
                if code == "invalid_request_error" and message == "error append image before append audio.":
                    # A camera packet can still be in flight at a VAD boundary. The
                    # provider rejects that image; the same session accepts later speech.
                    self.initial_audio = False
                    self._video(False)
                    return
                label = re.sub(r"[^A-Za-z0-9_.-]", "", code)[:80]
                self._fail("百炼实时会话错误 " + label)
            elif kind == "input_audio_buffer.speech_started":
                self.initial_audio = False
                self._video(True)
                self._emit({"type": "speech_started"})
            elif kind == "input_audio_buffer.speech_stopped":
                self.initial_audio = False
                self._video(False)
            elif kind == "response.created":
                self.initial_audio = False
                self._video(False)
                self.turn += 1
                self.text = ""
                self.responding = True
                self._emit({"type": "response_started"})
            elif kind in {"response.audio_transcript.delta", "response.text.delta"}:
                self.text = (self.text + str(event.get("delta", "")))[:4096]
                self._emit({"type": "transcript", "text": self.text})
            elif kind == "response.audio_transcript.done" and event.get("transcript"):
                self.text = str(event["transcript"])[:4096]
                self._emit({"type": "transcript", "text": self.text})
            elif kind == "response.done":
                self.responding = False
                self._emit({"type": "response_done"})
                self.text = ""

    async def start(self):
        try:
            await self._start()
        except BaseException:
            await self.close()
            raise

    async def _start(self):
        audio = self.pc.addTransceiver("audio", direction="sendrecv")
        video = self.pc.addTransceiver("video", direction="sendonly")
        self.pc.on("datachannel", self._bind)
        self._bind(self.pc.createDataChannel("oai-events"))

        @self.pc.on("track")
        def track_ready(track):
            if track.kind == "audio":
                self._task(self._receive_audio(track))

        @self.pc.on("connectionstatechange")
        def connection_changed():
            if self.pc.connectionState in {"closed", "failed"}:
                self._fail("百炼实时连接已断开")
            else:
                self._configure_if_ready()

        await asyncio.wait_for(self.pc.setLocalDescription(await self.pc.createOffer()), 15)
        answer = await asyncio.to_thread(_exchange_sdp, self.pc.localDescription.sdp)
        if self.closed:
            raise RuntimeError("通话已结束")
        await self.pc.setRemoteDescription(RTCSessionDescription(sdp=answer, type="answer"))
        await asyncio.wait_for(self.ready.wait(), 30)
        if self.error or self.closed:
            raise RuntimeError(self.error or "通话已结束")
        audio.sender.replaceTrack(self.audio_track)
        self.video_sender = video.sender
        self.started = True
        self._task(self._start_video_after_audio())
        self._emit({"type": "ready"})
        self._task(self._drain())

    async def cancel(self):
        if self.responding and self.control and self.control.readyState == "open":
            self.responding = False
            self.control.send(json.dumps({"type": "response.cancel", "event_id": "ev_" + uuid.uuid4().hex}))

    async def stats(self):
        result = {"turns": self.turn, "down_pcm_bytes": self.down_pcm_bytes, "connection": self.pc.connectionState}
        for stat in (await self.pc.getStats()).values():
            if stat.type == "outbound-rtp":
                result["up_" + stat.kind + "_bytes"] = stat.bytesSent
                result["up_" + stat.kind + "_packets"] = stat.packetsSent
            elif stat.type == "inbound-rtp" and stat.kind == "audio":
                result["down_audio_packets"] = stat.packetsReceived
        return result

    async def close(self):
        if self.closed:
            return
        self.closed = True
        self.ready.set()
        others = [t for t in self.tasks if t is not asyncio.current_task()]
        for task in others:
            task.cancel()
        self.audio_track.stop()
        self.video_track.stop()
        await self.pc.close()
        await asyncio.gather(*others, return_exceptions=True)
