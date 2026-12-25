// DSM gateway: ESP-NOW downlink to the Load Control Unit. The hard part is the channel, because this
// board also holds a Wi-Fi connection.

#include <WiFi.h>
#include <esp_idf_version.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <math.h>
#include <string.h>
#include <stdlib.h>

#include "espnow_link.h"
#include "config.h"
#include "dsm_protocol.h"
#include "event_window.h"
#include "power_level.h"
#include "setpoint_cache.h"

// ── Peer and radio ──────────────────────────────────────────────────────────
static uint8_t lcuMac[6] = {LCU_PEER_MAC};
static bool    linkUp    = false;

// Where the STA is parked, recorded at begin().
static uint8_t staChannel = 0;

// True when the LCU is not on our channel and every command needs a brief excursion.
static bool hopToSend = false;

// ── What was asked, and what is running ─────────────────────────────────────
static SetpointCache<ESPNOW_THROTTLE_CACHE_SIZE> setpoints;
static UnackedCommand unacked;

// The LCU's window, timed here too because its "DONE" may never arrive. Only used for logging.
static EventWindow event;
static char        eventAlertId[sizeof(Setpoint::alertId)] = {0};

static void beginEvent(Setpoint* slot) {
  slot->commanded = true;
  event.start(millis(), slot->durationMs());
  strcpy(eventAlertId, slot->alertId);
  unacked.settle();
}

// ── Callback state ──────────────────────────────────────────────────────────
// Both ESP-NOW callbacks run on the Wi-Fi task, on the other core from loop(). They only push whole
// frames onto these queues, so loop() never reads one half-written.
struct HeardFrame {
  uint8_t mac[6];
  char    text[sizeof(StatusMessage) + 1];
};

static QueueHandle_t sendResults = nullptr;  // bool: did the LCU's radio ack
static QueueHandle_t lcuStatus   = nullptr;  // HeardFrame, from the configured LCU
static QueueHandle_t strangers   = nullptr;  // HeardFrame, from any other MAC

static bool          lcuSeen       = false;
static unsigned long lcuLastSeenMs = 0;

