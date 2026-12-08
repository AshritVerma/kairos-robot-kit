// Kairos DIY body for an ESP32.
//
// A NeoPixel ring shows Kairos's cues (off = listening, blue = thinking, amber = hand
// up, teal = speaking) and a red dot while the session is recorded; hobby servos
// raise a flag like a hand, nod, and (optionally) turn toward whoever is speaking;
// a button calls on Kairos. The bridge drives it with the line protocol in
// kairos_protocol.h, over USB serial and, if Wi-Fi is set in config.h, over TCP.
//
// Board: any ESP32 with the Arduino core (2.x or newer). Library: Adafruit NeoPixel.
// Build, wiring and flashing: docs/diy-body.md.

#include <Adafruit_NeoPixel.h>
#include <ESPmDNS.h>
#include <WiFi.h>

#include "config.h"
#include "kairos_protocol.h"
#include "kairos_show.h"

#ifndef ESP_ARDUINO_VERSION_MAJOR
#define ESP_ARDUINO_VERSION_MAJOR 1
#endif

using namespace kairos;

static const Layout LAYOUT = {RING_PIXELS, RING_CLOCKWISE, GAZE_DOT, REC_PIXEL};
static const int SERVO_HZ = 50;
static const int SERVO_BITS = 14;
static const uint32_t LONG_PRESS_MS = 800;
static const uint32_t DEBOUNCE_MS = 30;

Adafruit_NeoPixel ring(RING_PIXELS, RING_PIN, NEO_GRB + NEO_KHZ800);
State state;
LineReader serial_lines;
LineReader tcp_lines;
WiFiServer server(TCP_PORT);
WiFiClient client;
bool server_started = false;

uint32_t remind_ms = 0, nod_ms = 0, last_frame = 0;
uint32_t seen_nods = 0, seen_reminds = 0;
float hand_deg = HAND_DOWN_DEG, pan_deg = 90;

// ── Servos: 50 Hz pulses from the LEDC peripheral, no extra library ─────

void servo_attach(int pin, int channel) {
  if (pin < 0) return;
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  (void)channel;
  ledcAttach(pin, SERVO_HZ, SERVO_BITS);
#else
  ledcSetup(channel, SERVO_HZ, SERVO_BITS);
  ledcAttachPin(pin, channel);
#endif
}

void servo_write(int pin, int channel, float deg) {
  if (pin < 0) return;
  if (deg < 0) deg = 0;
  if (deg > 180) deg = 180;
  float us = SERVO_MIN_US + (SERVO_MAX_US - SERVO_MIN_US) * deg / 180.0f;
  uint32_t duty = (uint32_t)(us / 20000.0f * ((1 << SERVO_BITS) - 1));
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  (void)channel;
  ledcWrite(pin, duty);
#else
  ledcWrite(channel, duty);
#endif
}

// ── Lines in and out ────────────────────────────────────────────────────

void send_line(Print& out, const char* text) {
  out.print(text);
  out.print('\n');
}

void broadcast(const char* text) {
  send_line(Serial, text);
  if (client && client.connected()) send_line(client, text);
}

void read_commands(Stream& in, LineReader& lines, Print& out) {
  char reply[96];
  while (in.available() > 0) {
    char c = (char)in.read();
    if (lines.feed(c) && handle_line(lines.line(), lines.overflowed(), state, reply, sizeof(reply))) {
      send_line(out, reply);
    }
  }
}

void serve_wifi() {
  if (strlen(WIFI_SSID) == 0) return;
  if (!server_started && WiFi.status() == WL_CONNECTED) {
    server.begin();
    server_started = true;
    if (MDNS.begin(HOSTNAME)) MDNS.addService("kairos", "tcp", TCP_PORT);
    Serial.print("# wifi ");
    Serial.print(WiFi.localIP());
    Serial.print(" port ");
    Serial.println(TCP_PORT);
  }
  if (!server_started) return;
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  WiFiClient incoming = server.accept();
#else
  WiFiClient incoming = server.available();
#endif
  if (incoming) {  // the newest connection wins
    if (client) client.stop();
    client = incoming;
    tcp_lines = LineReader();
    send_line(client, "EVT ready");
  }
  if (client && client.connected()) read_commands(client, tcp_lines, client);
}

// ── The button: press to call on Kairos, hold to dismiss ────────────────

void poll_button(uint32_t now) {
  static bool raw_prev = false, stable = false, long_sent = false;
  static uint32_t raw_since = 0, pressed_at = 0;
  if (BUTTON_PIN < 0) return;
  bool raw = digitalRead(BUTTON_PIN) == LOW;
  if (raw != raw_prev) {
    raw_prev = raw;
    raw_since = now;
  }
  if (raw != stable && now - raw_since >= DEBOUNCE_MS) {
    stable = raw;
    if (stable) {
      pressed_at = now;
      long_sent = false;
    } else if (!long_sent) {
      broadcast("EVT button");
    }
  }
  if (stable && !long_sent && now - pressed_at >= LONG_PRESS_MS) {
    long_sent = true;
    broadcast("EVT button long");
  }
}

// ── Showing the state ───────────────────────────────────────────────────

void show(uint32_t now) {
  if (now - last_frame < 20) return;  // 50 frames a second
  uint32_t dt = now - last_frame;
  last_frame = now;
  if (state.nods != seen_nods) {
    seen_nods = state.nods;
    nod_ms = now ? now : 1;
  }
  if (state.reminds != seen_reminds) {
    seen_reminds = state.reminds;
    remind_ms = now ? now : 1;
  }
  bool nodding = nod_ms != 0 && now - nod_ms < 550;
  // Without a tilt servo, a nod is a short dip of the ring's brightness.
  ring.setBrightness(TILT_PIN < 0 && nodding ? state.brightness / 3 : state.brightness);
  for (int i = 0; i < RING_PIXELS; i++) {
    Rgb c = pixel_color(state, LAYOUT, i, now, remind_ms);
    ring.setPixelColor(i, c.r, c.g, c.b);
  }
  ring.show();
  hand_deg = approach(hand_deg, hand_target(state, now, remind_ms, HAND_DOWN_DEG, HAND_UP_DEG), HAND_SPEED, dt);
  servo_write(HAND_PIN, 0, hand_deg);
  servo_write(TILT_PIN, 1, TILT_REST_DEG + (nodding ? TILT_DIRECTION * nod_offset(now - nod_ms) : 0.0f));
  pan_deg = approach(pan_deg, pan_angle(state, PAN_REVERSED, PAN_LIMIT_DEG), PAN_SPEED, dt);
  servo_write(PAN_PIN, 2, pan_deg);
}

void setup() {
  Serial.begin(BAUD);
  ring.begin();
  ring.setBrightness(state.brightness);
  ring.show();
  servo_attach(HAND_PIN, 0);
  servo_attach(TILT_PIN, 1);
  servo_attach(PAN_PIN, 2);
  if (BUTTON_PIN >= 0) pinMode(BUTTON_PIN, INPUT_PULLUP);
  if (strlen(WIFI_SSID) > 0) {
    WiFi.mode(WIFI_STA);
    WiFi.setHostname(HOSTNAME);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
  send_line(Serial, "EVT ready");
}

void loop() {
  uint32_t now = millis();
  read_commands(Serial, serial_lines, Serial);
  serve_wifi();
  poll_button(now);
  show(now);
}
