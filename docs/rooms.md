# Rooms: several robots, people on a video call, and looking at whoever speaks

## Several bodies at once

```
python -m kairos_bridge --multi jibo,diy --opt jibo.host=192.168.1.42 --opt diy.serial=/dev/ttyUSB0
```

The first body listed speaks; every body shows the cues, nods, shows the recording light and turns toward the speaker. The bridge hears through the speaking body's microphone, or the first body that has one, or the laptop's. `--opt KEY=VALUE` applies to every body that takes that option; `--opt KIND.KEY=VALUE` to one of them. The brain sees one body named `jibo+diy`.

In code:

```python
from kairos_bridge.rooms import MultiBody
body = MultiBody([JiboBody(host="192.168.1.42"), DiyBody(serial="/dev/ttyUSB0")], voice=0)
```

A body that fails a gesture is logged and the others carry on. Every body gets the same direction to look at, measured at the microphone, so keep the robots close to it.

## People on a video call

Kairos hears one microphone stream. For a hybrid seminar, route the call's audio into a virtual input device and mix it with the room's microphone:

```
python -m kairos_bridge --body jibo --host 192.168.1.42 --mix-mic "BlackHole 2ch"
```

`--mix-mic` can be given more than once; each input is resampled to the bridge's rate and added (`--opt mix.gains=1,0.7` sets each input's loudness, room first). The room's microphone keeps the time; an input that stops is treated as silence. `python -m kairos_bridge --list-devices` shows the device names.

Remote participants usually hear Kairos the way they hear everyone else in the room: through the meeting app's microphone. When Kairos has no robot and the meeting app should get Kairos's voice directly (everyone is remote, or the laptop is the only body), play Kairos into a second virtual device and pick that device as the meeting app's microphone:

```
python -m kairos_bridge --body laptop --opt output_device="BlackHole 16ch" --mix-mic "BlackHole 2ch"
```

`output_device` works for the laptop body and for the bodies that speak through the laptop (`diy`, `reachy-mini` with `speaker=laptop`), in the system voice and in Kairos's synthesized voice. Use different virtual devices for the two directions, or Kairos hears itself.

### macOS: BlackHole

1. Install BlackHole 2ch and BlackHole 16ch (free virtual audio drivers).
2. Call to Kairos: in Audio MIDI Setup create a Multi-Output Device with your speakers and BlackHole 2ch, and choose it as the meeting app's speaker. The room still hears the call; Kairos hears it with `--mix-mic "BlackHole 2ch"`.
3. Kairos to the call (only if needed, see above): choose BlackHole 16ch as the meeting app's microphone and run with `--opt output_device="BlackHole 16ch"`. To hear Kairos in the room too, make a second Multi-Output Device (speakers and BlackHole 16ch) and pass its name instead.

### Windows: VB-Cable

