// Host tests for the DIY body's protocol and display logic (no Arduino needed):
//
//   g++ -std=c++11 -Wall -Wextra -o protocol_test protocol_test.cpp && ./protocol_test protocol_vectors.txt
//
// bridge/tests/test_diy.py builds and runs this when g++ is installed.

#include <cstdio>
#include <fstream>
#include <string>

#include "../kairos_protocol.h"
#include "../kairos_show.h"

using namespace kairos;

static int failures = 0;
#define CHECK(cond)                                                     \
  do {                                                                  \
    if (!(cond)) {                                                      \
      std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);       \
      failures++;                                                       \
    }                                                                   \
  } while (0)

static std::string reply_to(const char* line, State& st) {
  char reply[128];
  return handle_line(line, false, st, reply, sizeof(reply)) ? std::string(reply) : std::string();
}

static int run_vectors(const char* path) {
  std::ifstream in(path);
  if (!in) {
    std::printf("can't open %s\n", path);
    failures++;
    return 0;
  }
  State st;
  std::string line;
  int count = 0;
  while (std::getline(in, line)) {
    if (line.empty() || line[0] == '#') continue;
    size_t sep = line.find(" => ");
    if (sep == std::string::npos) {
      std::printf("FAIL bad vector line: %s\n", line.c_str());
      failures++;
      continue;
    }
    std::string input = line.substr(0, sep), want = line.substr(sep + 4);
    std::string got = reply_to(input.c_str(), st);
    if (got != want) {
      std::printf("FAIL vector '%s': got '%s', want '%s'\n", input.c_str(), got.c_str(), want.c_str());
      failures++;
    }
    count++;
  }
  return count;
}

static void test_line_reader() {
  LineReader r;
  const char* text = "CUE hand\r\nNOD\n";
  std::string lines;
  for (const char* p = text; *p; p++) {
    if (r.feed(*p)) lines += std::string(r.line()) + "|";
  }
  CHECK(lines == "CUE hand|NOD|");
  for (int i = 0; i < MAX_LINE + 10; i++) r.feed('x');
  CHECK(r.feed('\n'));
  CHECK(r.overflowed());
  State st;
  char reply[64];
  CHECK(handle_line(r.line(), r.overflowed(), st, reply, sizeof(reply)));
  CHECK(std::string(reply) == "ERR line too long");
  for (const char* p = "HELLO\n"; *p; p++) {
    if (r.feed(*p)) CHECK(!r.overflowed() && std::string(r.line()) == "HELLO");
  }
  std::string exact(MAX_LINE, 'y');  // exactly MAX_LINE characters still fits
  for (size_t i = 0; i < exact.size(); i++) r.feed(exact[i]);
  CHECK(r.feed('\n') && !r.overflowed());
  CHECK(!handle_line("   \t ", false, st, reply, sizeof(reply)));  // a blank line gets no reply
}

static void test_show() {
  Layout L = {12, false, true, 0};
  State st;
  st.cue = CUE_HAND;
  for (int i = 0; i < 12; i++) {
    Rgb c = pixel_color(st, L, i, 5000, 0);
    CHECK(c.r == 255 && c.g == 140 && c.b == 0);
  }
  CHECK(pixel_color(st, L, 3, 1000, 1000).r == 0);    // a reminder starts with the light off
  CHECK(pixel_color(st, L, 3, 1350, 1000).r == 255);  // ... then on
  CHECK(pixel_color(st, L, 3, 3000, 1000).r == 255);  // and it stops blinking
  st.recording = true;
  CHECK(pixel_color(st, L, 0, 5000, 0).r == 200 && pixel_color(st, L, 0, 5000, 0).g == 0);
  st.recording = false;

  st.cue = CUE_THINKING;
  int lit = 0, brightest = 0;
  for (int i = 0; i < 12; i++) {
    Rgb c = pixel_color(st, L, i, 700, 0);
    if (c.b > 0) lit++;
    if (c.b == 153) brightest++;
  }
  CHECK(lit == 4 && brightest == 1);  // a comet head and a three-LED tail

  st.cue = CUE_LISTENING;
  CHECK(pixel_color(st, L, 0, 0, 0).r == 0);
  st.looking = true;
  st.look_deg = 90;  // to the left: a quarter of the way round, counter-clockwise
  CHECK(pixel_toward(90, L) == 3);
  CHECK(pixel_color(st, L, 3, 0, 0).r == 40);
  CHECK(pixel_color(st, L, 2, 0, 0).r == 0);
  CHECK(pixel_toward(-30, L) == 11);
  Layout cw = {12, true, true, 0};
  CHECK(pixel_toward(90, cw) == 9);
  CHECK(pixel_toward(0, cw) == 0);

  CHECK(nod_offset(0) == 0.0f);
  CHECK(nod_offset(250) == 20.0f);
  CHECK(nod_offset(600) == 0.0f);
  CHECK(hand_target(st, 0, 0, 10, 170) == 10);
  st.cue = CUE_HAND;
  CHECK(hand_target(st, 5000, 0, 10, 170) == 170);
  CHECK(hand_target(st, 1100, 1000, 10, 170) == 130);  // a small wave while reminded
  st.look_deg = 120;
  CHECK(pan_angle(st, false, 80) == 170);
  CHECK(pan_angle(st, true, 80) == 10);
  st.looking = false;
  CHECK(pan_angle(st, false, 80) == 90);
  CHECK(approach(10, 170, 240, 20) > 14.7f && approach(10, 170, 240, 20) < 14.9f);
  CHECK(approach(169, 170, 240, 20) == 170);
}

int main(int argc, char** argv) {
  const char* vectors = argc > 1 ? argv[1] : "protocol_vectors.txt";
  int count = run_vectors(vectors);
  test_line_reader();
  test_show();
  CHECK(wrap_round(-180) == 180);
  CHECK(wrap_round(540) == 180);
  CHECK(wrap_round(-0.4) == 0);
  if (failures) {
    std::printf("%d failure(s)\n", failures);
    return 1;
  }
  std::printf("ok: %d vectors and the reader, display and motion checks pass\n", count);
  return 0;
}
