/*
 * RFID + Fingerprint Attendance Terminal  (ESP32 + Google Sheets)
 * ----------------------------------------------------------------
 * Based on the Viral Science RFID / Google Sheets attendance sketches.
 *
 * Flow
 *   1. PIR sees motion  -> LCD turns on and stays on for 5 minutes after the last motion.
 *   2. Person taps RFID card, then places a finger on the AS608.
 *   3. The ESP32 sends  card UID + fingerprint ID  to the Google Apps Script web app.
 *        card + finger match      -> ACCESS GRANTED (green LED, 1 s high tone), attendance logged
 *        known card, wrong finger -> ACCESS DENIED  (red LED, 2 s low tone), logged
 *        unknown card AND unknown finger -> request sent to the admin page;
 *           admin approves -> the terminal enrolls the finger (2 scans) and logs the person in
 *           admin denies   -> ACCESS DENIED
 *
 * Libraries (Library Manager):
 *   MFRC522                        by GithubCommunity / miguelbalboa
 *   LiquidCrystal I2C              by Frank de Brabander
 *   Adafruit Fingerprint Sensor Library
 * Board: "ESP32 Dev Module" (Arduino-ESP32 core 2.x or 3.x)
 *
 * Wiring (ESP32 DevKit, 30/38-pin)
 *   RC522  SDA/SS->5  SCK->18  MOSI->23  MISO->19  RST->4  3.3V  GND   (3.3 V only!)
 *   LCD I2C  SDA->21  SCL->22  VCC->5V  GND
 *   AS608   sensor TX->27  sensor RX->33  VCC->3.3V  GND   (check your module's voltage rating)
 *   HC-SR501 OUT->13  VCC->5V (VIN)  GND
 *   Piezo (PASSIVE) +->14  -  ->GND
 *   RGB LED  R->25 via 220R,  G->26 via 220R,  common cathode->GND  (blue leg unused)
 *   Yellow LED  ->32 via 220R -> GND
 *   (GPIO16/17 are NOT used, so this works on 30-pin boards that don't expose them.)
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <SPI.h>
#include <Wire.h>
#include <MFRC522.h>
#include <LiquidCrystal_I2C.h>
#include <Adafruit_Fingerprint.h>

// ======================= EDIT THESE =======================
#define WIFI_SSID      "YOUR SSID HERE"
#define WIFI_PASSWORD  "PASSWORD HERE"
// Web app URL from Apps Script > Deploy > Manage deployments (ends in /exec)
const char* SCRIPT_URL = "https://script.google.com/macros/s/AKfycbyNczjDV7PJGD8RVErtUgP3JS7zvcaBW227QaPuCQBO70AtCOWmD0zOa01XxAYbiwY/exec";
// The DEVICE_KEY printed in the Apps Script log when you ran setup()
const char* DEVICE_KEY = "f040ae6ef8274131bff1";

#define LCD_ADDR 0x27            // try 0x3F if the LCD stays blank
#define RGB_COMMON_ANODE false   // set true if your RGB LED is common-anode
// ==========================================================

// ---- pins ----
#define RFID_SS      5
#define RFID_RST     4
#define PIR_PIN      13
#define BUZZER_PIN   14
#define LED_R        25
#define LED_G        26
#define LED_YELLOW   32
#define FP_RX        27          // ESP32 receives here  <- AS608 TX
#define FP_TX        33          // ESP32 transmits here -> AS608 RX
#define BUZZER_CH    0           // only used with core 2.x

// ---- timings & tones ----
const uint32_t SCREEN_ON_MS    = 5UL * 60UL * 1000UL;  // LCD stays on 5 min after last motion
const uint32_t FINGER_WAIT_MS  = 15000;                // time to place a finger after the card
const uint32_t ADMIN_WAIT_MS   = 120000;               // how long to wait for the admin's decision
const uint32_t POLL_MS         = 3000;                 // how often to ask the server
const uint16_t TONE_GRANTED_HZ = 2500, TONE_GRANTED_MS = 1000;   // high tune, 1 s
const uint16_t TONE_DENIED_HZ  = 400,  TONE_DENIED_MS  = 2000;   // low tune, 2 s

MFRC522 mfrc522(RFID_SS, RFID_RST);
LiquidCrystal_I2C lcd(LCD_ADDR, 16, 2);
Adafruit_Fingerprint finger(&Serial2);   // Serial2 is remapped to FP_RX / FP_TX in setup()

bool screenOn = true;
bool promptShown = false;
uint32_t lastMotionMs = 0;

enum FpResult { FP_FOUND, FP_NOT_FOUND, FP_TIMEOUT, FP_ERROR };

/* ===================== small helpers ===================== */