1. Install VB-CABLE (free). Call to Kairos: make "CABLE Input" the meeting app's speaker. To keep hearing the call in the room, open Sound settings, Recording, CABLE Output, Properties, Listen, and tick "Listen to this device" with your speakers. Run with `--mix-mic "CABLE Output"`.
2. Kairos to the call needs a second virtual cable (VB-Audio's A+B cables, or VoiceMeeter): play into it with `--opt output_device="CABLE-A Input"` and pick its output as the meeting app's microphone.

### Linux: PulseAudio or PipeWire

Make null sinks and let PulseAudio do the routing; its environment variables pick a process's default devices.

```
pactl load-module module-null-sink sink_name=call_audio            # the meeting app plays here
pactl load-module module-loopback source=call_audio.monitor         # ...and the room still hears it
pactl load-module module-null-sink sink_name=kairos_ears            # what Kairos hears:
pactl load-module module-loopback source=call_audio.monitor sink=kairos_ears
pactl load-module module-loopback sink=kairos_ears                  # plus the room's microphone (the default source)
PULSE_SOURCE=kairos_ears.monitor python -m kairos_bridge --body laptop
```

Choose `call_audio` as the meeting app's speaker (in its settings or with pavucontrol). For Kairos's voice in the call, add `pactl load-module module-null-sink sink_name=kairos_voice`, start the bridge with `PULSE_SINK=kairos_voice` as well, and choose "Monitor of kairos_voice" as the meeting app's microphone. If `--list-devices` lists PulseAudio's devices by name, `--mix-mic` and `output_device` work as on the other systems.

## Looking at whoever speaks

With a microphone that records two or more channels from microphones a known distance apart, the bridge estimates where a voice comes from and turns the body toward it:

```
python -m kairos_bridge --body misty --host 192.168.1.20 --look-at doa --mic-device "USB Audio" --mic-channels 2 --mic-spacing 0.12
```

What to use: a stereo USB microphone with two capsules apart, or a USB microphone array (a row, or a ring of four or six). The channels must come from one device: two separate microphones have separate clocks. Put it next to the robot, facing the room as the robot does.

- `--mic-spacing`: the distance between neighbouring microphones in meters. Measure it; the angles scale with it.
- `--mic-geometry linear` (default): a row across the robot's front, channel 0 at the robot's left end (the left channel of a stereo microphone). A row can't tell front from back, so it reports -90 to 90 degrees and assumes people sit in front.
- `--mic-geometry circular`: a ring, `--mic-spacing` between neighbours; channel 0 straight ahead and the rest counter-clockwise seen from above. It covers all around.
- Arrays that add processed or playback channels: `--mic-channels 6 --opt doa.mic_channels=1,2,3,4 --opt doa.mono=0` uses channels 1 to 4 for direction and sends channel 0 to the brain.

Check it by talking from the robot's left: it should turn left. If it turns the wrong way, add `--opt doa.flip=1`; if a ring is rotated, set `--opt doa.first_deg=45` (where channel 0 points) or `--opt doa.offset_deg=...`.

How it behaves: every 32 ms it estimates a direction from the last 64 ms (GCC-PHAT over every pair of microphones), but only while the sound is clearly above the room's noise floor and comes from one direction. It turns when most estimates of the last 0.6 s agree, ignores moves under 15 degrees, turns at most once a second, and holds still while Kairos itself is talking. Settings (all `--opt doa.NAME=VALUE`):

| Setting | Default | Meaning |
|---|---|---|
| `min_interval_s` | 1.0 | least time between turns |
| `hysteresis_deg` | 15 | smaller changes of direction are ignored |
| `window_s`, `min_votes`, `agree_deg` | 0.6, 5, 12 | how many recent estimates must agree, and how closely |
| `margin_db`, `min_level_db` | 8, -50 | how far above the noise floor (and above what level) counts as someone speaking |
| `min_confidence` | 0.2 | how clearly one direction must stand out (0 to 1); raise it in an echoey room |
| `rest_after_s` | off | after this much silence, look straight ahead again |
| `fmin`, `fmax` | 300, 4000 | the frequencies used, in Hz |

It has been tested with simulated arrays and voices (with noise), not yet in a real room; echoey rooms may need a higher `min_confidence` or `min_interval_s`.

What each body does with a direction: Jibo turns his head (his `lookat` tool), Misty turns its head (up to 81 degrees either way), Furhat attends a point in that direction (and its closest user at rest), Reachy Mini points its head and turns its body if needed, NAO and Pepper turn the head (up to 100 degrees; switch their own sound tracking off with `--opt awareness=0`), the DIY body turns its pan servo and lights an LED on that side, the laptop prints it, and the ROS 2 body publishes it on `look_at`. In code, `DoaMic(source, channels, spacing_m, on_azimuth=body.look_at)` in `kairos_bridge.doa` wraps any multi-channel stream.

Robots that track faces with a camera (Furhat's attention to users, Reachy Mini's head tracking) can do this on their own; leave `--look-at` off for them if you prefer that.
