// Kairos DIY body: what the ring and servos show over time, from the protocol State.
// Pure C++11 like kairos_protocol.h, so it is tested on a computer too.

#ifndef KAIROS_SHOW_H
#define KAIROS_SHOW_H

#include "kairos_protocol.h"

namespace kairos {

struct Rgb {
  uint8_t r, g, b;
};

// The palette every Kairos body uses: off, blue, amber, teal.
static const Rgb CUE_COLORS[4] = {{0, 0, 0}, {0, 38, 153}, {255, 140, 0}, {0, 153, 128}};
static const Rgb REC_COLOR = {200, 0, 0};
static const Rgb GAZE_COLOR = {40, 40, 40};
static const Rgb DARK = {0, 0, 0};
static const float kTwoPi = 6.2831853f;
const uint32_t REMIND_MS = 1800;  // a reminder blinks for this long
const uint32_t BLINK_MS = 300;

struct Layout {
  int pixels;      // LEDs on the ring
  bool clockwise;  // LED numbers run clockwise seen from above
  bool gaze_dot;   // a dim dot toward the speaker while listening
  int rec_pixel;   // the LED that turns red while recording
};

inline Rgb scale(Rgb c, float f) {
  Rgb out = {(uint8_t)(c.r * f), (uint8_t)(c.g * f), (uint8_t)(c.b * f)};
  return out;
}

// The LED that points toward `deg` (0 = ahead, positive = left), with LED 0 facing ahead.
inline int pixel_toward(int deg, const Layout& L) {
  long i = lround(deg * L.pixels / 360.0);
  int idx = (int)(((i % L.pixels) + L.pixels) % L.pixels);
  return L.clockwise ? (L.pixels - idx) % L.pixels : idx;
}

// True during the "off" halves of a reminder's blinking.
inline bool reminding_off(uint32_t now_ms, uint32_t remind_ms) {
  uint32_t since = now_ms - remind_ms;
  return remind_ms != 0 && since < REMIND_MS && (since / BLINK_MS) % 2 == 0;
}

// The colour of LED `i` at `now_ms`; `remind_ms` is when the last REMIND came (0: none).
inline Rgb pixel_color(const State& st, const Layout& L, int i, uint32_t now_ms, uint32_t remind_ms) {
  if (st.recording && i == L.rec_pixel) return REC_COLOR;
  const Rgb base = CUE_COLORS[st.cue];
  switch (st.cue) {
    case CUE_THINKING: {  // a comet that goes round once every 1.2 s
      int step = 1200 / L.pixels > 0 ? 1200 / L.pixels : 1;
      int head = (int)((now_ms / step) % L.pixels);
      int behind = ((head - i) % L.pixels + L.pixels) % L.pixels;
      static const float tail[4] = {1.0f, 0.45f, 0.2f, 0.08f};
      return behind < 4 ? scale(base, tail[behind]) : DARK;
    }
    case CUE_HAND:  // steady; blinks three times when reminded
      return reminding_off(now_ms, remind_ms) ? DARK : base;
    case CUE_SPEAKING:  // breathing, twice a second
      return scale(base, 0.6f + 0.4f * sinf(kTwoPi * (float)(now_ms % 500) / 500.0f));
    default:  // listening: dark, with a dim dot toward whoever is speaking
      if (L.gaze_dot && st.looking && i == pixel_toward(st.look_deg, L)) return GAZE_COLOR;
      return DARK;
  }
}

// Degrees to add to the tilt servo's rest angle, `elapsed_ms` into a nod: dip, then back.
inline float nod_offset(uint32_t elapsed_ms, float depth = 20.0f) {
  if (elapsed_ms < 250) return depth * (float)elapsed_ms / 250.0f;
  if (elapsed_ms < 550) return depth * (1.0f - (float)(elapsed_ms - 250) / 300.0f);
  return 0.0f;
}

// Where the hand flag should be: up while the hand is raised (with a small wave when
// reminded), down otherwise.
inline int hand_target(const State& st, uint32_t now_ms, uint32_t remind_ms, int down, int up) {
  if (st.cue != CUE_HAND) return down;
  return reminding_off(now_ms, remind_ms) ? up - (up - down) / 4 : up;
}

// The pan servo's angle for the gaze: 90 = ahead, within +-limit.
inline int pan_angle(const State& st, bool reversed, int limit) {
  if (!st.looking) return 90;
  int d = st.look_deg;
  if (d > limit) d = limit;
  if (d < -limit) d = -limit;
  return 90 + (reversed ? -d : d);
}

// Move `current` toward `target` by at most `deg_per_s` over `dt_ms`.
inline float approach(float current, float target, float deg_per_s, uint32_t dt_ms) {
  float step = deg_per_s * (float)dt_ms / 1000.0f;
  if (target > current) return current + step > target ? target : current + step;
  return current - step < target ? target : current - step;
}

}  // namespace kairos

#endif  // KAIROS_SHOW_H
