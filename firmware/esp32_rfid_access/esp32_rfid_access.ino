/*
 * HỆ THỐNG KIỂM SOÁT RA VÀO BẰNG THẺ RFID - FIRMWARE ESP32 (NHÓM 13)
 * Hỗ trợ 2 chế độ:
 *   - SIMULATION_MODE = true : Chưa cần RC522/Relay/Khóa. Nhập UID qua Serial Monitor
 *                              hoặc nhấn nút BOOT (GPIO 0) để giả lập quẹt thẻ.
 *   - SIMULATION_MODE = false: Chạy với phần cứng thật (RC522 SPI, Relay, LED, Buzzer).
 */

#define SIMULATION_MODE false  // Đổi thành false khi đã lắp đủ phần cứng

#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <LittleFS.h>
#include <time.h>

#if !SIMULATION_MODE
  #include <SPI.h>
  #include <MFRC522.h>
#endif

// ==================== CẤU HÌNH MẠNG & THIẾT BỊ ====================
const char* WIFI_SSID     = "3 Chang Linh Ngu Lam";
const char* WIFI_PASSWORD = "36363636";
const char* MQTT_HOST     = "192.168.1.146"; // IP Wi-Fi LAN máy tính chạy Backend/Mosquitto
const int   MQTT_PORT     = 1883;
const char* MQTT_USER     = "";              // Để trống nếu allow_anonymous true
const char* MQTT_PASS     = "";
const char* DEVICE_ID     = "DOOR_01";

// ==================== CHÂN PHẦN CỨNG ====================
#define PIN_ONBOARD_LED 2   // LED có sẵn trên ESP32 DevKit V1
#define PIN_BOOT_BTN    0   // Nút BOOT trên mạch (dùng giả lập quẹt thẻ)
#define PIN_RELAY       26
#define PIN_LED_GREEN   27
#define PIN_LED_RED     14
#define PIN_BUZZER      25

#if !SIMULATION_MODE
  #define SS_PIN  5
  #define RST_PIN 22
  MFRC522 mfrc522(SS_PIN, RST_PIN);
#endif

// ==================== MQTT TOPICS ====================
const char* TOPIC_REQ          = "iot/rfid/access/request";
const char* TOPIC_OFFLINE_SYNC = "iot/rfid/access/offline_sync";
String topicResp               = String("iot/rfid/access/response/") + DEVICE_ID;
String topicSync               = String("iot/rfid/device/sync/") + DEVICE_ID;
String topicHeartbeat          = String("iot/rfid/device/heartbeat/") + DEVICE_ID;

// ==================== BIẾN TOÀN CỤC ====================
WiFiClient espClient;
PubSubClient mqtt(espClient);

const char* WHITELIST_FILE    = "/whitelist.json";
const char* OFFLINE_LOGS_FILE = "/offline_logs.json";

unsigned long lastReconnectAttempt = 0;
unsigned long lastHeartbeat        = 0;
unsigned long disconnectedSince    = 0;
bool isOfflineMode                 = false;
int consecutiveFailCount           = 0;

// ==================== HÀM TIỆN ÍCH THỜI GIAN ====================
String getIsoTimestamp() {
  struct tm timeinfo;
  if (getLocalTime(&timeinfo, 50)) {
    char buf[25];
    strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &timeinfo);
    return String(buf);
  }
  return String("1970-01-01T00:00:00Z");
}

String getCurrentTimeHMS() {
  struct tm timeinfo;
  if (getLocalTime(&timeinfo, 50)) {
    char buf[10];
    strftime(buf, sizeof(buf), "%H:%M:%S", &timeinfo);
    return String(buf);
  }
  return String("12:00:00");
}

