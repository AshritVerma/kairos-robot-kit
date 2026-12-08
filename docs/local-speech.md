# Speech recognition, voices and text-to-speech on the bridge

By default the bridge streams the microphone to the brain, which sends it to a speech-to-text service (AssemblyAI). Three options move work onto the bridge's own computer.

## Local speech recognition: `--asr whisper`

```
pip install -e "bridge[whisper]"            # faster-whisper and numpy
python -m kairos_bridge --body laptop --asr whisper
```

The bridge finds stretches of speech in the microphone, turns each into text with Whisper, and sends the text to the brain as `utterance` messages. The session starts with `"asr":"client"`, so the brain opens no speech-recognition stream and needs no AssemblyAI key, and no audio leaves the computer: the brain gets text only. A segment's audio is held in memory until it has been transcribed, then dropped.

- **Models.** `--whisper-model` takes a size (`tiny.en`, `base.en`, `small.en`, `medium.en`, or `base`, `small`... for other languages) or the folder of a converted model. The default is `base.en`, or `base` with `--language` other than English. The model downloads from Hugging Face the first time (about 75 MB for tiny.en, 145 MB for base.en). To run offline, download it beforehand, `python -c "from faster_whisper import download_model; print(download_model('base.en'))"`, and pass the printed folder. `KAIROS_WHISPER_MODEL` sets the default.
- **Speed.** On a 2-core test machine, a 3-second line took 0.2 s with tiny.en and 0.8 s with base.en. A line reaches the brain about 0.6 s after its speaker stops (the pause that ends a segment), plus that time. Turns longer than 20 s are cut into pieces.
- **Finding speech.** The default detector compares each 30 ms frame with the room's background level, which it keeps learning; a steady sound such as a fan becomes background within 1.5 s. In a noisy room, `--vad webrtc` uses WebRTC's detector instead (`pip install -e "bridge[webrtcvad]"`).
- **Language.** `--language es` tells Whisper the language (and the brain, through `condition`).
- **Kairos doesn't hear itself:** while the body talks, the bridge listens to silence, as it does when streaming.

Another engine is one method:

```python
from kairos_bridge import Bridge
from kairos_bridge.asr import Recognizer

class MyRecognizer(Recognizer):
    name = "my-engine"
    def load(self):                     # optional; runs once, off the event loop
        self.engine = load_my_engine()
    def transcribe(self, pcm, rate):    # one segment: 16-bit mono PCM at `rate` (16 kHz)
        return self.engine.text(pcm)    # "" if nothing was said

Bridge(body, url, recognizer=MyRecognizer())
```

## Telling voices apart: `--track-voices`

```
pip install -e "bridge[voices]"             # numpy
python -m kairos_bridge --body laptop --track-voices
```

The bridge labels each speech segment "Voice 1", "Voice 2", ... by its sound and tells the brain who is speaking (`set_speaker`) whenever the voice changes, so the transcript says which anonymous voice said what, and `--balance` can favour quieter voices. Nobody is identified, and no audio is kept: every 30 ms frame becomes a few numbers (its mel cepstrum and pitch) as it arrives, and a voice is only the average of those numbers.

- A segment gets a label about a second into it, so the label reaches the brain before the transcript line does, and again at the end, which can correct the first guess. A sound under a second long never starts a new voice.
- With `--asr whisper` every `utterance` also carries the voice that said it.
- `--voice-threshold` (default 1.3) sets how different two voices must sound to get different labels: lower splits voices more readily, higher merges them. On test recordings the same voice measured 0.5 to 0.9 apart, different voices 1.9 or more.
- It is a rough estimate: two people with similar voices may share a label, and one person heard near and far from the microphone may get two. It works best with one microphone in the middle of the table.

## Text-to-speech on the laptop: `--tts`

| Engine | |
|---|---|
| `--tts system` | The default: the computer's own voice (`say` on macOS, spd-say, espeak-ng or espeak on Linux, SAPI on Windows). `--tts-voice` picks a voice by name; `--language` picks one for the language where the command allows it. |
| `--tts piper --tts-voice voice.onnx` | Piper, a fast local neural voice (`pip install -e "bridge[piper]"`). Get a voice with `python -m piper.download_voices en_US-lessac-medium`, which writes the `.onnx` file and its `.onnx.json`. Audio plays as Piper makes it (sounddevice, or aplay, paplay, ffplay or afplay). |
| `--tts print` | No sound: prints each line and waits about as long as saying it would take. |

An engine is a class with `say(text, on_start)` and `stop()` (see `kairos_bridge/tts.py`); give it to the laptop body with `LaptopBody(tts=MyEngine())`.

## Tests

None needs a model or a key. `tests/test_listening.py` (resampling, segmenting), `tests/test_voices.py` (synthetic voices with distinct spectra are labelled consistently, labels go out only on changes, no audio is kept), `tests/test_asr.py` (the recognition pipeline with a deterministic fake recognizer, the Whisper adapter with a stand-in model), `tests/test_tts.py` (system commands, Piper with a stand-in program) and `tests/test_bridge_features.py` (all of it through the bridge against the stand-in brain). If ffmpeg has the flite filter, some tests also use its synthetic speech. With `KAIROS_TEST_WHISPER_MODEL=tiny.en` (or a model folder) a test transcribes real synthetic speech with Whisper; with `KAIROS_TEST_PIPER_MODEL=voice.onnx` and `piper` installed a test runs Piper.