String pad16(String s) {
  while (s.length() < 16) s += ' ';
  return s.substring(0, 16);
}

void lcdShow(String l1, String l2 = "") {
  lcd.setCursor(0, 0); lcd.print(pad16(l1));
  lcd.setCursor(0, 1); lcd.print(pad16(l2));
  Serial.println("[LCD] " + l1 + " | " + l2);
}

void rgb(bool r, bool g) {
  digitalWrite(LED_R, RGB_COMMON_ANODE ? !r : r);
  digitalWrite(LED_G, RGB_COMMON_ANODE ? !g : g);
}

void buzzerBegin() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(BUZZER_PIN, 2000, 8);
#else
  ledcSetup(BUZZER_CH, 2000, 8);
  ledcAttachPin(BUZZER_PIN, BUZZER_CH);
#endif
}

void beep(uint16_t hz, uint16_t ms) {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWriteTone(BUZZER_PIN, hz);
  delay(ms);
  ledcWriteTone(BUZZER_PIN, 0);
#else
  ledcWriteTone(BUZZER_CH, hz);
  delay(ms);
  ledcWriteTone(BUZZER_CH, 0);
#endif
}

void blinkYellow(int times, int ms) {
  for (int i = 0; i < times; i++) {
    digitalWrite(LED_YELLOW, LOW);  delay(ms);
    digitalWrite(LED_YELLOW, HIGH); delay(ms);
  }
}

// Green + high tone (1 s)  or  red + low tone (2 s), with the message on the LCD.
void showResult(bool granted, String line1, String line2) {
  lcdShow(line1, line2);
  if (granted) {
    rgb(false, true);
    beep(TONE_GRANTED_HZ, TONE_GRANTED_MS);
  } else {
    rgb(true, false);
    beep(TONE_DENIED_HZ, TONE_DENIED_MS);
  }
  delay(800);
  rgb(false, false);
}

// "A|B|C" -> field by index
String field(const String& s, int idx) {
  int start = 0;
  for (int i = 0; i < idx; i++) {
    int p = s.indexOf('|', start);
    if (p < 0) return "";
    start = p + 1;
  }
  int end = s.indexOf('|', start);
  return end < 0 ? s.substring(start) : s.substring(start, end);
}

/* ===================== screen / PIR ===================== */

void screenWake() {
  lcd.display();
  lcd.backlight();
  screenOn = true;
  promptShown = false;
}

void screenSleep() {
  lcd.clear();
  lcd.noBacklight();
  lcd.noDisplay();
  screenOn = false;
}

void handleScreen() {
  uint32_t now = millis();
  if (digitalRead(PIR_PIN) == HIGH) {
    lastMotionMs = now;
    if (!screenOn) screenWake();
  } else if (screenOn && now - lastMotionMs >= SCREEN_ON_MS) {
    screenSleep();
  }
}

/* ===================== WiFi / HTTP ===================== */

bool connectWifi(uint32_t timeoutMs) {
  if (WiFi.status() == WL_CONNECTED) return true;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < timeoutMs) delay(250);
  return WiFi.status() == WL_CONNECTED;
}

// Returns the server's text reply, or "" on any network error.
String httpGet(const String& query) {
  if (!connectWifi(10000)) return "";
  WiFiClientSecure client;
  client.setInsecure();                     // same shortcut as the original sketch: no certificate check
  HTTPClient https;
  https.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);   // Apps Script answers with a redirect
  https.setTimeout(15000);
  String url = String(SCRIPT_URL) + "?key=" + DEVICE_KEY + "&" + query;
  if (!https.begin(client, url)) return "";
  int code = https.GET();
  String body = (code == 200) ? https.getString() : "";
  Serial.printf("[HTTP] %d  %s\n", code, body.c_str());
  https.end();
  body.trim();
  return body;
}

void networkError() {
  lcdShow("Server error", "Check WiFi");
  blinkYellow(3, 200);
  delay(1200);
}

/* ===================== RFID ===================== */