// ==================== ĐIỀU KHIỂN CHẤP HÀNH ====================
void grantAccess(int durationSec, const char* reason) {
  consecutiveFailCount = 0;
  Serial.printf("[ACCESS GRANTED] %s -> Mở khóa trong %d giây\n", reason, durationSec);

  digitalWrite(PIN_ONBOARD_LED, HIGH);
  digitalWrite(PIN_LED_GREEN, HIGH);
  digitalWrite(PIN_LED_RED, LOW);
  digitalWrite(PIN_RELAY, HIGH);

  // Bíp ngắn 150ms
  digitalWrite(PIN_BUZZER, HIGH);
  delay(150);
  digitalWrite(PIN_BUZZER, LOW);

  delay((unsigned long)durationSec * 1000UL);

  digitalWrite(PIN_RELAY, LOW);
  digitalWrite(PIN_LED_GREEN, LOW);
  digitalWrite(PIN_ONBOARD_LED, LOW);
}

void denyAccess(const char* reason) {
  consecutiveFailCount++;
  Serial.printf("[ACCESS DENIED] %s (Sai liên tiếp: %d)\n", reason, consecutiveFailCount);

  digitalWrite(PIN_LED_GREEN, LOW);
  digitalWrite(PIN_RELAY, LOW);

  if (consecutiveFailCount > 3) {
    Serial.println("[ALERT] Phát hiện quẹt sai > 3 lần liên tiếp! Kích hoạt báo động!");
    for (int i = 0; i < 5; i++) {
      digitalWrite(PIN_LED_RED, HIGH);
      digitalWrite(PIN_ONBOARD_LED, HIGH);
      digitalWrite(PIN_BUZZER, HIGH);
      delay(150);
      digitalWrite(PIN_LED_RED, LOW);
      digitalWrite(PIN_ONBOARD_LED, LOW);
      digitalWrite(PIN_BUZZER, LOW);
      delay(100);
    }
    consecutiveFailCount = 0; // Reset bộ đếm sau khi đã phát cảnh báo
  } else {
    digitalWrite(PIN_LED_RED, HIGH);
    digitalWrite(PIN_BUZZER, HIGH);
    delay(400);
    digitalWrite(PIN_BUZZER, LOW);
    delay(600);
    digitalWrite(PIN_LED_RED, LOW);
  }
}

// ==================== LƯU TRỮ OFFLINE (LittleFS) ====================
void initLittleFS() {
  if (!LittleFS.begin(true)) {
    Serial.println("[FS] Lỗi khởi tạo LittleFS!");
    return;
  }
  if (!LittleFS.exists(WHITELIST_FILE)) {
    File f = LittleFS.open(WHITELIST_FILE, "w");
    if (f) {
      f.print("{\"open_duration\":3,\"whitelist\":[{\"uid\":\"A1B2C3D4\",\"start\":\"00:00:00\",\"end\":\"23:59:59\"}]}");
      f.close();
    }
  }
  if (!LittleFS.exists(OFFLINE_LOGS_FILE)) {
    File f = LittleFS.open(OFFLINE_LOGS_FILE, "w");
    if (f) {
      f.print("[]");
      f.close();
    }
  }
  Serial.println("[FS] LittleFS sẵn sàng.");
}

bool checkLocalWhitelist(const String& uid, int& openDuration) {
  File f = LittleFS.open(WHITELIST_FILE, "r");
  if (!f) return false;

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) return false;

  openDuration = doc["open_duration"] | 3;
  String nowHMS = getCurrentTimeHMS();

  JsonArray list = doc["whitelist"].as<JsonArray>();
  for (JsonObject item : list) {
    String itemUid = item["uid"] | "";
    if (itemUid.equalsIgnoreCase(uid)) {
      String startT = item["start"] | "00:00:00";
      String endT   = item["end"]   | "23:59:59";
      if (nowHMS >= startT && nowHMS <= endT) {
        return true;
      }
    }
  }
  return false;
}

