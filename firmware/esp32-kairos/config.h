// Settings for your build of the Kairos DIY body. Pins are ESP32 GPIO numbers;
// -1 leaves a part out. See docs/diy-body.md for the wiring.

#ifndef KAIROS_CONFIG_H
#define KAIROS_CONFIG_H

// NeoPixel (WS2812) ring, lying flat with LED 0 facing the room.
#define RING_PIN 13
#define RING_PIXELS 12
#define RING_CLOCKWISE false  // true if LED numbers run clockwise seen from above
#define GAZE_DOT true         // a dim dot toward whoever is speaking
#define REC_PIXEL 0           // turns red while the session is recorded

// Hobby servos (SG90 or similar).
#define HAND_PIN 25  // the flag Kairos raises like a hand
#define HAND_DOWN_DEG 10
#define HAND_UP_DEG 170
#define HAND_SPEED 240  // degrees per second

#define TILT_PIN 26  // nods; -1 to nod with the ring instead
#define TILT_REST_DEG 90
#define TILT_DIRECTION 1  // -1 if it nods up instead of down

#define PAN_PIN -1  // optional: turns toward whoever is speaking
#define PAN_REVERSED false
#define PAN_LIMIT_DEG 80
#define PAN_SPEED 120

#define SERVO_MIN_US 500  // pulse width at 0 and 180 degrees
#define SERVO_MAX_US 2500

// A push button to GND: press to call on Kairos, hold for a second to dismiss it.
#define BUTTON_PIN 32

// USB serial, and Wi-Fi (leave WIFI_SSID empty for USB only).
#define BAUD 115200
#define WIFI_SSID ""
#define WIFI_PASSWORD ""
#define TCP_PORT 7777
#define HOSTNAME "kairos"  // reachable as kairos.local on most networks

#endif  // KAIROS_CONFIG_H
