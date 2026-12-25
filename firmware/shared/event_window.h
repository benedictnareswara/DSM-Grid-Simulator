// A timed window on a wrapping millisecond clock. Counting elapsed time from the start, rather than
// comparing against an end time, stays right when millis() wraps (every ~49.7 days) and for any
// duration a uint32_t can hold.

#ifndef EVENT_WINDOW_H
#define EVENT_WINDOW_H

#include <stdint.h>

class EventWindow {
 public:
  void start(uint32_t nowMs, uint32_t durationMs) {
    active_ = true;
    startedMs_ = nowMs;
    durationMs_ = durationMs;
  }
  void stop() { active_ = false; }

  bool active() const { return active_; }
  bool expired(uint32_t nowMs) const { return active_ && elapsed(nowMs) >= durationMs_; }
  uint32_t remainingMs(uint32_t nowMs) const {
    return active_ && !expired(nowMs) ? durationMs_ - elapsed(nowMs) : 0;
  }

 private:
  uint32_t elapsed(uint32_t nowMs) const { return nowMs - startedMs_; }

  bool     active_ = false;
  uint32_t startedMs_ = 0;
  uint32_t durationMs_ = 0;
};

#endif
