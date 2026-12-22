# Hệ thống Kiểm soát Ra vào bằng Thẻ RFID (Nhóm 13)

Dự án đã được dựng sẵn toàn bộ phần mềm + Firmware hỗ trợ **chế độ giả lập** trên ESP32 thật (`SIMULATION_MODE = true`) để bạn có thể chạy và test ngay trước khi mua đủ linh kiện ngoài (RC522, Relay, Khóa Solenoid).

## Cấu trúc thư mục
- `docker-compose.yml` + `mosquitto/mosquitto.conf`: Chạy MySQL 8.0 (tự động nạp `schema.sql`) và Mosquitto MQTT Broker.
- `schema.sql`: Script khởi tạo 5 bảng CSDL MySQL và dữ liệu mẫu (`DOOR_01`, tài khoản Admin, thẻ mẫu).
- `backend/`: Server Node.js (Express + MySQL + MQTT + Socket.IO + JWT) phục vụ API và Web Dashboard.
- `frontend/`: Giao diện Web Dashboard quản trị (Realtime Logs, Quản lý User/Thẻ, Phân quyền khung giờ, Xuất CSV).
- `firmware/esp32_rfid_access/esp32_rfid_access.ino`: Code ESP32 hỗ trợ cả chế độ giả lập (nhập UID từ Serial Monitor / nút BOOT) và chế độ phần cứng thật.

## Hướng dẫn chạy thử ngay hôm nay (3 bước)

### Bước 1: Khởi động MySQL & Mosquitto MQTT Broker
Mở terminal tại thư mục gốc dự án và chạy:
```powershell
docker compose up -d
```
*(Đợi khoảng 10–15 giây lần đầu để MySQL khởi tạo database `rfid_access_db` từ `schema.sql`.)*

### Bước 2: Chạy Backend + Web Dashboard
```powershell
cd backend
npm start
```
Mở trình duyệt vào **http://localhost:3001** và đăng nhập:
- **Email:** `admin@hust.edu.vn`
- **Mật khẩu:** `admin123`

### Bước 3: Nạp Firmware giả lập lên ESP32
1. Mở file `firmware/esp32_rfid_access/esp32_rfid_access.ino` bằng Arduino IDE.
2. Cài 3 thư viện trong Library Manager: `MFRC522`, `PubSubClient`, `ArduinoJson`.
3. Sửa `WIFI_SSID`, `WIFI_PASSWORD`, và `MQTT_HOST` (địa chỉ IPv4 LAN của máy tính chạy Docker/Backend, xem bằng lệnh `ipconfig`).
4. Giữ nguyên `#define SIMULATION_MODE true` rồi nạp lên ESP32.
5. Mở **Serial Monitor (115200 baud)**:
   - Gõ `A1B2C3D4` rồi nhấn Enter (hoặc bấm nút **BOOT** trên ESP32) để giả lập quẹt thẻ hợp lệ → đèn LED trên ESP32 sáng 3s và Web Dashboard nhảy log realtime.
   - Gõ `99887766` để test thẻ bị khóa, hoặc gõ mã lạ quá 3 lần để test cảnh báo xâm nhập.
   - Thử tắt Mosquitto (`docker stop rfid_mosquitto`) quá 15 giây rồi gõ `A1B2C3D4` để test chế độ **Offline**, sau đó bật lại (`docker start rfid_mosquitto`) để xem log tự đồng bộ bù.

> **Khi mua đủ linh kiện ngoài:** Cắm dây theo bảng chân trong `Huong_Dan_Thuc_Hien_De_Tai_RFID.pdf`, đổi `#define SIMULATION_MODE false` trong file `.ino` và nạp lại lên ESP32 là xong!

