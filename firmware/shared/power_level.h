// Power arithmetic for both boards: watts to shed → run level (gateway), and run level → TRIAC
// firing angle → dimmer brightness (LCU). No Arduino dependency, so firmware/test can run it on a
// computer.

#ifndef POWER_LEVEL_H
#define POWER_LEVEL_H

#include <math.h>
#include <stdint.h>

constexpr double DSM_PI = 3.14159265358979323846;

// The server speaks absolute watts to shed; the LCU reads the level to run at, as a percentage of
// its capacity. Asking for more than the load has means fully off.
inline float runLevelPercent(float wattsToShed, float capacityW) {
  float shedPct = (wattsToShed / capacityW) * 100.0f;
  if (shedPct < 0.0f)   shedPct = 0.0f;
  if (shedPct > 100.0f) shedPct = 100.0f;
  return 100.0f - shedPct;
}

// Share of full power a resistive load draws when the TRIAC fires `alpha` radians after each zero
// crossing: the integral of sin² from alpha to π, over the integral from 0 to π.
inline float powerFractionFromAlpha(float alpha) {
  return 1.0f - alpha / DSM_PI + sinf(2.0f * alpha) / (2.0f * DSM_PI);
}

// The inverse has no closed form. The curve falls monotonically over 0..π, so bisect it.
inline float findFiringAngle(float powerFraction) {
  if (powerFraction >= 1.0f) return 0.0f;
  // Written this way round so NaN also lands on "never fire".
  if (!(powerFraction > 0.0f)) return DSM_PI;

  float low = 0.0f;
  float high = DSM_PI;
  for (int i = 0; i < 40; i++) {
    float alpha = 0.5f * (low + high);
    if (powerFractionFromAlpha(alpha) > powerFraction) low = alpha;
    else high = alpha;
  }
  return 0.5f * (low + high);
}

struct LoadCalibration {
  float ratedW;           // nameplate; percentages are of this
  float measuredFullW;    // what the load really draws at full conduction
  float halfCycleUs;
  float detectorDelayUs;  // how late the zero-cross module reports the crossing
};

struct LoadDrive {
  float   targetW;
  float   alphaRad;
  uint8_t brightness;     // Dimmable Light: 0 = off, 255 = full conduction
};

inline LoadDrive driveForPercent(float percent, const LoadCalibration& cal) {
  if (!(percent > 0.0f)) return {0.0f, (float)DSM_PI, 0};
  if (percent > 100.0f) percent = 100.0f;

  float targetW = cal.ratedW * percent / 100.0f;
  if (targetW >= cal.measuredFullW) return {targetW, 0.0f, 255};

  float alphaRad = findFiringAngle(targetW / cal.measuredFullW);

  // The library counts from the (late) sync pulse, so ask it for that much less.
  float delayUs = alphaRad / DSM_PI * cal.halfCycleUs - cal.detectorDelayUs;
  if (delayUs < 0.0f)            delayUs = 0.0f;
  if (delayUs > cal.halfCycleUs) delayUs = cal.halfCycleUs;

  float brightness = 255.0f * (1.0f - delayUs / cal.halfCycleUs);
  return {targetW, alphaRad, (uint8_t)roundf(brightness)};
}

#endif
