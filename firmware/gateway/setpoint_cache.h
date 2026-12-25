// What each recent alert asked the load for, by alert id. The setpoint arrives on `relay_alert`;
// the acceptance comes later carrying only the id. A ring, because it only has to survive that gap.

#ifndef SETPOINT_CACHE_H
#define SETPOINT_CACHE_H

#include <math.h>
#include <stdint.h>
#include <string.h>

struct Setpoint {
  char     alertId[24];
  float    watts;
  uint16_t minutes;
  bool     commanded;

  uint32_t durationMs() const { return (uint32_t)minutes * 60000UL; }
};

template <uint8_t SIZE>
class SetpointCache {
 public:
  // False, and nothing stored, when the alert has no usable setpoint. Refused rather than defaulted
  // or clamped: 0 W to shed would mean full power, and minutes that don't fit would wrap to a
  // different window. A resent alert updates its slot and stays commanded.
  bool remember(const char* alertId, float watts, int minutes) {
    if (!alertId || !alertId[0] || strlen(alertId) >= sizeof(Setpoint::alertId)) return false;
    if (!isfinite(watts) || watts <= 0.0f) return false;
    if (minutes <= 0 || minutes > UINT16_MAX) return false;

    Setpoint* slot = find(alertId);
    if (!slot) {
      slot = &slots_[next_];
      next_ = (next_ + 1) % SIZE;
      strcpy(slot->alertId, alertId);
      slot->commanded = false;
    }
    slot->watts = watts;
    slot->minutes = (uint16_t)minutes;
    return true;
  }

  Setpoint* find(const char* alertId) {
    if (!alertId || !alertId[0]) return nullptr;
    for (Setpoint& slot : slots_) {
      if (strcmp(slot.alertId, alertId) == 0) return &slot;
    }
    return nullptr;
  }

 private:
  Setpoint slots_[SIZE] = {};
  uint8_t  next_ = 0;
};

// A command whose radio ack never came may still have reached the LCU: only the ack was lost. The
// LCU's own "GOT" settles it, so the next household's accept doesn't restart the window. "GOT" names
// no alert, so while one could still be on its way for a different command, it settles nothing.
class UnackedCommand {
 public:
  // Call after every command sent, acked or not. A probe has no alert: pass "".
  void sent(const char* alertId, bool acked, uint32_t nowMs) {
    if (anySent_ && strcmp(alertId_, alertId) != 0) {
      otherSent_ = true;
      otherSentMs_ = sentMs_;
    }
    strncpy(alertId_, alertId, sizeof(alertId_) - 1);
    anySent_ = true;
    sentMs_ = nowMs;
    waiting_ = !acked;
  }
  void settle() { waiting_ = false; }

  // The alert a "GOT" heard now must belong to, or "" if that isn't certain.
  const char* matchGot(uint32_t nowMs, uint32_t withinMs) const {
    if (!waiting_ || nowMs - sentMs_ > withinMs) return "";
    if (otherSent_ && nowMs - otherSentMs_ <= withinMs) return "";
    return alertId_;
  }

 private:
  char     alertId_[sizeof(Setpoint::alertId)] = {};
  uint32_t sentMs_ = 0;
  uint32_t otherSentMs_ = 0;  // the last command before that for a different alert
  bool     anySent_ = false;
  bool     otherSent_ = false;
  bool     waiting_ = false;
};

#endif
