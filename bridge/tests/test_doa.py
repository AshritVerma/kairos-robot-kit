"""Looking at the speaker: direction of arrival from synthetic multi-channel audio with
known delays and noise, and the DoaMic wrapper's calls to look_at."""

import asyncio
import math

import numpy as np
import pytest

from kairos_bridge.doa import (SPEED_OF_SOUND, DoaEstimator, DoaMic, SpeakerTracker, angle_diff, circular_array,
                               gcc_phat, linear_array)

RATE = 16000


def voice(seconds: float, rng, rate: int = RATE) -> np.ndarray:
    """Speech-like sound: band-limited noise plus a buzzy harmonic series."""
    n = int(seconds * rate)
    spec = np.fft.rfft(rng.standard_normal(n))
    freqs = np.fft.rfftfreq(n, 1 / rate)
    spec[(freqs < 200) | (freqs > 4500)] = 0
    noise = np.fft.irfft(spec, n)
    t = np.arange(n) / rate
    f0 = rng.uniform(110, 220)
    buzz = sum(np.sin(2 * np.pi * k * f0 * t + rng.uniform(0, 6.28)) / k for k in range(1, 20))
    return noise / noise.std() + buzz / buzz.std()


def at_mics(source: np.ndarray, positions: np.ndarray, azimuth_deg: float, rate: int = RATE) -> np.ndarray:
    """What each microphone hears from a distant source (exact fractional delays)."""
    toward = np.array([math.cos(math.radians(azimuth_deg)), math.sin(math.radians(azimuth_deg))])
    delays = -(positions @ toward) / SPEED_OF_SOUND  # a mic nearer the source hears it earlier
    spec = np.fft.rfft(source)
    freqs = np.fft.rfftfreq(len(source), 1 / rate)
    return np.stack([np.fft.irfft(spec * np.exp(-2j * np.pi * freqs * d), len(source)) for d in delays], axis=1)


def noisy(x: np.ndarray, rng, level: float = 0.1, snr_db: float = 10.0) -> np.ndarray:
    x = x / x.std() * level
    return x + rng.standard_normal(x.shape) * level * 10 ** (-snr_db / 20)


