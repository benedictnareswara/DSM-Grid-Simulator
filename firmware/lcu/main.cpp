// LCU (load control unit): runs the load at the level the gateway commands, for the commanded time.

#include <Arduino.h>
#include <dimmable_light.h>

// WIFI_SSID, WIFI_PASSWORD, GATEWAY_MAC_BYTES, GATEWAY_MAC_SET and RATED_POWER_W, generated from
// .env at build time.
#include "dsm_settings.h"

#include <WiFi.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <math.h>
#include <esp_now.h>
#include <esp_wifi.h>

#include "dsm_protocol.h"
#include "event_window.h"
#include "power_level.h"

// ── Hardware settings ──────────────────────────────────────────────────────────

constexpr int SYNC_PIN = 34;
constexpr int THYRISTOR_PIN = 14;

DimmableLight light(THYRISTOR_PIN);

// ── Power calibration ──────────────────────────────────────────────────────────

// Nameplate rating: RATED_POWER_W, from LCU_CAPACITY_W in .env (default 3000).
constexpr float MEASURED_FULL_POWER_W = 2810.0f;
constexpr float AC_FREQUENCY_HZ = 50.0f;
constexpr float HARDWARE_DELAY_OFFSET_US = 1140.0f;

constexpr LoadCalibration CALIBRATION = {
    RATED_POWER_W,
    MEASURED_FULL_POWER_W,
    1000000.0f / (2.0f * AC_FREQUENCY_HZ),
    HARDWARE_DELAY_OFFSET_US,
};

static const uint8_t BCAST_MAC[6] =
    {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

// ── Who may command this board ─────────────────────────────────────────────────

static const uint8_t ALLOWED_GATEWAY[6] = {GATEWAY_MAC_BYTES};

// ── State ──────────────────────────────────────────────────────────────────────

struct CommandFrame {
  uint8_t      mac[6];
  PowerCommand command;
};

// Handed from the receive callback (Wi-Fi task) to loop() whole, so a command arriving mid-window
// can't change the one that's running or be read half-written. Each holds one: for commands the
// newest wins, for rejected MACs the oldest unreported one.
QueueHandle_t commands = nullptr;
QueueHandle_t rejected = nullptr;

EventWindow window;

// Whoever actually sent the last command.
uint8_t lastSender[6] = {0};
bool    senderKnown   = false;

unsigned long lastBeaconMs = 0;

// ── Set the run level ──────────────────────────────────────────────────────────

void setPowerPercent(float percent)
{
  LoadDrive drive = driveForPercent(percent, CALIBRATION);
  light.setBrightness(drive.brightness);

  if (percent <= 0.0f)
  {
    Serial.println("LOAD OFF");
    return;
  }
  if (drive.brightness == 255 && drive.alphaRad == 0.0f)
  {
    Serial.println("FULL POWER");
    return;
  }

  Serial.println();
  Serial.println("============================");

  Serial.printf("Power request : %.1f %%\n", percent);
  Serial.printf("Target power  : %.0f W\n", drive.targetW);
  Serial.printf("Alpha         : %.2f deg\n", drive.alphaRad * 180.0f / PI);
  Serial.printf("Brightness    : %d /255\n", drive.brightness);
  Serial.println("============================");
}

// ── ESP-NOW receive callback ───────────────────────────────────────────────────

#if ESP_IDF_VERSION_MAJOR >= 5
void OnDataRecv(const esp_now_recv_info_t *info,
                const uint8_t *incomingData, int len)
{
  const uint8_t *mac = info->src_addr;
#else
void OnDataRecv(const uint8_t *mac,
                const uint8_t *incomingData, int len)
{
#endif
  if (len != sizeof(PowerCommand))
  {
    // Another LCU's heartbeat, or noise.
    return;
  }

  if (GATEWAY_MAC_SET && memcmp(mac, ALLOWED_GATEWAY, 6) != 0)
  {
    // Not our gateway. Reported from loop(), never acted on.
    xQueueSend(rejected, mac, 0);
    return;
  }

  CommandFrame frame;
  memcpy(frame.mac, mac, 6);
  memcpy(&frame.command, incomingData, sizeof(frame.command));
  xQueueOverwrite(commands, &frame);
}

// ── Feedback ───────────────────────────────────────────────────────────────────

void sendStatus(const char *text)
{
  StatusMessage status;
  memset(&status, 0, sizeof(status));
  strncpy(status.message, text, sizeof(status.message) - 1);

  if (!senderKnown)
  {
    Serial.println("no sender known yet — status not sent");
    return;
  }

  // Peers are add-if-absent; re-adding an existing one is a harmless error we ignore.
  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, lastSender, 6);
  peer.channel = 0;
  peer.encrypt = false;
  peer.ifidx   = WIFI_IF_STA;
  esp_now_add_peer(&peer);

  esp_now_send(lastSender, (uint8_t *)&status, sizeof(status));
  Serial.printf("-> sent \"%s\"\n", text);
}

// ── Heartbeat ──────────────────────────────────────────────────────────────────

void beacon()
{
  if (millis() - lastBeaconMs < 2000)
    return;
  lastBeaconMs = millis();

  StatusMessage hb;
  memset(&hb, 0, sizeof(hb));
  strcpy(hb.message, "LCU-ALIVE");

  esp_now_send(BCAST_MAC, (uint8_t *)&hb, sizeof(hb));
}

// ── Setup ──────────────────────────────────────────────────────────────────────

void setup()
{
  // First, because loop() reads these even if the radio never comes up.
  commands = xQueueCreate(1, sizeof(CommandFrame));
  rejected = xQueueCreate(1, 6);

  Serial.begin(115200);
  delay(1000);

  // The first thing printed, because it's what you need to fill in .env.
  WiFi.mode(WIFI_STA);
  Serial.println();
  Serial.println("================================");
  Serial.println("  DSM LCU (load control unit)");
  Serial.printf("  MAC: %s\n", WiFi.macAddress().c_str());
  Serial.println("  ^ put this in .env as LCU_MAC");
  Serial.println("================================");

  if (GATEWAY_MAC_SET)
    Serial.printf("Only obeying gateway %02X:%02X:%02X:%02X:%02X:%02X\n",
                  ALLOWED_GATEWAY[0], ALLOWED_GATEWAY[1], ALLOWED_GATEWAY[2],
                  ALLOWED_GATEWAY[3], ALLOWED_GATEWAY[4], ALLOWED_GATEWAY[5]);
  else
    Serial.println("GATEWAY_MAC not set in .env: accepting commands from ANY ESP32.");

  // TRIAC initialization

  DimmableLight::setSyncPin(SYNC_PIN);
  DimmableLight::begin();

  light.setBrightness(0);

  // ---- Wi-Fi: join the AP so we sit on its channel ----------

  // An associated STA modem-sleeps between beacons and drops ESP-NOW frames that arrive while it is
  // asleep. Set before joining, so it also holds when the join succeeds only after the wait below.
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("joining " WIFI_SSID);

  unsigned long started = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - started < 20000)
  {
    delay(300);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() != WL_CONNECTED)
  {
    Serial.println("!! COULD NOT JOIN — falling back to channel 1.");
    Serial.println("!! The gateway will not be able to reach this board.");
    Serial.println("!! Check WIFI_SSID / WIFI_PASSWORD in .env (2.4 GHz only),");
    Serial.println("!! then re-flash: npm run flash:lcu");
  }
  else
  {
    Serial.printf("joined, IP %s\n", WiFi.localIP().toString().c_str());
  }

  uint8_t ch;
  wifi_second_chan_t sec;
  esp_wifi_get_channel(&ch, &sec);
  Serial.printf("LCU listening on channel %u\n", ch);

  // ---- ESP-NOW ----------------------------------------------

  if (esp_now_init() != ESP_OK)
  {
    Serial.println("ESP-NOW INIT FAILED");
    return;
  }

  esp_now_register_recv_cb(OnDataRecv);

  esp_now_peer_info_t bpeer = {};
  memcpy(bpeer.peer_addr, BCAST_MAC, 6);
  bpeer.channel = 0;
  bpeer.encrypt = false;
  bpeer.ifidx   = WIFI_IF_STA;
  if (esp_now_add_peer(&bpeer) != ESP_OK)
    Serial.println("Failed adding broadcast peer");

  Serial.println("LCU READY");
}