String readUid() {
  String s = "";
  for (byte i = 0; i < mfrc522.uid.size; i++) {
    if (mfrc522.uid.uidByte[i] < 0x10) s += "0";
    s += String(mfrc522.uid.uidByte[i], HEX);
  }
  s.toUpperCase();
  return s;
}

/* ===================== fingerprint ===================== */

// Waits for a finger and converts it into the sensor's character buffer 'slot' (1 or 2).
bool captureToSlot(uint8_t slot, uint32_t timeoutMs, String l1, String l2) {
  lcdShow(l1, l2);
  uint32_t t0 = millis();
  while (millis() - t0 < timeoutMs) {
    uint8_t p = finger.getImage();
    if (p == FINGERPRINT_NOFINGER) { delay(50); continue; }
    if (p != FINGERPRINT_OK)       { delay(100); continue; }
    lcdShow("Scanning...", "Hold still");
    if (finger.image2Tz(slot) == FINGERPRINT_OK) return true;
    lcdShow("Bad scan,", "try again");
    delay(900);
    lcdShow(l1, l2);
  }
  return false;
}

void waitFingerRemoved(uint32_t timeoutMs) {
  uint32_t t0 = millis();
  while (millis() - t0 < timeoutMs) {
    if (finger.getImage() == FINGERPRINT_NOFINGER) return;
    delay(100);
  }
}

// Scan a finger and search it among the templates stored on the AS608.
FpResult scanFinger(uint32_t timeoutMs, uint16_t& id) {
  id = 0;
  if (!captureToSlot(1, timeoutMs, "Place finger", "on the sensor")) return FP_TIMEOUT;
  uint8_t p = finger.fingerFastSearch();
  if (p == FINGERPRINT_OK)       { id = finger.fingerID; return FP_FOUND; }
  if (p == FINGERPRINT_NOTFOUND) { return FP_NOT_FOUND; }
  return FP_ERROR;
}

/* ===================== enrollment (after admin approval) ===================== */

void enrollFail(const String& req, String reason) {
  httpGet("action=cancel&req=" + req);
  showResult(false, "Enroll failed", reason);
}

void enrollFlow(const String& req, const String& name, uint16_t newId) {
  lcdShow("Approved!", "Starting enroll");
  delay(1500);

  for (int attempt = 0; attempt < 3; attempt++) {
    if (!captureToSlot(1, 20000, "Enroll scan 1/2", "Place finger")) { enrollFail(req, "No finger"); return; }
    lcdShow("Remove finger", "from the sensor");
    waitFingerRemoved(10000);
    delay(500);

    if (!captureToSlot(2, 20000, "Enroll scan 2/2", "Use SAME finger")) { enrollFail(req, "No finger"); return; }

    lcdShow("Saving...", "Please wait");
    uint8_t p = finger.createModel();
    if (p == FINGERPRINT_ENROLLMISMATCH) {
      lcdShow("Fingers differ", "Try again");
      waitFingerRemoved(10000);
      delay(1200);
      continue;
    }
    if (p != FINGERPRINT_OK) { enrollFail(req, "Sensor error"); return; }

    p = finger.storeModel(newId);
    if (p != FINGERPRINT_OK) { enrollFail(req, "Sensor memory"); return; }

    String resp = httpGet("action=enrolled&req=" + req + "&fid=" + String(newId));
    if (field(resp, 0) == "OK") {
      lcdShow("Enrolled!", name);
      delay(1500);
      showResult(true, "ACCESS GRANTED", name);
    } else {
      finger.deleteModel(newId);          // keep sensor and sheet in sync
      enrollFail(req, "Server error");
    }
    return;
  }
  enrollFail(req, "Too many tries");
}

/* ===================== waiting for the admin ===================== */