def estimates(est: DoaEstimator, x: np.ndarray) -> list[float]:
    return [est.estimate(x[i:i + est.nfft])[0] for i in range(0, len(x) - est.nfft, est.nfft // 2)]


def test_gcc_phat_finds_the_delay():
    rng = np.random.default_rng(0)
    ref = rng.standard_normal(4000)
    for shift in (5, -9, 0):
        tau, peak = gcc_phat(np.roll(ref, shift), ref, rate=1000.0, interp=1)
        assert tau == pytest.approx(shift / 1000.0) and peak > 0.9
    # a fraction of a sample, from a delay applied in the frequency domain
    late = at_mics(ref, np.array([[0.0, 0.0], [0.0, 1.0]]), 90.0, rate=RATE)  # 1 m apart, from the left
    tau, _ = gcc_phat(late[:, 0], late[:, 1], RATE, max_tau=0.01)
    assert tau == pytest.approx(1 / SPEED_OF_SOUND, abs=2e-5)  # the right mic hears it later


@pytest.mark.parametrize("azimuth", [-70, -40, -15, 0, 20, 45, 65])
def test_two_microphones_within_two_degrees(azimuth):
    rng = np.random.default_rng(azimuth + 100)
    positions = linear_array(2, 0.10)
    est = DoaEstimator(positions, RATE)
    x = noisy(at_mics(voice(1.5, rng), positions, azimuth), rng, snr_db=10)
    found = estimates(est, x)
    assert abs(np.median(found) - azimuth) < 2
    assert np.mean([abs(a - azimuth) < 5 for a in found]) > 0.9  # nearly every block on its own


@pytest.mark.parametrize("azimuth", [-150, -90, -10, 0, 60, 120, 180])
def test_a_ring_of_four_covers_all_around(azimuth):
    rng = np.random.default_rng(azimuth + 400)
    positions = circular_array(4, spacing_m=0.0457, first_deg=45)  # a small four-microphone board
    est = DoaEstimator(positions, RATE)
    assert not est.linear and est.angles[0] == -180
    x = noisy(at_mics(voice(1.5, rng), positions, azimuth), rng, snr_db=10)
    found = estimates(est, x)
    assert angle_diff(float(np.median(found)), azimuth) < 3


def test_diffuse_noise_has_low_confidence():
    rng = np.random.default_rng(7)
    est = DoaEstimator(linear_array(2, 0.1), RATE)
    noise = rng.standard_normal((RATE, 2)) * 0.05
    confidence = np.median([est.estimate(noise[i:i + est.nfft])[1] for i in range(0, RATE - est.nfft, 512)])
    speech = at_mics(voice(1.0, rng), linear_array(2, 0.1), 30)
    assert confidence < 0.2 < est.estimate(noisy(speech, rng)[:est.nfft])[1]


def test_tracker_smooths_holds_and_waits():
    tracker = SpeakerTracker(window_s=0.5, min_votes=5, hysteresis_deg=15, min_interval_s=1.0, rest_after_s=3.0)
    turns = []

    def feed(t0, t1, angle, wobble=0.0, step=0.032):
        rng = np.random.default_rng(int(t0 * 100))
        t = t0
        while t < t1:
            a = None if angle is None else angle + rng.uniform(-wobble, wobble)
            turn, direction = tracker.observe(t, a)
            if turn:
                turns.append((round(t, 2), direction))
            t += step

    feed(0.0, 1.0, 30, wobble=6)
    assert len(turns) == 1 and abs(turns[0][1] - 30) < 4  # one calm turn, after a few votes
    assert 0.1 < turns[0][0] < 0.3
    feed(1.0, 2.0, 38, wobble=3)  # the same person shifting a little: stay put
    assert len(turns) == 1
    feed(2.0, 2.3, -40)  # someone else starts: the first turn waited for agreement
    feed(2.3, 3.5, -40)
    assert len(turns) == 2 and abs(turns[1][1] + 40) < 1
    feed(3.5, 3.6, 70)  # a quick reply right after: the rate limit holds it back...
    assert len(turns) == 2
    feed(3.6, 4.8, 70)  # ...until a second has passed
    assert len(turns) == 3 and turns[2][0] - turns[1][0] >= 1.0
    outliers = SpeakerTracker(min_votes=5)
    for i, a in enumerate([10, 12, 95, 11, -60, 9, 10, 13]):  # stray estimates don't move the gaze
        turn, direction = outliers.observe(i * 0.03, a)
    assert outliers.current is not None and abs(outliers.current - 11) < 3
    feed(4.8, 8.5, None)  # a long silence: back to rest
    assert turns[-1][1] is None and turns[-1][0] >= 4.8 + 3.0


def interleave(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


async def chunks(pcm: bytes, channels: int, chunk_ms: int = 100):
    step = RATE * chunk_ms // 1000 * 2 * channels
    for i in range(0, len(pcm), step):
        yield pcm[i:i + step]
        await asyncio.sleep(0)


def room(positions, rng, parts) -> np.ndarray:
    """Consecutive stretches of (seconds, azimuth or None for quiet)."""
    out = []
    for seconds, azimuth in parts:
        n = int(seconds * RATE)
        if azimuth is None:
            out.append(rng.standard_normal((n, len(positions))) * 0.002)
        else:
            out.append(noisy(at_mics(voice(seconds, rng), positions, azimuth), rng, level=0.1, snr_db=15))
    return np.concatenate(out)


async def test_doa_mic_turns_toward_each_speaker():
    rng = np.random.default_rng(11)
    positions = linear_array(2, 0.10)
    x = room(positions, rng, [(1.0, None), (2.0, 35), (1.0, None), (2.0, -40), (0.5, None)])
    turned = []

    async def look_at(azimuth):  # a body's look_at is a coroutine
        await asyncio.sleep(0.01)
        turned.append(azimuth)

    mic = DoaMic(chunks(interleave(x), 2), channels=2, spacing_m=0.10, on_azimuth=look_at)
    mono = b"".join([chunk async for chunk in mic])
    await asyncio.sleep(0.05)
    assert len(mono) == len(x) * 2  # one 16-bit sample per frame, nothing lost or added
    assert len(turned) == 2, turned
    assert abs(turned[0] - 35) < 3 and abs(turned[1] + 40) < 3
    assert mic.turns == turned


async def test_doa_mic_stays_still_while_kairos_talks():
    rng = np.random.default_rng(12)
    positions = linear_array(2, 0.10)
    x = room(positions, rng, [(1.0, None), (2.0, 35)])
    turned = []
    mic = DoaMic(chunks(interleave(x), 2), 2, 0.10, turned.append, paused=lambda: True)
    async for _ in mic:
        pass
    assert turned == []


async def test_doa_mic_with_extra_channels_flip_and_offset():
    """A six-channel array: 0 processed audio, 1-4 a ring of microphones, 5 playback."""
    rng = np.random.default_rng(13)
    ring = circular_array(4, spacing_m=0.0457)
    mics = room(ring, rng, [(0.8, None), (2.0, 60)])
    processed = rng.standard_normal(len(mics)) * 0.01
    six = np.column_stack([processed, mics, np.zeros(len(mics))])
    turned = []
    mic = DoaMic(chunks(interleave(six), 6), channels=6, spacing_m=0.0457, geometry="circular",
                 mic_channels="1,2,3,4", mono=0, flip=True, offset_deg=10, on_azimuth=turned.append)
    mono = b"".join([chunk async for chunk in mic])
    assert np.array_equal(np.frombuffer(mono, "<i2"), np.frombuffer(interleave(six), "<i2")[0::6])
    assert len(turned) == 1 and abs(turned[0] - (-60 + 10)) < 3


def test_doa_mic_checks_its_settings():
    with pytest.raises(ValueError, match="spacing"):
        DoaMic(None, 2)
    with pytest.raises(ValueError, match="two or more"):
        DoaMic(None, 2, 0.1, mic_channels=[0])
    with pytest.raises(ValueError, match="geometry"):
        DoaMic(None, 2, 0.1, geometry="triangle")