// ESP-IDF 5.5 (Arduino core 3.3) replaced the bare MAC with an info struct.
#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 5, 0)
static void onEspNowSent(const esp_now_send_info_t* info, esp_now_send_status_t status) {
  const uint8_t* mac = info->des_addr;
#else
static void onEspNowSent(const uint8_t* mac, esp_now_send_status_t status) {
#endif
  // Broadcasts always report success; one must not pass for the LCU's ack.
  if (memcmp(mac, lcuMac, 6) != 0) return;
  bool ok = (status == ESP_NOW_SEND_SUCCESS);
  xQueueOverwrite(sendResults, &ok);
}

// Arduino-ESP32 3.x changed this signature; keep both so a core bump does not silently stop
// compiling the callback in.
#if ESP_ARDUINO_VERSION_MAJOR >= 3
static void onEspNowRecv(const esp_now_recv_info_t* info, const uint8_t* data, int len) {
  const uint8_t* mac = info->src_addr;
#else
static void onEspNowRecv(const uint8_t* mac, const uint8_t* data, int len) {
#endif
  if (len <= 0 || (size_t)len > sizeof(StatusMessage)) return;

  HeardFrame frame = {};
  memcpy(frame.mac, mac, 6);
  memcpy(frame.text, data, len);
  // No wait: if loop() is behind, the newest frame is dropped rather than stalling the radio.
  xQueueSend(memcmp(mac, lcuMac, 6) == 0 ? lcuStatus : strangers, &frame, 0);
}

// ── Radio channel ───────────────────────────────────────────────────────────
// The promiscuous toggle is what makes set_channel take on an associated STA.
static uint8_t currentChannel() {
  uint8_t ch; wifi_second_chan_t second;
  esp_wifi_get_channel(&ch, &second);
  return ch;
}

// There is more than one incantation for this and which one works depends on the IDF build, so try
// them rather than picking one and hoping.
static uint8_t tryHop(int method, uint8_t channel) {
  switch (method) {
    case 1:  // promiscuous bracket — the usual recipe
      esp_wifi_set_promiscuous(true);
      esp_wifi_set_channel(channel, WIFI_SECOND_CHAN_NONE);
      esp_wifi_set_promiscuous(false);
      break;
    case 2:  // bare call — sometimes sticks where the bracket snaps back
      esp_wifi_set_channel(channel, WIFI_SECOND_CHAN_NONE);
      break;
    case 3:  // hold promiscuous across the send; the driver leaves us alone
      esp_wifi_set_promiscuous(true);
      esp_wifi_set_channel(channel, WIFI_SECOND_CHAN_NONE);
      break;
  }
  return currentChannel();
}

// Which method last moved the radio: -1 unknown, 0 none of them work here, 1..3 that one.
static int hopMethod = -1;

// Move the radio, by whatever means actually works.
static uint8_t setRadioChannel(uint8_t channel) {
  // Already there: do nothing and announce nothing.
  if (currentChannel() == channel) return channel;

  if (hopMethod == 3) esp_wifi_set_promiscuous(false);

  if (hopMethod > 0) {
    uint8_t landed = tryHop(hopMethod, channel);
    if (landed == channel) return landed;
    hopMethod = -1;   // it stopped working; fall through and re-probe, quietly
  }

  static int announced = 0;
  for (int m = 1; m <= 3; m++) {
    uint8_t landed = tryHop(m, channel);
    if (landed == channel) {
      if (m != announced) {
        Serial.printf("[ESP-NOW] channel hop works via method %d\n", m);
        announced = m;
      }
      hopMethod = m;
      return landed;
    }
    if (m == 3) esp_wifi_set_promiscuous(false);
  }

  hopMethod = 0;
  return currentChannel();
}

// The refusal is usually transient, not permanent: the driver declines while it is busy servicing
// the association and allows it a moment later.
static bool hopUntil(uint8_t channel) {
  for (int i = 0; i < ESPNOW_HOP_TRIES; i++) {
    if (setRadioChannel(channel) == channel) {
      if (i > 0) Serial.printf("[ESP-NOW] reached channel %u after %d tries\n",
                               (unsigned)channel, i + 1);
      return true;
    }
    delay(2);
  }
  return false;
}

// Broadcast reaches any ESP-NOW receiver on the channel regardless of its MAC, because an
// unencrypted receiver's callback does not consult its peer list.
static const uint8_t bcastMac[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

#define STRINGIFY_(x) #x
#define STRINGIFY(x)  STRINGIFY_(x)

// ── Setup ───────────────────────────────────────────────────────────────────
void espnowBegin() {
  linkUp    = false;
  hopToSend = false;

  if (!sendResults) {
    sendResults = xQueueCreate(1, sizeof(bool));
    lcuStatus   = xQueueCreate(4, sizeof(HeardFrame));
    strangers   = xQueueCreate(1, sizeof(HeardFrame));
  }

  // All zeros means LCU_MAC isn't in .env yet.
  bool macSet = false;
  for (uint8_t i = 0; i < 6; i++) if (lcuMac[i]) macSet = true;
  if (!macSet) {
    Serial.println("[ESP-NOW] LCU_MAC is not set in .env, so the LCU downlink is off.");
    Serial.println("[ESP-NOW] Flash the LCU, copy the MAC it prints into .env, then");
    Serial.println("[ESP-NOW] re-flash this board (npm run flash:gateway).");
    return;
  }

  // Idempotent: connectWiFi() calls WiFi.disconnect(true), which takes the stack (and every
  // registered peer) down.
  esp_now_deinit();

  // ESP-NOW receives are dropped while the STA is in modem sleep.
  WiFi.setSleep(false);

  if (esp_now_init() != ESP_OK) {
    Serial.println("[ESP-NOW] init FAILED — LCU downlink is dark");
    return;
  }

  esp_now_register_send_cb(onEspNowSent);
  esp_now_register_recv_cb(onEspNowRecv);

  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, lcuMac, 6);
  // 0 = "use whatever channel the radio is on at transmit time", which is what makes hop-to-send
  // work without re-registering the peer.
  peer.channel = 0;
  peer.encrypt = false;
  peer.ifidx   = WIFI_IF_STA;

  if (esp_now_add_peer(&peer) != ESP_OK) {
    Serial.println("[ESP-NOW] add_peer FAILED — check LCU_MAC in .env");
    return;
  }

  // Broadcast needs its own peer entry.
  esp_now_peer_info_t bpeer = {};
  memcpy(bpeer.peer_addr, bcastMac, 6);
  bpeer.channel = 0;
  bpeer.encrypt = false;
  bpeer.ifidx   = WIFI_IF_STA;
  esp_now_add_peer(&bpeer);

  linkUp = true;

  wifi_second_chan_t second;
  esp_wifi_get_channel(&staChannel, &second);
  // LCU_CHANNEL 0 means the LCU rides the same AP we do, so it is on our channel by definition and
  // there is nothing to hop to.
  hopToSend = (LCU_CHANNEL != 0) && (staChannel != LCU_CHANNEL);

  Serial.printf("[ESP-NOW] ready — this board %s, LCU %02X:%02X:%02X:%02X:%02X:%02X\n",
                WiFi.macAddress().c_str(),
                lcuMac[0], lcuMac[1], lcuMac[2], lcuMac[3], lcuMac[4], lcuMac[5]);

  if (hopToSend) {
    Serial.printf("[ESP-NOW] STA on channel %u, LCU on channel %u — hop-to-send enabled\n",
                  staChannel, (unsigned)LCU_CHANNEL);
    Serial.println("[ESP-NOW] replies from the LCU cannot arrive while hopping; the event");
    Serial.println("[ESP-NOW] window is timed locally. Put the AP on the LCU's channel to");
    Serial.println("[ESP-NOW] retire this — the hop then stops engaging by itself.");
  } else if (LCU_CHANNEL == 0) {
    Serial.printf("[ESP-NOW] LCU follows the AP — both on channel %u, direct send\n", staChannel);
  } else {
    Serial.printf("[ESP-NOW] STA and LCU both on channel %u — direct send\n", staChannel);
  }
}

// ── Send ────────────────────────────────────────────────────────────────────
// One frame to the LCU: queue it, then wait briefly for its radio's ack.
static bool sendFrame(const PowerCommand& cmd) {
  xQueueReset(sendResults);
  esp_err_t queued = esp_now_send(lcuMac, (const uint8_t*)&cmd, sizeof(cmd));
  if (queued != ESP_OK) {
    Serial.printf("[ESP-NOW] send failed to queue (esp_err %d)\n", queued);
    return false;
  }
  bool ok = false;
  return xQueueReceive(sendResults, &ok, pdMS_TO_TICKS(ESPNOW_ACK_TIMEOUT_MS)) && ok;
}

// Returns true only when the LCU's radio acked the frame.
static bool sendCommandToLcu(float runLevelPercent, uint32_t durationMs) {
  PowerCommand cmd;
  cmd.powerPercent = runLevelPercent;
  cmd.duration_ms  = durationMs;

  // Get on the LCU's channel FIRST, and do not transmit until we are.
  bool onChannel = true;
  if (hopToSend) {
    onChannel = hopUntil(LCU_CHANNEL);
    if (!onChannel) {
      Serial.printf("[ESP-NOW] HOP REFUSED: asked for channel %u, radio stayed on %u\n",
                    (unsigned)LCU_CHANNEL, currentChannel());
      Serial.println("[ESP-NOW] this board cannot leave its AP's channel, so put it on a");
      Serial.println("[ESP-NOW] network that uses the LCU's channel (LCU_CHANNEL in config.h).");
    }
  }

  // Retry inside the hop window.
  bool acked = false;
  for (int attempt = 1; onChannel && attempt <= ESPNOW_SEND_ATTEMPTS && !acked; attempt++) {
    if (hopToSend && currentChannel() != LCU_CHANNEL && !hopUntil(LCU_CHANNEL)) {
      Serial.println("[ESP-NOW] radio slipped back to the AP's channel mid-send");
      break;
    }

    acked = sendFrame(cmd);
    if (!acked && attempt < ESPNOW_SEND_ATTEMPTS) {
      Serial.printf("[ESP-NOW] no ack on attempt %d/%d — retrying\n",
                    attempt, ESPNOW_SEND_ATTEMPTS);
    }
  }

  // Unconditional, including on every failure path: leaving the radio parked on the LCU's channel
  // would take the server WebSocket down with it.
  if (hopToSend) {
    if (hopMethod == 3) esp_wifi_set_promiscuous(false);
    uint8_t back = setRadioChannel(staChannel);
    if (back != staChannel) {
      Serial.printf("[ESP-NOW] WARNING: failed to return to channel %u (now %u)\n",
                    staChannel, back);
    }
  }

  return acked;
}

// ── Remember ────────────────────────────────────────────────────────────────
bool espnowRememberAlert(const char* alertId, float targetReductionW,
                         int durationMinutes) {
  if (!setpoints.remember(alertId, targetReductionW, durationMinutes)) {
    Serial.printf("[ESP-NOW] alert %s has no usable setpoint (%.0f W for %d min) — not cached\n",
                  alertId ? alertId : "(null)", targetReductionW, durationMinutes);
    return false;
  }
  Serial.printf("[ESP-NOW] cached setpoint: %s -> %.0f W for %d min\n",
                alertId, targetReductionW, durationMinutes);
  return true;
}

// ── Dispatch ────────────────────────────────────────────────────────────────
bool espnowDispatchAccepted(const char* alertId, const char* username) {
  if (!linkUp) {
    Serial.println("[ESP-NOW] link down — accept not commanded to the LCU");
    return false;
  }

  Setpoint* slot = setpoints.find(alertId);
  if (!slot) {
    Serial.printf("[ESP-NOW] no cached setpoint for %s — nothing commanded\n",
                  alertId ? alertId : "(null)");
    return false;
  }

#if ESPNOW_ONE_COMMAND_PER_ALERT
  if (slot->commanded) {
    Serial.printf("[ESP-NOW] %s already commanded — %s's accept not re-sent\n",
                  slot->alertId, username && username[0] ? username : "a household");
    return false;
  }
#endif

  // A newer ask wins an in-flight event rather than being refused.
  uint32_t remainingMs = event.remainingMs(millis());
  if (remainingMs > 0 && strcmp(eventAlertId, slot->alertId) != 0) {
    Serial.printf("[ESP-NOW] %s supersedes in-flight event %s (%lu ms remaining)\n",
                  slot->alertId, eventAlertId, (unsigned long)remainingMs);
  }

  float    runLevel   = runLevelPercent(slot->watts, LCU_TOTAL_CAPACITY_W);
  uint32_t durationMs = slot->durationMs();

  Serial.printf("[ESP-NOW] -> LCU  %s accepted by %s: run level %.1f%% "
                "(shed %.0f W of %.0f W) for %lu ms\n",
                slot->alertId, username && username[0] ? username : "(anonymous)",
                runLevel, slot->watts, (float)LCU_TOTAL_CAPACITY_W,
                (unsigned long)durationMs);

  bool acked = sendCommandToLcu(runLevel, durationMs);
  unacked.sent(slot->alertId, acked, millis());
  if (!acked) {
    // Left uncommanded, unless the LCU's own "GOT" shows that only the ack was lost.
    Serial.println("[ESP-NOW] LCU did NOT ack — not marked commanded, a later accept will retry");
    return false;
  }

  beginEvent(slot);
  Serial.println("[ESP-NOW] LCU acked the command frame");
  return true;
}

// ── Serial bring-up console ─────────────────────────────────────────────────
// Type `<watts>,<minutes>` at this board's serial monitor to fire one command at the LCU without
// involving the server, the dashboards or a household.
static void sweepForLcu() {
  Serial.println("[ESP-NOW] sweeping channels 1-13 for the LCU...");
  Serial.println("[ESP-NOW] probe = run level 100% for 1 ms. It is a real command: the LCU");
  Serial.println("[ESP-NOW] drops any event it is running, then goes to 0%.");

  const PowerCommand probe = {100.0f, 1};

  uint8_t found = 0;
  for (uint8_t ch = 1; ch <= 13; ch++) {
    uint8_t landed = setRadioChannel(ch);

    bool acked = sendFrame(probe);
    Serial.printf("  ch %2u -> radio on %2u : %s\n", ch, landed,
                  acked ? "ACK  <<< the LCU is here" : "no ack");
    if (acked && !found) found = ch;
  }

  // The LCU answers probes with "GOT" too; it must not be taken for a real command's.
  unacked.sent("", true, millis());

  setRadioChannel(staChannel);

  Serial.println();
  if (found) {
    Serial.printf("[ESP-NOW] LCU answered on channel %u. Set LCU_CHANNEL to %u in\n",
                  found, found);
    Serial.println("[ESP-NOW] config.h, rebuild, and the hop will target it correctly.");
  } else {
    Serial.println("[ESP-NOW] no channel answered.");
    Serial.println("[ESP-NOW] If the 'radio on' column never changed, this board cannot");
    Serial.println("[ESP-NOW] leave its AP's channel and the LCU must be moved to it.");
    Serial.println("[ESP-NOW] If it did change, check LCU_MAC in .env and that the LCU is on.");
  }
}

// Separates "wrong channel" from "wrong MAC", which a unicast no-ack cannot.
static void broadcastProbe() {
  Serial.println("[ESP-NOW] broadcasting a probe on the LCU's channel.");
  Serial.println("[ESP-NOW] WATCH THE LCU'S SERIAL MONITOR, not this one. A broadcast is");
  Serial.println("[ESP-NOW] never acked at the MAC layer, so this board cannot tell you");
  Serial.println("[ESP-NOW] whether it landed — the LCU printing NEW COMMAND RECEIVED is");
  Serial.println("[ESP-NOW] the only evidence, and it would mean the channel is fine and");
  Serial.println("[ESP-NOW] LCU_MAC in .env is the thing that is wrong.");
  Serial.println("[ESP-NOW] The probe is a real command: an event the LCU is running ends.");

  if (hopToSend && !hopUntil(LCU_CHANNEL)) {
    Serial.println("[ESP-NOW] could not reach the LCU's channel — nothing sent");
    setRadioChannel(staChannel);
    return;
  }

  const PowerCommand probe = {100.0f, 1};
  xQueueReset(strangers);

  for (int i = 0; i < 5; i++) {
    esp_now_send(bcastMac, (const uint8_t*)&probe, sizeof(probe));
    delay(5);
  }
  unacked.sent("", true, millis());

  // Stay put long enough for the LCU's own reply to come back.
  Serial.println("[ESP-NOW] listening 800 ms for a reply...");
  HeardFrame heard;
  bool replied = xQueuePeek(strangers, &heard, pdMS_TO_TICKS(800));

  if (hopToSend) setRadioChannel(staChannel);

  Serial.println("[ESP-NOW] 5 broadcast probes sent on channel " STRINGIFY(LCU_CHANNEL) ".");

  if (replied) {
    Serial.printf("[ESP-NOW] REPLY from %02X:%02X:%02X:%02X:%02X:%02X — that is the LCU's\n",
                  heard.mac[0], heard.mac[1], heard.mac[2],
                  heard.mac[3], heard.mac[4], heard.mac[5]);
    Serial.println("[ESP-NOW] real MAC. Put it in LCU_MAC in .env and re-flash this board.");
  } else {
    Serial.println("[ESP-NOW] no reply heard. That is NOT proof the probe missed: the LCU");
    Serial.println("[ESP-NOW] only answers the GATEWAY_MAC in .env, and if that is not this");
    Serial.println("[ESP-NOW] board's MAC (printed at boot) it stays silent.");
    Serial.println("[ESP-NOW] The LCU's serial monitor is the authority here.");
  }
}

static void handleTestLine(const char* line) {
  if (strcmp(line, "scan") == 0) {
    sweepForLcu();
    return;
  }

  if (strcmp(line, "bcast") == 0) {
    broadcastProbe();
    return;
  }

  const char* comma = strchr(line, ',');
  if (!comma) {
    Serial.println("[ESP-NOW] usage: <watts>,<minutes>   e.g.  1000,2");
    Serial.println("[ESP-NOW]        scan                 find which channel the LCU is on");
    Serial.println("[ESP-NOW]        bcast                probe by broadcast — is the MAC wrong?");
    return;
  }

  float watts   = atof(line);
  int   minutes = atoi(comma + 1);
  if (!espnowRememberAlert(ESPNOW_TEST_ALERT_ID, watts, minutes)) {
    Serial.println("[ESP-NOW] both values must be positive, and minutes at most 65535");
    return;
  }
  setpoints.find(ESPNOW_TEST_ALERT_ID)->commanded = false;   // so the console can be used repeatedly
  espnowDispatchAccepted(ESPNOW_TEST_ALERT_ID, "serial console");
}

static void serialConsole() {
  static char    line[40];
  static uint8_t len = 0;

  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      line[len] = '\0';
      if (len > 0) handleTestLine(line);
      len = 0;
      continue;
    }
    if (len < sizeof(line) - 1) line[len++] = c;
  }
}