void appendOfflineLog(const String& uid, bool granted) {
  File f = LittleFS.open(OFFLINE_LOGS_FILE, "r");
  JsonDocument doc;
  if (f) {
    deserializeJson(doc, f);
    f.close();
  }
  JsonArray arr = doc.is<JsonArray>() ? doc.as<JsonArray>() : doc.to<JsonArray>();

  if (arr.size() >= 500) {
    arr.remove(0); // Giới hạn 500 bản ghi đệm
  }

  JsonObject entry = arr.add<JsonObject>();
  entry["card_uid"]  = uid;
  entry["timestamp"] = getIsoTimestamp();
  entry["granted"]   = granted;
  entry["tag"]       = "OFFLINE_SWIPE";

  File fw = LittleFS.open(OFFLINE_LOGS_FILE, "w");
  if (fw) {
    serializeJson(doc, fw);
    fw.close();
  }
  Serial.printf("[OFFLINE] Đã lưu đệm log cho thẻ %s (Tổng đệm: %d)\n", uid.c_str(), arr.size());
}

void syncOfflineLogsToServer() {
  if (!mqtt.connected()) return;
  File f = LittleFS.open(OFFLINE_LOGS_FILE, "r");
  if (!f) return;

  JsonDocument logsDoc;
  DeserializationError err = deserializeJson(logsDoc, f);
  f.close();
  if (err || !logsDoc.is<JsonArray>() || logsDoc.as<JsonArray>().size() == 0) return;

  JsonDocument payload;
  payload["device_id"] = DEVICE_ID;
  payload["logs"]      = logsDoc.as<JsonArray>();

  String out;
  serializeJson(payload, out);
  if (mqtt.publish(TOPIC_OFFLINE_SYNC, out.c_str())) {
    Serial.printf("[SYNC] Đã đồng bộ bù %d bản ghi Offline lên Server.\n", logsDoc.as<JsonArray>().size());
    File fw = LittleFS.open(OFFLINE_LOGS_FILE, "w");
    if (fw) {
      fw.print("[]");
      fw.close();
    }
  }
}

// ==================== XỬ LÝ MQTT ====================
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String msg;
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];
  String topicStr(topic);

  if (topicStr == topicResp) {
    JsonDocument doc;
    if (deserializeJson(doc, msg) == DeserializationError::Ok) {
      bool granted     = doc["granted"] | false;
      int duration     = doc["open_duration"] | 3;
      const char* rsn  = doc["reason"] | "";
      if (granted) grantAccess(duration, rsn);
      else denyAccess(rsn);
    }
  } else if (topicStr == topicSync) {
    File fw = LittleFS.open(WHITELIST_FILE, "w");
    if (fw) {
      fw.print(msg);
      fw.close();
      Serial.println("[SYNC] Đã cập nhật Whitelist mới vào Flash.");
    }
  }
}

void ensureConnections() {
  if (WiFi.status() != WL_CONNECTED) {
    if (disconnectedSince == 0) disconnectedSince = millis();
  } else if (!mqtt.connected()) {
    if (disconnectedSince == 0) disconnectedSince = millis();
    if (millis() - lastReconnectAttempt > 5000) {
      lastReconnectAttempt = millis();
      Serial.print("[MQTT] Đang kết nối Broker... ");
      bool ok = (strlen(MQTT_USER) > 0)
        ? mqtt.connect(DEVICE_ID, MQTT_USER, MQTT_PASS)
        : mqtt.connect(DEVICE_ID);
      if (ok) {
        Serial.println("THÀNH CÔNG!");
        mqtt.subscribe(topicResp.c_str());
        mqtt.subscribe(topicSync.c_str());
        disconnectedSince = 0;
        isOfflineMode = false;
        syncOfflineLogsToServer();
      } else {
        Serial.printf("Thất bại (rc=%d)\n", mqtt.state());
      }
    }
  } else {
    disconnectedSince = 0;
    isOfflineMode = false;
  }

  if (disconnectedSince > 0 && (millis() - disconnectedSince > 15000) && !isOfflineMode) {
    isOfflineMode = true;
    Serial.println("[MODE] Mất kết nối > 15s -> Tự động chuyển sang OFFLINE MODE!");
  }
}

