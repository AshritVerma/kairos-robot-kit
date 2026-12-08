// Kairos DIY body: the line protocol between the bridge and the ESP32.
//
// Pure C++11 without Arduino code, so it compiles and is tested on a computer too
// (test/protocol_test.cpp). The bridge's simulator (bridge/kairos_bridge/diy_sim.py)
// follows the same rules, checked against the same vectors (test/protocol_vectors.txt).
//
// One command per line, any case, words separated by spaces or tabs; every
// command gets one reply line, in order:
//   HELLO                                   OK KAIROS 1
//   CUE listening|thinking|hand|speaking    OK
//   REMIND                                  OK   (blink the hand: it has been up a while)
//   NOD                                     OK
//   LOOK <degrees>|REST                     OK   (0 = ahead, positive = the robot's left)
//   REC 0|1                                 OK   (red dot while the session is recorded)
//   BRIGHT <0-255>                          OK
//   STATE                                   OK cue=hand rec=0 look=-20 bright=80
//   anything else                           ERR unknown command | ERR bad argument | ERR line too long
// The body also sends "EVT ready" when it starts and "EVT button" / "EVT button long"
// when its button is pressed. Lines starting with # are comments.

#ifndef KAIROS_PROTOCOL_H
#define KAIROS_PROTOCOL_H

#include <ctype.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

namespace kairos {

const int PROTOCOL_VERSION = 1;
const int MAX_LINE = 64;  // characters, not counting the newline
const int DEFAULT_BRIGHTNESS = 80;

enum Cue { CUE_LISTENING = 0, CUE_THINKING = 1, CUE_HAND = 2, CUE_SPEAKING = 3 };
static const char* const CUE_NAMES[] = {"listening", "thinking", "hand", "speaking"};

struct State {
  Cue cue;
  bool recording;
  bool looking;      // false: at rest
  int look_deg;      // -179..180, positive = the robot's left
  int brightness;    // 0..255
  uint32_t nods;     // counts NOD commands; the sketch nods when it changes
  uint32_t reminds;  // counts REMIND commands
  State() : cue(CUE_LISTENING), recording(false), looking(false), look_deg(0),
            brightness(DEFAULT_BRIGHTNESS), nods(0), reminds(0) {}
};

// Collects bytes into lines. feed() returns true when a line is complete; read it
// with line() before feeding more. Carriage returns are ignored.
class LineReader {
 public:
  LineReader() : len_(0), overflow_(false), line_overflowed_(false) { buf_[0] = '\0'; }
  bool feed(char c) {
    if (c == '\r') return false;
    if (c == '\n') {
      buf_[len_] = '\0';
      line_overflowed_ = overflow_;
      len_ = 0;
      overflow_ = false;
      return true;
    }
    if (len_ < MAX_LINE) {
      buf_[len_++] = c;
    } else {
      overflow_ = true;
    }
    return false;
  }
  const char* line() const { return buf_; }
  bool overflowed() const { return line_overflowed_; }

