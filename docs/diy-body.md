# A DIY body for about $35

An ESP32, a ring of NeoPixels and two hobby servos make a small body that shows everything Kairos needs to show: a light that says what it is doing, a flag it raises like a hand, a nod, and a dot (or a turn) toward whoever is speaking. Kairos speaks and listens through the laptop next to it. The firmware is in `firmware/esp32-kairos/`; the bridge's `diy` body drives it.

| Kairos | The body |
|---|---|
| listening | ring off (a dim dot points at whoever is speaking) |
| thinking | a blue light circling the ring |
| hand up | ring amber, flag up; blinks and waves when reminded |
| speaking | ring teal, gently pulsing |
| recording | one LED red while the session is recorded |
| nod | the head tilts down and back (or the ring dims for a moment) |
| look at | the optional third servo turns toward the speaker |

A button on the body calls on Kairos; holding it for a second dismisses it.

## Parts

| Part | Rough price |
|---|---|
| ESP32 development board with USB (ESP32-DevKitC or any ESP32, ESP32-S3 or ESP32-C3 board) | $6–10 |
| WS2812B ("NeoPixel") ring, 12 LEDs (16 or 24 work too) | $5–8 |
| 2 micro servos (SG90 or similar): the hand flag and the nod | $6 |
| Optional third servo to turn toward the speaker | $3 |
| Momentary push button | $0.50 |
| 5 V supply for the servos and ring: a 2 A USB adapter or a power bank, plus a USB breakout or cut cable | $5–10 |
| 330 Ω resistor (ring data line) and 1000 µF capacitor (across the ring's power) | $1 |
| Jumper wires and a small breadboard | $5 |
| A body: a small box, a 3D print or cardboard; a stick and paper for the flag | $0–5 |

About $30–45 in all.

## Wiring

Pins are the defaults in `firmware/esp32-kairos/config.h`; change them there.

![Wiring: the ring's DIN through a 330 ohm resistor to GPIO 13; the servos' signals to GPIO 25, 26 and (optional) 27; the button between GPIO 32 and GND; the ring and servos powered from the 5 V supply, with a 1000 microfarad capacitor at the ring; the supply's minus joined to an ESP32 GND pin](images/diy-wiring.svg)

| From | To |
|---|---|
| Ring DIN | 330 Ω resistor, then GPIO 13 |
| Ring 5V and GND | 5 V supply + and − (1000 µF capacitor across them, at the ring) |
| Hand servo signal (orange) | GPIO 25 |
| Tilt (nod) servo signal | GPIO 26 |
| Pan servo signal (optional) | GPIO 27, and set `PAN_PIN 27` |
| Every servo's + (red) and − (brown) | 5 V supply + and − |
| Button | GPIO 32 and GND (the ESP32's internal pull-up is used) |
| 5 V supply − | an ESP32 GND pin (all grounds must be joined) |

Power the servos and ring from the 5 V supply, not from the ESP32's 3.3 V pin: servos draw bursts of current that reset the board. The ESP32 itself can stay on the laptop's USB cable. The ring's 3.3 V data line usually works at 5 V over short wires; if the LEDs flicker, keep the data wire short or add a 74AHCT125 level shifter.

Mount the ring lying flat on top with LED 0 facing the room (or upright, as a face). If the dot toward the speaker moves the wrong way, set `RING_CLOCKWISE true`. Fix the flag to the hand servo's horn so that `HAND_DOWN_DEG` (10) is down and `HAND_UP_DEG` (170) is up; put the head on the tilt servo; set `TILT_DIRECTION -1` if it nods up.

## Flashing

With the Arduino IDE: install the ESP32 boards (Boards Manager, "esp32 by Espressif Systems"), install the "Adafruit NeoPixel" library, open `firmware/esp32-kairos/esp32-kairos.ino`, edit `config.h`, choose your board (e.g. "ESP32 Dev Module") and upload.

With arduino-cli:

```
arduino-cli core update-index && arduino-cli core install esp32:esp32
arduino-cli lib install "Adafruit NeoPixel"
arduino-cli compile --fqbn esp32:esp32:esp32 firmware/esp32-kairos
arduino-cli upload -p /dev/ttyUSB0 --fqbn esp32:esp32:esp32 firmware/esp32-kairos
```

The sketch builds with the ESP32 Arduino core 2.0.x and 3.x/4.x (it drives the servos with the chip's LEDC peripheral, so no servo library is needed). Use `esp32:esp32:esp32s3` or `esp32:esp32:esp32c3` for those boards.

To check the build, run `kairos-check --body diy --opt serial=/dev/ttyUSB0`: it shows each cue, waves the flag, nods, turns, lights the recording dot and waits for the button, and asks after each step whether you saw it ([adapters.md](adapters.md#checking-a-body-without-a-brain)). By hand, open a serial monitor at 115200 baud, end lines with a newline, and type `CUE hand`, `NOD`, `LOOK 40`, `REC 1`, `STATE`. Each command answers `OK`.

## Running

Over USB:

```
python -m kairos_bridge --body diy --opt serial=/dev/ttyUSB0
```

On macOS the port looks like `/dev/cu.usbserial-0001`; on Windows it is `COM3` or similar, and needs `pip install "kairos-bridge[diy]"` (pyserial). Opening the port restarts most ESP32 boards; the bridge waits for it.

Over Wi-Fi: set `WIFI_SSID` and `WIFI_PASSWORD` in `config.h` and flash. The serial monitor prints `# wifi 192.168.1.57 port 7777`. Then:

```
python -m kairos_bridge --body diy --host 192.168.1.57
```

(`--host kairos.local` works on networks with mDNS.) The body accepts one connection at a time; a new one replaces the old.

Kairos speaks with the laptop's voice and hears with the laptop's microphone. Add `--opt output_device=...` to speak through another sound device, or `--look-at doa` with a microphone array to make the body turn toward whoever is speaking (see rooms.md).

Without hardware, the simulator answers exactly like the firmware:

```
python -m kairos_bridge.diy_sim --tcp 7777      # press Enter in it to press the button
python -m kairos_bridge --body diy --host 127.0.0.1
```

`python -m kairos_bridge.diy_sim --pty` prints a serial device path to use with `--opt serial=...` instead.

## The protocol

Plain text lines, one command each, any case. Every command gets one reply, in order.

| Command | Reply |
|---|---|
| `HELLO` | `OK KAIROS 1` (protocol version) |
| `CUE listening\|thinking\|hand\|speaking` | `OK` |
| `REMIND` | `OK` (blink and wave: the hand has been up a while) |
| `NOD` | `OK` |
| `LOOK <degrees>` / `LOOK REST` | `OK` (0 ahead, positive to the robot's left) |
| `REC 0\|1` | `OK` |
| `BRIGHT <0-255>` | `OK` |
| `STATE` | `OK cue=hand rec=0 look=-20 bright=80` |
| anything else | `ERR unknown command`, `ERR bad argument` or `ERR line too long` (over 64 characters) |

The body also sends `EVT ready` when it starts, `EVT button` and `EVT button long` from its button. Lines starting with `#` are comments.

The parser and the display logic are plain C++ in `kairos_protocol.h` and `kairos_show.h`; `firmware/esp32-kairos/test/protocol_test.cpp` checks them on a computer (`g++ -std=c++11 protocol_test.cpp && ./a.out protocol_vectors.txt`), and the bridge's tests run the simulator through the same `protocol_vectors.txt`.