void handleCardScan(String uid) {
  uid.trim();
  uid.toUpperCase();
  if (uid.length() == 0) return;

  Serial.printf("\n[SCAN] Phát hiện thẻ UID: %s (Mode: %s)\n",
                uid.c_str(), isOfflineMode ? "OFFLINE" : "ONLINE");

  if (!isOfflineMode && mqtt.connected()) {
    JsonDocument doc;
    doc["device_id"] = DEVICE_ID;
    doc["card_uid"]  = uid;
    doc["timestamp"] = getIsoTimestamp();
    String out;
    serializeJson(doc, out);
    mqtt.publish(TOPIC_REQ, out.c_str());
    Serial.println("[MQTT] Đã gửi yêu cầu xác thực lên Server...");
  } else {
    int duration = 3;
    bool granted = checkLocalWhitelist(uid, duration);
    appendOfflineLog(uid, granted);
    if (granted) grantAccess(duration, "Offline Whitelist OK");
    else denyAccess("Offline: Thẻ không có quyền hoặc ngoài giờ");
  }
}

// ==================== SETUP & LOOP ====================
void setup() {
  Serial.begin(115200);
  delay(500);

  pinMode(PIN_ONBOARD_LED, OUTPUT);
  pinMode(PIN_RELAY, OUTPUT);
  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_BOOT_BTN, INPUT_PULLUP);

  initLittleFS();

#if !SIMULATION_MODE
  SPI.begin();
  mfrc522.PCD_Init();
  Serial.println("[HW] Đã khởi tạo đầu đọc RFID-RC522.");
#else
  Serial.println("====================================================");
  Serial.println(" CHẾ ĐỘ GIẢ LẬP (SIMULATION_MODE = true)");
  Serial.println(" - Gõ UID thẻ vào Serial Monitor (VD: A1B2C3D4) + Enter");
  Serial.println(" - Hoặc bấm nút BOOT trên ESP32 để giả lập quẹt A1B2C3D4");
  Serial.println("====================================================");
#endif

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[WiFi] Đang kết nối tới %s", WIFI_SSID);
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 10000) {
    delay(300);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WiFi] Đã kết nối! IP: ");
    Serial.println(WiFi.localIP());
    configTime(7 * 3600, 0, "pool.ntp.org", "time.nist.gov");
  } else {
    Serial.println("[WiFi] Chưa kết nối được WiFi, sẽ tự thử lại...");
  }

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(2048);
  mqtt.setCallback(mqttCallback);
}

void loop() {
  ensureConnections();
  mqtt.loop();

  // Gửi Heartbeat mỗi 10 giây
  if (mqtt.connected() && millis() - lastHeartbeat > 10000) {
    lastHeartbeat = millis();
    JsonDocument hb;
    hb["device_id"] = DEVICE_ID;
    hb["ip"]        = WiFi.localIP().toString();
    hb["rssi"]      = WiFi.RSSI();
    String out;
    serializeJson(hb, out);
    mqtt.publish(topicHeartbeat.c_str(), out.c_str());
  }

#if SIMULATION_MODE
  if (Serial.available()) {
    String input = Serial.readStringUntil('\n');
    handleCardScan(input);
  }
  if (digitalRead(PIN_BOOT_BTN) == LOW) {
    delay(50);
    if (digitalRead(PIN_BOOT_BTN) == LOW) {
      handleCardScan("A1B2C3D4");
      while (digitalRead(PIN_BOOT_BTN) == LOW) delay(10);
    }
  }
#else
  if (mfrc522.PICC_IsNewCardPresent() && mfrc522.PICC_ReadCardSerial()) {
    String uid = "";
    for (byte i = 0; i < mfrc522.uid.size; i++) {
      if (mfrc522.uid.uidByte[i] < 0x10) uid += "0";
      uid += String(mfrc522.uid.uidByte[i], HEX);
    }
    mfrc522.PICC_HaltA();
    mfrc522.PCD_StopCrypto1();
    handleCardScan(uid);
  }
#endif
}