 private:
  char buf_[MAX_LINE + 1];
  int len_;
  bool overflow_;
  bool line_overflowed_;
};

// Wrap to (-180, 180] and round half away from zero.
inline int wrap_round(double degrees) {
  double w = fmod(degrees + 180.0, 360.0);
  if (w < 0) w += 360.0;
  w -= 180.0;
  long r = lround(w);
  return r == -180 ? 180 : (int)r;
}

// A plain decimal number: optional sign, digits with an optional point, optional exponent.
inline bool is_number(const char* s) {
  if (*s == '+' || *s == '-') s++;
  bool digits = false;
  while (isdigit((unsigned char)*s)) { s++; digits = true; }
  if (*s == '.') {
    s++;
    while (isdigit((unsigned char)*s)) { s++; digits = true; }
  }
  if (!digits) return false;
  if (*s == 'e' || *s == 'E') {
    s++;
    if (*s == '+' || *s == '-') s++;
    if (!isdigit((unsigned char)*s)) return false;
    while (isdigit((unsigned char)*s)) s++;
  }
  return *s == '\0';
}

inline bool is_digits(const char* s) {
  if (!*s) return false;
  for (; *s; s++) {
    if (!isdigit((unsigned char)*s)) return false;
  }
  return true;
}

// Handle one line (without its newline). Writes the reply into `reply` and returns
// true, or returns false for a blank line (no reply).
inline bool handle_line(const char* line, bool overflowed, State& st, char* reply, size_t size) {
  if (overflowed) {
    snprintf(reply, size, "ERR line too long");
    return true;
  }
  char buf[MAX_LINE + 1];
  strncpy(buf, line, MAX_LINE);
  buf[MAX_LINE] = '\0';
  for (char* p = buf; *p; p++) {
    if (*p >= 'A' && *p <= 'Z') *p = (char)(*p - 'A' + 'a');
  }
  const char* tok[3];
  int n = 0;
  char* save = 0;
  for (char* t = strtok_r(buf, " \t", &save); t; t = strtok_r(0, " \t", &save)) {
    if (n < 3) tok[n] = t;
    n++;
  }
  if (n == 0) return false;
  const char* cmd = tok[0];
  const char* bad = "ERR bad argument";

  if (!strcmp(cmd, "hello")) {
    if (n != 1) snprintf(reply, size, "%s", bad);
    else snprintf(reply, size, "OK KAIROS %d", PROTOCOL_VERSION);
    return true;
  }
  if (!strcmp(cmd, "state")) {
    if (n != 1) {
      snprintf(reply, size, "%s", bad);
    } else if (st.looking) {
      snprintf(reply, size, "OK cue=%s rec=%d look=%d bright=%d", CUE_NAMES[st.cue], st.recording ? 1 : 0,
               st.look_deg, st.brightness);
    } else {
      snprintf(reply, size, "OK cue=%s rec=%d look=rest bright=%d", CUE_NAMES[st.cue], st.recording ? 1 : 0,
               st.brightness);
    }
    return true;
  }
  if (!strcmp(cmd, "remind") || !strcmp(cmd, "nod")) {
    if (n != 1) {
      snprintf(reply, size, "%s", bad);
      return true;
    }
    if (cmd[0] == 'n') st.nods++;
    else st.reminds++;
    snprintf(reply, size, "OK");
    return true;
  }
  bool known = !strcmp(cmd, "cue") || !strcmp(cmd, "look") || !strcmp(cmd, "rec") || !strcmp(cmd, "bright");
  if (!known) {
    snprintf(reply, size, "ERR unknown command");
    return true;
  }
  if (n != 2) {
    snprintf(reply, size, "%s", bad);
    return true;
  }
  const char* arg = tok[1];
  if (!strcmp(cmd, "cue")) {
    int found = -1;
    for (int i = 0; i < 4; i++) {
      if (!strcmp(arg, CUE_NAMES[i])) found = i;
    }
    if (found < 0) {
      snprintf(reply, size, "%s", bad);
      return true;
    }
    st.cue = (Cue)found;
  } else if (!strcmp(cmd, "look")) {
    if (!strcmp(arg, "rest")) {
      st.looking = false;
    } else if (is_number(arg)) {
      double deg = strtod(arg, 0);
      if (!isfinite(deg)) {
        snprintf(reply, size, "%s", bad);
        return true;
      }
      st.looking = true;
      st.look_deg = wrap_round(deg);
    } else {
      snprintf(reply, size, "%s", bad);
      return true;
    }
  } else if (!strcmp(cmd, "rec")) {
    if (strcmp(arg, "0") && strcmp(arg, "1")) {
      snprintf(reply, size, "%s", bad);
      return true;
    }
    st.recording = arg[0] == '1';
  } else {  // bright
    if (!is_digits(arg) || strlen(arg) > 3 || atoi(arg) > 255) {
      snprintf(reply, size, "%s", bad);
      return true;
    }
    st.brightness = atoi(arg);
  }
  snprintf(reply, size, "OK");
  return true;
}

}  // namespace kairos

#endif  // KAIROS_PROTOCOL_H
