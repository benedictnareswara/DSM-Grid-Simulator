// Host tests for the dependency-free headers both boards include. Run with firmware/test/run.sh.

#include <math.h>
#include <stdio.h>

#include "event_window.h"
#include "power_level.h"
#include "setpoint_cache.h"

static int failures = 0;
static int checks = 0;

#define CHECK(cond)                                            \
  do {                                                         \
    checks++;                                                  \
    if (!(cond)) {                                             \
      failures++;                                              \
      printf("FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond);   \
    }                                                          \
  } while (0)

static bool near(double a, double b, double tolerance) { return fabs(a - b) <= tolerance; }

// The LCU's defaults: 3000 W nameplate, 2810 W measured, 50 Hz.
static const LoadCalibration LOAD = {3000.0f, 2810.0f, 10000.0f, 1140.0f};

// ── Watts to run level ──────────────────────────────────────────────────────

static void testRunLevel() {
  CHECK(near(runLevelPercent(1000, 3000), 66.6667, 1e-3));
  CHECK(runLevelPercent(0, 3000) == 100.0f);
  CHECK(runLevelPercent(3000, 3000) == 0.0f);
  CHECK(runLevelPercent(9000, 3000) == 0.0f);
  CHECK(runLevelPercent(-500, 3000) == 100.0f);
}

// ── Phase angle ─────────────────────────────────────────────────────────────

// Power through a resistor that conducts from alpha to π, by summing sin² directly. Independent of
// the closed form in power_level.h.
static double integratedFraction(double alpha) {
  const int steps = 2000;
  const double width = (DSM_PI - alpha) / steps;
  double sum = 0;
  for (int i = 0; i < steps; i++) {
    double s = sin(alpha + (i + 0.5) * width);
    sum += s * s * width;
  }
  return sum / (DSM_PI / 2);
}

static void testPhaseAngle() {
  CHECK(near(powerFractionFromAlpha(0), 1.0, 1e-6));
  CHECK(near(powerFractionFromAlpha(DSM_PI / 2), 0.5, 1e-6));
  CHECK(near(powerFractionFromAlpha(DSM_PI), 0.0, 1e-6));

  float previous = DSM_PI;
  for (int i = 1; i < 1000; i++) {
    float fraction = i / 1000.0f;
    float alpha = findFiringAngle(fraction);
    CHECK(near(integratedFraction(alpha), fraction, 1e-5));
    CHECK(alpha < previous);
    previous = alpha;
  }

  CHECK(findFiringAngle(1.0f) == 0.0f);
  CHECK(findFiringAngle(2.0f) == 0.0f);
  CHECK(near(findFiringAngle(0.0f), DSM_PI, 1e-6));
  CHECK(near(findFiringAngle(-1.0f), DSM_PI, 1e-6));
  CHECK(near(findFiringAngle(NAN), DSM_PI, 1e-6));
}

// ── Percent to brightness ───────────────────────────────────────────────────

static void testDrive() {
  CHECK(driveForPercent(0, LOAD).brightness == 0);
  CHECK(driveForPercent(-5, LOAD).brightness == 0);
  CHECK(driveForPercent(100, LOAD).brightness == 255);
  CHECK(driveForPercent(250, LOAD).brightness == 255);

  // A level that isn't a number must never fire the TRIAC.
  CHECK(driveForPercent(NAN, LOAD).brightness == 0);

  // 2810 W is all this load draws, so anything from 93.7% up is full conduction.
  CHECK(driveForPercent(94, LOAD).brightness == 255);
  CHECK(driveForPercent(94, LOAD).alphaRad == 0.0f);
  CHECK(driveForPercent(93, LOAD).alphaRad > 0.0f);

  uint8_t previous = 0;
  for (int percent = 1; percent <= 100; percent++) {
    uint8_t brightness = driveForPercent(percent, LOAD).brightness;
    CHECK(brightness >= previous);
    previous = brightness;
  }

  // Undo the library's arithmetic (delay = half cycle - brightness/255 of it, in whole µs) and add
  // the detector delay back: the load should land on its target, to within one brightness step.
  for (int percent = 5; percent <= 90; percent++) {
    LoadDrive drive = driveForPercent(percent, LOAD);
    if (drive.brightness == 255) continue;  // delay already at its floor
    double delayUs = 10000 - (int)(drive.brightness * 10000 / 255) + LOAD.detectorDelayUs;
    double watts = integratedFraction(delayUs / 10000 * DSM_PI) * LOAD.measuredFullW;
    // One step is 39.2 µs; the curve is steepest at 90°, where that is worth 22 W.
    CHECK(near(watts, drive.targetW, 23));
  }
}

// ── Event window ────────────────────────────────────────────────────────────

static void testEventWindow() {
  EventWindow w;
  CHECK(!w.active());
  CHECK(!w.expired(12345));

  w.start(1000, 500);
  CHECK(!w.expired(1499));
  CHECK(w.remainingMs(1499) == 1);
  CHECK(w.expired(1500));
  CHECK(w.remainingMs(1500) == 0);
  w.stop();
  CHECK(!w.expired(9999));

  // Across the millis() wrap.
  w.start(0xFFFFFF00u, 0x200);
  CHECK(!w.expired(0xFFFFFFFFu));
  CHECK(!w.expired(0x000000FFu));
  CHECK(w.expired(0x00000100u));

  // Longer than 2^31 ms: a signed comparison against the end time calls this expired at once.
  w.start(0, 60000u * 60000u);
  CHECK(!w.expired(1));
  CHECK(w.expired(60000u * 60000u));

  w.start(7, 0);
  CHECK(w.expired(7));
}

// ── Setpoint cache ──────────────────────────────────────────────────────────

static void testSetpointCache() {
  SetpointCache<3> cache;
  CHECK(cache.find("a") == nullptr);
  CHECK(cache.find("") == nullptr);
  CHECK(cache.find(nullptr) == nullptr);

  CHECK(cache.remember("a", 1000, 30));
  CHECK(cache.find("a")->watts == 1000.0f);
  CHECK(cache.find("a")->durationMs() == 1800000u);
  CHECK(!cache.find("a")->commanded);

  // Resending an alert must not re-arm it.
  cache.find("a")->commanded = true;
  CHECK(cache.remember("a", 800, 20));
  CHECK(cache.find("a")->commanded);
  CHECK(cache.find("a")->watts == 800.0f);

  // Nothing usable: refused, and an existing setpoint is untouched.
  CHECK(!cache.remember("a", 0, 30));
  CHECK(!cache.remember("a", -1, 30));
  CHECK(!cache.remember("a", NAN, 30));
  CHECK(!cache.remember("a", INFINITY, 30));
  CHECK(!cache.remember("a", 1000, 0));
  CHECK(!cache.remember("a", 1000, 65537));  // would wrap to 1 minute in 16 bits
  CHECK(!cache.remember("", 1000, 30));
  CHECK(!cache.remember(nullptr, 1000, 30));
  CHECK(cache.find("a")->watts == 800.0f);
  CHECK(cache.remember("max", 1000, 65535));
  CHECK(cache.find("max")->durationMs() == 3932100000u);

  // An id that doesn't fit is refused, not cut short into one that never matches.
  CHECK(cache.remember("12345678901234567890123", 1000, 30));
  CHECK(!cache.remember("123456789012345678901234", 1000, 30));

  // The oldest goes first, and its slot comes back clean.
  CHECK(cache.remember("d", 500, 10));
  CHECK(cache.find("a") == nullptr);
  CHECK(!cache.find("d")->commanded);
  CHECK(cache.find("max") != nullptr);
}

// ── Lost acks ───────────────────────────────────────────────────────────────

static void testUnackedCommand() {
  UnackedCommand unacked;
  CHECK(unacked.matchGot(100, 2000)[0] == '\0');

  // Across the millis() wrap.
  unacked.sent("a", false, 0xFFFFFFF0u);
  CHECK(strcmp(unacked.matchGot(0x10, 2000), "a") == 0);
  CHECK(unacked.matchGot(5000, 2000)[0] == '\0');

  unacked.sent("a", false, 10000);
  unacked.settle();
  CHECK(unacked.matchGot(10050, 2000)[0] == '\0');
}

// "GOT" carries no alert id. Crediting a's to b would mark b as running when the LCU never got it,
// and no later accept would send it.
static void testGotOfAnEarlierCommand() {
  UnackedCommand unacked;
  unacked.sent("a", true, 1000);
  unacked.sent("b", false, 1100);
  CHECK(unacked.matchGot(1110, 2000)[0] == '\0');

  // Retrying b doesn't make a's answer any less likely to be the one heard.
  unacked.sent("b", false, 1200);
  CHECK(unacked.matchGot(1210, 2000)[0] == '\0');

  // Once a's has had its time, a "GOT" can only be b's.
  unacked.sent("b", false, 4000);
  CHECK(strcmp(unacked.matchGot(4010, 2000), "b") == 0);

  // A probe is answered with "GOT" too.
  unacked.sent("", true, 10000);
  unacked.sent("c", false, 10100);
  CHECK(unacked.matchGot(10110, 2000)[0] == '\0');
}

int main() {
  testRunLevel();
  testPhaseAngle();
  testDrive();
  testEventWindow();
  testSetpointCache();
  testUnackedCommand();
  testGotOfAnEarlierCommand();
  printf("%d checks, %d failed\n", checks, failures);
  return failures ? 1 : 0;
}