// ── Drain ───────────────────────────────────────────────────────────────────
static void handleLcuStatus(const char* text) {
  lcuLastSeenMs = millis();
  if (!lcuSeen) {
    lcuSeen = true;
    Serial.printf("[ESP-NOW] LCU is alive on channel %u\n", currentChannel());
  }

  // The heartbeat arrives every 2 s forever, so it isn't worth a line.
  if (strcmp(text, "LCU-ALIVE") == 0) return;
  Serial.printf("[ESP-NOW] <- LCU status: %s\n", text);

  if (strcmp(text, "GOT") == 0) {
    Setpoint* slot = setpoints.find(unacked.matchGot(millis(), ESPNOW_GOT_TIMEOUT_MS));
    if (slot) {
      Serial.printf("[ESP-NOW] only the ack was lost: %s is running\n", slot->alertId);
      beginEvent(slot);
    }
  } else if (strcmp(text, "DONE") == 0 && event.active()) {
    Serial.printf("[ESP-NOW] event %s reported complete by the LCU\n", eventAlertId);
    event.stop();
  }
}

void espnowLoop() {
  serialConsole();

  HeardFrame heard;

  // Anything heard from a MAC that is not the configured LCU.
  if (xQueueReceive(strangers, &heard, 0)) {
    Serial.printf("[ESP-NOW] heard %02X:%02X:%02X:%02X:%02X:%02X on channel %u: \"%s\"\n",
                  heard.mac[0], heard.mac[1], heard.mac[2],
                  heard.mac[3], heard.mac[4], heard.mac[5],
                  currentChannel(), heard.text);
    Serial.println("[ESP-NOW] ^ same channel confirmed. If that MAC is the LCU, put it in");
    Serial.println("[ESP-NOW]   LCU_MAC in .env — the configured one is wrong.");
  }

  while (xQueueReceive(lcuStatus, &heard, 0)) handleLcuStatus(heard.text);

  // Three missed beats.
  if (lcuSeen && millis() - lcuLastSeenMs > 6000) {
    lcuSeen = false;
    Serial.println("[ESP-NOW] LCU went quiet — no heartbeat for 6 s");
  }

  if (event.expired(millis())) {
    event.stop();
    Serial.printf("[ESP-NOW] event %s window elapsed — LCU idle\n", eventAlertId);
  }
}
