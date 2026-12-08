"""Kairos's synthesized voice, for bodies that can play audio (`Body.can_play_audio`).

Without it, bodies speak in their own text-to-speech voice. With an ElevenLabs
key, `AgentVoice` turns each line into 24 kHz 16-bit mono PCM and hands it to
`body.play`, so Kairos sounds the same on every body.
"""

from __future__ import annotations

import asyncio
import os
from typing import Iterator, Optional

import requests

RATE = 24000
BYTES_PER_S = RATE * 2
FRAME_BYTES = BYTES_PER_S // 10  # 100 ms frames
CACHE_MAX_WORDS = 4  # short lines (mostly the fillers) are kept so they start instantly next time
FILLER_LINES = ("Let's see.", "Good question.", "Hmm.")  # the brain's server/speaking.ts


class VoiceUnavailable(RuntimeError):
    """The voice produced no audio for a line."""


class AgentVoice:
    rate = RATE

    def __init__(self, api_key: str, voice_id: str = "EXAVITQu4vr4xnSDxMaL", model_id: str = "eleven_turbo_v2_5"):
        self.api_key, self.voice_id, self.model_id = api_key, voice_id, model_id
        self._http = requests.Session()
        self._cache: dict[str, bytes] = {}

    @classmethod
    def from_env(cls) -> Optional["AgentVoice"]:
        key = os.environ.get("ELEVENLABS_API_KEY")
        if not key:
            return None
        return cls(key, os.environ.get("ELEVENLABS_VOICE_ID", "EXAVITQu4vr4xnSDxMaL"),
                   os.environ.get("ELEVENLABS_MODEL_ID", "eleven_turbo_v2_5"))

    def prepare(self, lines=FILLER_LINES) -> None:
        """Fetch short lines ahead of time so they start without waiting on the service."""
        for line in lines:
            self.audio(line)

    def audio(self, text: str) -> bytes:
        """The whole line as raw PCM. Short lines are cached."""
        if text in self._cache:
            return self._cache[text]
        pcm = b"".join(self._synthesize(text))
        if not pcm:
            raise VoiceUnavailable("the voice service sent no audio")
        if len(text.split()) <= CACHE_MAX_WORDS:
            self._cache[text] = pcm
        return pcm

    async def speak(self, body, text: str, on_start=None) -> None:
        pcm = await asyncio.to_thread(self.audio, text)
        await body.play(frames(pcm), self.rate, on_start)

    def _synthesize(self, text: str) -> Iterator[bytes]:
        url = f"https://api.elevenlabs.io/v1/text-to-speech/{self.voice_id}/stream?output_format=pcm_24000"
        body = {"text": text, "model_id": self.model_id,
                "voice_settings": {"stability": 0.5, "similarity_boost": 0.75, "style": 0.0, "use_speaker_boost": True}}
        try:
            r = self._http.post(url, json=body, headers={"xi-api-key": self.api_key}, stream=True, timeout=(5, 10))
        except requests.RequestException as e:
            raise VoiceUnavailable(f"can't reach the voice service ({type(e).__name__})") from e
        if r.status_code != 200:
            detail = r.text[:200].replace("\n", " ")
            r.close()
            raise VoiceUnavailable(f"the voice service said {r.status_code}: {detail}")
        try:
            yield from r.iter_content(chunk_size=FRAME_BYTES)
        finally:
            r.close()


def frames(pcm: bytes, frame_bytes: int = FRAME_BYTES) -> list[bytes]:
    """Cut PCM into whole-sample frames."""
    pcm = pcm[: len(pcm) // 2 * 2]
    return [pcm[i:i + frame_bytes] for i in range(0, len(pcm), frame_bytes)]