// ── Loop ───────────────────────────────────────────────────────────────────────

void startCommand(const CommandFrame &frame)
{
  // A garbled level has no safe reading, so leave the load and any running window alone.
  if (!isfinite(frame.command.powerPercent))
  {
    Serial.println("IGNORED command: power level is not a number");
    return;
  }

  memcpy(lastSender, frame.mac, 6);
  senderKnown = true;

  Serial.println();
  Serial.println("NEW COMMAND RECEIVED");
  Serial.printf("from %02X:%02X:%02X:%02X:%02X:%02X\n",
                lastSender[0], lastSender[1], lastSender[2],
                lastSender[3], lastSender[4], lastSender[5]);
  Serial.printf("Power = %.1f %%\n", frame.command.powerPercent);
  Serial.printf("Duration = %lu ms\n", (unsigned long)frame.command.duration_ms);

  setPowerPercent(frame.command.powerPercent);
  window.start(millis(), frame.command.duration_ms);

  // Acknowledge receipt NOW, not when the event ends.
  sendStatus("GOT");
}

void loop()
{
  uint8_t mac[6];
  if (xQueueReceive(rejected, mac, 0))
  {
    Serial.printf(
        "REJECTED command from %02X:%02X:%02X:%02X:%02X:%02X (not GATEWAY_MAC in .env)\n",
        mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  }

  CommandFrame frame;
  if (xQueueReceive(commands, &frame, 0))
    startCommand(frame);

  if (window.expired(millis()))
  {
    setPowerPercent(0);
    window.stop();
    Serial.println("COMMAND FINISHED");
    sendStatus("DONE");
  }

  beacon();

  delay(10);
}
