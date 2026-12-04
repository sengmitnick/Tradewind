"""Glasses MP4 segments, normalized into a live H.264 camera and Opus-ready audio track."""
import asyncio
import io
import time
from fractions import Fraction

import av
from aiortc import MediaStreamTrack
from aiortc.mediastreams import MediaStreamError

AUDIO_RATE = 48000
OPUS_SAMPLES = 960
AUDIO_TIME_BASE = Fraction(1, AUDIO_RATE)


class OpusInputTrack(MediaStreamTrack):
    """Deliver one 20 ms packet per recv even when AAC is decoded in 600 ms clip bursts."""

    kind = "audio"

    def __init__(self):
        super().__init__()
        self.pcm = bytearray()
        # Retain short upload bursts and microphone audio from RTC negotiation.
        # recv starts immediately. This limit never makes a real-time source wait.
        self.capacity = AUDIO_RATE * 6
        self.started = asyncio.Event()
        self.mic_signal = asyncio.Event()
        self.source_end = None
        self.underflow_since_push = 0
        self.silence_samples = self.dropped_samples = 0
        self.next_pts = self.decoded = self.sent = 0
        self.origin = None

    def push(self, frame):
        if self.readyState != "live":
            return
        # _publish already expresses decoded audio timestamps on the 48 kHz timeline.
        if self.source_end is not None:
            gap = max(0, frame.pts - self.source_end - self.underflow_since_push)
            if gap:
                self.pcm.extend(bytes(2 * min(gap, self.capacity)))
        self.source_end = frame.pts + frame.samples
        self.underflow_since_push = 0
        self.pcm.extend(memoryview(frame.planes[0])[:2 * frame.samples])
        overflow = len(self.pcm) // 2 - self.capacity
        if overflow > 0:
            del self.pcm[:2 * overflow]
            self.dropped_samples += overflow
        self.decoded += 1
        self.started.set()

    async def recv(self):
        await self.started.wait()
        if self.readyState != "live":
            raise MediaStreamError
        now = time.monotonic()
        if self.origin is None or now - (self.origin + self.next_pts / AUDIO_RATE) > .08:
            self.origin = now - self.next_pts / AUDIO_RATE
        await asyncio.sleep(max(0., self.origin + self.next_pts / AUDIO_RATE - now))
        if self.readyState != "live":
            raise MediaStreamError
        count = min(OPUS_SAMPLES, len(self.pcm) // 2)
        missing = OPUS_SAMPLES - count
        out = av.AudioFrame(format="s16", layout="mono", samples=OPUS_SAMPLES)
        out.planes[0].update(self.pcm[:2 * count] + bytes(2 * missing))
        del self.pcm[:2 * count]
        if not self.mic_signal.is_set() and count and any(memoryview(out.planes[0])[:2 * count]):
            self.mic_signal.set()
        self.silence_samples += missing
        self.underflow_since_push += missing
        out.sample_rate, out.pts, out.time_base = AUDIO_RATE, self.next_pts, AUDIO_TIME_BASE
        self.next_pts += OPUS_SAMPLES
        self.sent += 1
        return out

    def stop(self):
        super().stop()
        self.pcm.clear()
        self.started.set()


class VideoTrack(MediaStreamTrack):
    kind = "video"

    def __init__(self):
        super().__init__()
        self.queue = asyncio.Queue(maxsize=12)
        self.clock = None
        self.last_sample = -1.
        self.decoded = 0

    def push(self, frame):
        if self.readyState != "live":
            return
        self.decoded += 1
        if frame.time - self.last_sample < .14:
            return
        self.last_sample = frame.time
        if self.queue.full():
            self.queue.get_nowait()
        self.queue.put_nowait(frame)

    def keep_recent(self):
        # Resume with a short glimpse from just before the wearer began speaking.
        while self.queue.qsize() > 3:
            self.queue.get_nowait()

    async def recv(self):
        if self.readyState != "live":
            raise MediaStreamError
        frame = await self.queue.get()
        if frame is None:
            raise MediaStreamError
        now = time.monotonic()
        if self.clock is None or now - (self.clock + frame.time) > .18:
            self.clock = now - frame.time
        await asyncio.sleep(max(0., self.clock + frame.time - now))
        if self.readyState != "live":
            raise MediaStreamError
        return frame

    def stop(self):
        super().stop()
        while not self.queue.empty():
            self.queue.get_nowait()
        self.queue.put_nowait(None)


class InvalidSegment(ValueError):
    pass


MAX_PIXELS = 1280 * 960
MAX_SECONDS = 4


def decode_segment(data):
    """One bounded, standalone, locally buffered ISO BMFF segment, with no external data references."""
    if len(data) < 12 or data[4:8] != b"ftyp":
        raise InvalidSegment("需要独立的 MP4 媒体分片")
    try:
        with av.open(io.BytesIO(data), format="mov", options={
            "enable_drefs": "0", "use_absolute_path": "0", "protocol_whitelist": "",
        }) as container:
            kinds = [s.type for s in container.streams]
            if not kinds or len(kinds) > 2 or len(kinds) != len(set(kinds)):
                raise InvalidSegment("媒体轨道数量无效")
            for stream in container.streams:
                codec = stream.codec_context
                if stream.type not in {"audio", "video"}:
                    raise InvalidSegment("媒体轨道类型无效")
                # The glasses' first segment can contain only AAC and an empty camera slot.
                if codec is None:
                    continue
                if stream.type == "video":
                    if codec.name != "h264" or codec.width * codec.height > MAX_PIXELS:
                        raise InvalidSegment("需要受支持尺寸的 H.264 视频")
                    codec.options = {"max_pixels": str(MAX_PIXELS)}
                elif codec.name != "aac" or codec.sample_rate > 96000 or codec.channels > 2:
                    raise InvalidSegment("需要单声道或立体声 AAC 音频")
                codec.thread_count = 1
            first, tails, output = {}, {}, []
            total_pixels = audio_samples = packets = 0
            resample = av.AudioResampler(format="s16", layout="mono", rate=AUDIO_RATE)

            def append(frame):
                nonlocal total_pixels, audio_samples
                is_audio = isinstance(frame, av.AudioFrame)
                kind = "audio" if is_audio else "video"
                if is_audio:
                    audio_samples += frame.samples
                    if audio_samples > MAX_SECONDS * AUDIO_RATE:
                        raise InvalidSegment("音频分片过长")
                    step = frame.samples / frame.sample_rate
                else:
                    pixels = frame.width * frame.height
                    total_pixels += pixels
                    if pixels > MAX_PIXELS or total_pixels > 20_000_000:
                        raise InvalidSegment("视频分片过大")
                    step = (frame.duration or 0) * float(frame.time_base or 0) or 1 / 30
                offset = tails.get(kind, 0.)
                if frame.pts is not None:
                    first.setdefault(kind, frame.time)
                    offset = max(0., frame.time - first[kind])
                tails[kind] = offset + step
                if tails[kind] > MAX_SECONDS or len(output) >= 256:
                    raise InvalidSegment("媒体分片过长")
                output.append((kind, frame, offset))

            for packet in container.demux():
                packets += 1
                if packets > 384:
                    raise InvalidSegment("媒体分片过长")
                if not packet.stream.codec_context:
                    continue
                for frame in packet.decode():
                    if isinstance(frame, av.AudioFrame):
                        for pcm in resample.resample(frame):
                            append(pcm)
                    else:
                        append(frame)
            for pcm in resample.resample(None):
                append(pcm)
            return output, max(tails.values(), default=0.)
    except av.FFmpegError as error:
        raise InvalidSegment("无法解码 MP4 分片") from error


class MediaInput:
    def __init__(self):
        self.audio = OpusInputTrack()
        self.video = VideoTrack()
        self.origin = time.monotonic()
        self.end_time = 0.

    def publish(self, frames, duration):
        start = max(self.end_time, time.monotonic() - self.origin - duration)
        self.end_time = start + duration
        for kind, frame, offset in frames:
            rate = AUDIO_RATE if kind == "audio" else 90000
            frame.pts, frame.time_base = round((start + offset) * rate), Fraction(1, rate)
            (self.audio if kind == "audio" else self.video).push(frame)

    def close(self):
        self.audio.stop()
        self.video.stop()
