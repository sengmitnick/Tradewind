import asyncio
import unittest

import av

from .media import AUDIO_RATE, OPUS_SAMPLES, OpusInputTrack


def audio_frame(index, samples):
    frame = av.AudioFrame(format="s16", layout="mono", samples=samples)
    # Give every segment an identifiable sample value to check ordering.
    sample = (index + 1).to_bytes(2, "little", signed=True)
    frame.planes[0].update(sample * samples)
    frame.sample_rate = AUDIO_RATE
    frame.pts = index * samples
    return frame


class MicrophoneBufferTest(unittest.IsolatedAsyncioTestCase):
    async def test_room_for_setup_and_in_order_burst(self):
        track = OpusInputTrack()
        samples = 3 * AUDIO_RATE // 5  # each native timeslice spans 600 ms
        expected = b""
        for index in range(9):
            frame = audio_frame(index, samples)
            expected += bytes(frame.planes[0])[:2 * samples]
            track.push(frame)
        self.assertEqual(track.dropped_samples, 0)
        self.assertEqual(track.pcm, expected)
        first = await asyncio.wait_for(track.recv(), .5)
        self.assertEqual((first.samples, first.pts), (OPUS_SAMPLES, 0))
        self.assertEqual(bytes(first.planes[0])[:2 * OPUS_SAMPLES], expected[:2 * OPUS_SAMPLES])
        self.assertEqual(track.silence_samples, 0)
        track.stop()

    async def test_overload_remains_bounded_and_keeps_newest_media(self):
        track = OpusInputTrack()
        samples = AUDIO_RATE // 2
        for index in range(20):
            track.push(audio_frame(index, samples))
        self.assertEqual(len(track.pcm), 2 * 6 * AUDIO_RATE)
        self.assertEqual(track.dropped_samples, 4 * AUDIO_RATE)
        self.assertEqual(int.from_bytes(track.pcm[:2], "little"), 9)
        self.assertEqual(int.from_bytes(track.pcm[-2:], "little"), 20)
        track.stop()


if __name__ == "__main__":
    unittest.main()
