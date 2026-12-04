"""Bailian audio-buffer ordering at speech, silence and response boundaries."""
import asyncio
import json
import unittest
from unittest.mock import Mock

from pyee import EventEmitter
import av

from .media import MediaInput
from .peer import OmniPeer


class AudioBeforeVideoTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.media = MediaInput()
        self.peer = OmniPeer(self.media.audio, self.media.video, self.send)
        self.channel = EventEmitter()
        self.peer._bind(self.channel)
        self.peer.started = True
        self.peer.video_sender = Mock()
        self.events = []

    async def send(self, event):
        self.events.append(event)

    def control(self, kind, **fields):
        self.channel.emit("message", json.dumps({"type": kind, **fields}))

    async def asyncTearDown(self):
        await self.peer.close()

    async def test_exact_ordering_error_reopens_on_next_speech(self):
        self.control("input_audio_buffer.speech_started")
        self.assertTrue(self.peer.sending_video)
        self.control("response.created")
        self.assertFalse(self.peer.sending_video)
        self.control("error", error={"type": "invalid_request_error", "message": "Error append image before append audio."})
        self.assertIsNone(self.peer.error)
        self.control("input_audio_buffer.speech_started")
        self.peer.video_sender.replaceTrack.assert_called_with(self.media.video)
        self.assertTrue(self.peer.sending_video)
        self.control("input_audio_buffer.speech_stopped")
        self.assertFalse(self.peer.sending_video)

    async def test_other_errors_remain_fatal(self):
        self.control("error", error={"type": "invalid_request_error", "message": "Unsupported event"})
        self.assertIsNotNone(self.peer.error)

    async def test_initial_silence_does_not_release_video(self):
        timer = self.peer._task(self.peer._start_video_after_audio())
        audio = self.media.audio
        for i in range(2):
            f = av.AudioFrame(format="s16", layout="mono", samples=960)
            f.planes[0].update((b"\x00\x00" if i == 0 else b"\x80\x00") * 960)
            f.pts, f.sample_rate = 960 * i, 48000
            audio.push(f)
            await audio.recv()
            self.assertEqual(audio.mic_signal.is_set(), i == 1)
            self.assertFalse(self.peer.sending_video)
        await asyncio.wait_for(timer, 1)
        self.assertTrue(self.peer.sending_video)
