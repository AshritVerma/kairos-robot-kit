"""The Furhat body against a stand-in Remote API: the requests for each cue, gesture,
line and gaze, and serving Kairos's synthesized voice for Furhat to fetch."""

import io
import urllib.request
import wave

import pytest
from bodies_helpers import PORTS, StubHttp

from kairos_bridge import Cue
from kairos_bridge.adapters.furhat import FurhatBody


class FakeFurhat:
    def __init__(self):
        self.fetched: list[bytes] = []
        self.http = StubHttp(self._respond)

    def _respond(self, method, path, query, body):
        if path == "/furhat/say" and "url" in query:  # Furhat downloads the WAV it is asked to play
            with urllib.request.urlopen(query["url"], timeout=5) as r:
                self.fetched.append(r.read())
        return 200, {"success": True}


@pytest.fixture
async def furhat():
    fake = FakeFurhat()
    audio_port = next(p for p in PORTS if p != fake.http.port)
    body = FurhatBody(host="127.0.0.1", port=fake.http.port, voice="Matthew", audio_host="127.0.0.1",
                      audio_port=audio_port)
    await body.connect()
    yield fake, body
    await body.close()
    fake.http.close()


def last(fake, path):
    return fake.http.calls(path)[-1][0]


async def test_connect_sets_voice_and_rests(furhat):
    fake, body = furhat
    assert fake.http.requests[0][:2] == ("GET", "/furhat")
    assert last(fake, "/furhat/voice") == {"name": "Matthew"}
    assert last(fake, "/furhat/led") == {"red": "0", "green": "0", "blue": "0"}


async def test_cues(furhat):
    fake, body = furhat
    await body.show(Cue.HAND_RAISED)
    assert last(fake, "/furhat/led") == {"red": "255", "green": "140", "blue": "0"}
    assert last(fake, "/furhat/gesture") == {"name": "BrowRaise", "blocking": "false"}
    await body.show(Cue.THINKING)
    assert last(fake, "/furhat/led") == {"red": "0", "green": "38", "blue": "153"}
    assert last(fake, "/furhat/gesture")["name"] == "GazeAway"
    n = len(fake.http.calls("/furhat/gesture"))
    await body.show(Cue.SPEAKING)
    assert last(fake, "/furhat/led") == {"red": "0", "green": "153", "blue": "128"}
    assert len(fake.http.calls("/furhat/gesture")) == n  # no gesture for speaking
    await body.remind()
    assert last(fake, "/furhat/led") == {"red": "255", "green": "140", "blue": "0"}


async def test_say_stop_and_nod(furhat):
    fake, body = furhat
    started = []
    await body.say("What would change your mind?", on_start=started.append)
    assert last(fake, "/furhat/say") == {"text": "What would change your mind?", "blocking": "true"}
    assert started
    await body.stop_speaking()
    assert fake.http.paths()[-1] == "/furhat/say/stop"
    await body.acknowledge()
    assert last(fake, "/furhat/gesture") == {"name": "Nod", "blocking": "false"}


async def test_look_at_attends_a_location(furhat):
    fake, body = furhat
    await body.look_at(30)
    assert last(fake, "/furhat/attend") == {"location": "0.75,0.00,1.30"}  # 1.5 m away, 30 degrees left
    await body.look_at(-90)
    assert last(fake, "/furhat/attend") == {"location": "-1.50,0.00,0.00"}
    body.mirror_gaze = True
    await body.look_at(30)
    assert last(fake, "/furhat/attend") == {"location": "-0.75,0.00,1.30"}
    await body.look_at(None)
    assert last(fake, "/furhat/attend") == {"user": "closest"}


async def test_play_serves_a_wav_furhat_fetches(furhat):
    fake, body = furhat
    pcm = (b"\x10\x00" * 2400) * 5  # half a second at 24 kHz
    await body.play([pcm[:4800], pcm[4800:]], 24000)
    query = last(fake, "/furhat/say")
    assert query["blocking"] == "true" and query["lipsync"] == "true"
    assert query["url"].startswith(f"http://127.0.0.1:{body.audio_port}/kairos-")
    with wave.open(io.BytesIO(fake.fetched[-1])) as w:
        assert (w.getframerate(), w.getnchannels(), w.readframes(w.getnframes())) == (24000, 1, pcm)


async def test_needs_an_address(monkeypatch):
    monkeypatch.delenv("FURHAT_HOST", raising=False)
    with pytest.raises(SystemExit):
        FurhatBody()
