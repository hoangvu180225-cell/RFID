-- ==========================================================
-- HỆ THỐNG KIỂM SOÁT RA VÀO BẰNG THẺ RFID (NHÓM 13)
-- Database Schema chuẩn MySQL 8.0+
-- ==========================================================

CREATE DATABASE IF NOT EXISTS rfid_access_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE rfid_access_db;

-- 1. Bảng Users (Thông tin người dùng & tài khoản quản trị)
CREATE TABLE IF NOT EXISTS Users (
  user_id INT AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(100) NOT NULL,
  user_code VARCHAR(50) NOT NULL UNIQUE,
  email VARCHAR(100) NOT NULL UNIQUE,
  phone VARCHAR(20) NULL,
  password_hash VARCHAR(255) NULL COMMENT 'Dùng cho tài khoản đăng nhập Web Dashboard',
  role ENUM('ADMIN', 'OPERATOR', 'USER') NOT NULL DEFAULT 'USER',
  status ENUM('ACTIVE', 'LOCKED', 'INACTIVE') NOT NULL DEFAULT 'ACTIVE',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2. Bảng RFID_Cards (Quản lý thẻ RFID)
CREATE TABLE IF NOT EXISTS RFID_Cards (
  card_id INT AUTO_INCREMENT PRIMARY KEY,
  card_uid VARCHAR(32) NOT NULL UNIQUE COMMENT 'Chuỗi Hex viết hoa, VD: A1B2C3D4',
  user_id INT NOT NULL,
  card_type VARCHAR(30) NOT NULL DEFAULT 'Mifare 1K',
  issue_date DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expiry_date DATETIME NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT fk_cards_user FOREIGN KEY (user_id) REFERENCES Users(user_id) ON DELETE CASCADE
);

-- 3. Bảng Devices (Thiết bị đầu đọc ESP32 & Cửa kiểm soát)
CREATE TABLE IF NOT EXISTS Devices (
  device_id VARCHAR(50) PRIMARY KEY,
  device_name VARCHAR(100) NOT NULL,
  location VARCHAR(150) NOT NULL,
  mac_address VARCHAR(20) NOT NULL UNIQUE,
  ip_address VARCHAR(45) NULL,
  open_duration INT NOT NULL DEFAULT 3 COMMENT 'Thời gian mở chốt (1-10 giây)',
  status ENUM('ONLINE', 'OFFLINE', 'ERROR') NOT NULL DEFAULT 'OFFLINE',
  last_ping DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 4. Bảng Access_Rules (Phân quyền ra vào theo khung giờ)
CREATE TABLE IF NOT EXISTS Access_Rules (
  rule_id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  card_id INT NULL,
  device_id VARCHAR(50) NOT NULL,
  start_time TIME NOT NULL DEFAULT '00:00:00',
  end_time TIME NOT NULL DEFAULT '23:59:59',
  days_of_week VARCHAR(20) NOT NULL DEFAULT '1,2,3,4,5,6,7',
  weekly_schedule JSON NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  INDEX idx_rules_user (user_id),
  CONSTRAINT fk_rules_user FOREIGN KEY (user_id) REFERENCES Users(user_id) ON DELETE CASCADE,
  CONSTRAINT fk_rules_card FOREIGN KEY (card_id) REFERENCES RFID_Cards(card_id) ON DELETE CASCADE,
  CONSTRAINT fk_rules_device FOREIGN KEY (device_id) REFERENCES Devices(device_id) ON DELETE CASCADE
);

-- 5. Bảng Access_Logs (Nhật ký lịch sử ra vào)
CREATE TABLE IF NOT EXISTS Access_Logs (
  log_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  card_uid VARCHAR(32) NOT NULL,
  user_id INT NULL,
  device_id VARCHAR(50) NOT NULL,
  timestamp DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  access_granted BOOLEAN NOT NULL,
  reason VARCHAR(150) NULL,
  is_offline_sync BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT fk_logs_user FOREIGN KEY (user_id) REFERENCES Users(user_id) ON DELETE SET NULL,
  CONSTRAINT fk_logs_device FOREIGN KEY (device_id) REFERENCES Devices(device_id) ON DELETE CASCADE
);

-- Index tối ưu truy vấn lọc nhật ký trên Dashboard
CREATE INDEX idx_logs_timestamp ON Access_Logs(timestamp);
CREATE INDEX idx_logs_card_uid ON Access_Logs(card_uid);

-- ==========================================================
-- DỮ LIỆU MẪU ĐỂ TEST ĐỘC LẬP
-- ==========================================================

-- Tài khoản Admin & User mẫu (password_hash mẫu cần hash bằng bcrypt khi chạy thật)
INSERT INTO Users (full_name, user_code, email, phone, password_hash, role, status) VALUES
('Admin', '20235295', 'admin@hust.edu.vn', '0900000001', '$2b$10$examplehashforadmin123', 'ADMIN', 'ACTIVE'),
('Phan Hoang Vu', '20235462', 'vu@hust.edu.vn', '0900000002', NULL, 'USER', 'ACTIVE'),
('Nguyen Duy Vuong', '20235463', 'vuong@hust.edu.vn', '0900000003', NULL, 'USER', 'LOCKED');

-- Thiết bị đầu đọc mẫu
INSERT INTO Devices (device_id, device_name, location, mac_address, ip_address, open_duration, status) VALUES
('DOOR_01', 'Cửa chính Lab B1-302', 'Tòa B1 - Phòng 302', 'AA:BB:CC:DD:EE:01', '192.168.1.50', 3, 'ONLINE');

-- Thẻ RFID mẫu (Thay bằng UID thật đọc được từ RC522 khi lắp mạch)
INSERT INTO RFID_Cards (card_uid, user_id, card_type, is_active) VALUES
('A1B2C3D4', 1, 'Mifare 1K', TRUE),
('11223344', 2, 'Mifare 1K', TRUE),
('99887766', 3, 'Mifare 1K', FALSE);

-- Quy tắc phân quyền mẫu
INSERT INTO Access_Rules (user_id, device_id, start_time, end_time, is_enabled) VALUES
(1, 'DOOR_01', '00:00:00', '23:59:59', TRUE),
(2, 'DOOR_01', '07:00:00', '18:00:00', TRUE);