void pendingFlow(const String& req) {
  lcdShow("Unknown card &", "fingerprint");
  delay(1500);
  lcdShow("Sent to admin", "for approval");
  delay(1500);

  uint32_t t0 = millis();
  while (millis() - t0 < ADMIN_WAIT_MS) {
    String resp = httpGet("action=status&req=" + req);
    String st = field(resp, 0);

    if (st == "APPROVED") {
      digitalWrite(LED_YELLOW, HIGH);
      uint16_t fid = (uint16_t) field(resp, 2).toInt();
      enrollFlow(req, field(resp, 1), fid);
      return;
    }
    if (st == "DENIED") {
      digitalWrite(LED_YELLOW, HIGH);
      showResult(false, "ACCESS DENIED", "Admin declined");
      return;
    }
    if (st == "EXPIRED" || st.startsWith("ERR")) break;

    // still PENDING (or a network hiccup): blink yellow and show a countdown
    uint32_t w = millis();
    while (millis() - w < POLL_MS) {
      digitalWrite(LED_YELLOW, (millis() / 400) % 2);
      long left = (long)(ADMIN_WAIT_MS - (millis() - t0)) / 1000;
      if (left < 0) left = 0;
      lcdShow("Awaiting admin", "Timeout in " + String(left) + "s");
      delay(150);
    }
  }
  digitalWrite(LED_YELLOW, HIGH);
  httpGet("action=cancel&req=" + req);
  lcdShow("No admin reply", "Try again later");
  delay(2500);
}

/* ===================== attendance check ===================== */

void attendanceFlow(const String& uid) {
  Serial.println("Card UID: " + uid);
  lcdShow("Card read OK", "Place finger...");
  delay(800);

  uint16_t fid = 0;
  FpResult r = scanFinger(FINGER_WAIT_MS, fid);
  if (r == FP_TIMEOUT) { lcdShow("No finger found", "Scan card again"); delay(2000); return; }
  if (r == FP_ERROR)   { lcdShow("Sensor error", "Try again");        delay(2000); return; }

  lcdShow("Verifying...", "Please wait");
  String resp = httpGet("action=verify&uid=" + uid + "&fid=" + String(fid) + "&v=2");   // v=2: this firmware understands ALREADY
  String st = field(resp, 0);

  if (st == "GRANTED") {
    bool timeOut = (field(resp, 2) == "OUT");       // second scan of the day = leaving class
    showResult(true, timeOut ? "SIGNED OUT" : "ACCESS GRANTED", field(resp, 1));
  }
  else if (st == "ALREADY") {                       // signed in within the lockout window: no tone, no second log
    lcdShow("Attendance", "already recorded");
    blinkYellow(3, 200);
    delay(1500);
  }
  else if (st == "DENIED")  showResult(false, "ACCESS DENIED",  field(resp, 1));
  else if (st == "PENDING") pendingFlow(field(resp, 1));
  else                      networkError();
}

/* ===================== setup / loop ===================== */

void setup() {
  Serial.begin(115200);

  pinMode(LED_R, OUTPUT);
  pinMode(LED_G, OUTPUT);
  pinMode(LED_YELLOW, OUTPUT);
  pinMode(PIR_PIN, INPUT);
  rgb(false, false);
  digitalWrite(LED_YELLOW, HIGH);          // yellow = powered / ready
  buzzerBegin();

  Wire.begin(21, 22);
  lcd.init();
  lcd.backlight();
  lcdShow("Starting up...");

  SPI.begin(18, 19, 23, RFID_SS);
  mfrc522.PCD_Init();

  // Start the sensor UART on our own pins. finger.begin() is skipped on purpose:
  // it would restart Serial2 on the default GPIO16/17.
  Serial2.begin(57600, SERIAL_8N1, FP_RX, FP_TX);
  delay(1000);
  while (!finger.verifyPassword()) {
    lcdShow("Fingerprint err", "Check wiring");
    blinkYellow(2, 300);
    delay(1500);
  }

  lcdShow("Connecting WiFi", "Please wait...");
  while (!connectWifi(20000)) {
    lcdShow("WiFi failed", "Retrying...");
    delay(1500);
  }
  Serial.println("IP: " + WiFi.localIP().toString());

  lcdShow("System ready", "PIR warming up");
  delay(1500);
  lastMotionMs = millis();                 // start the 5-minute screen timer
}

void loop() {
  handleScreen();
  if (!screenOn) { delay(100); return; }   // terminal asleep: waiting for motion

  if (!promptShown) {
    lcdShow("Scan your card", "on the reader");
    promptShown = true;
  }

  if (!mfrc522.PICC_IsNewCardPresent() || !mfrc522.PICC_ReadCardSerial()) {
    delay(30);
    return;
  }

  String uid = readUid();
  mfrc522.PICC_HaltA();
  mfrc522.PCD_StopCrypto1();

  attendanceFlow(uid);

  lastMotionMs = millis();                 // someone just used it: keep the screen on
  promptShown = false;
}
