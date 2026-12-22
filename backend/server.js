const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const http = require('http');
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const mqtt = require('mqtt');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../frontend')));

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'rfid_nhom13_secret_key_2026';

// ==================== KẾT NỐI MYSQL ====================
const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || 'rootpassword',
  database: process.env.DB_NAME || 'rfid_access_db',
  waitForConnections: true,
  connectionLimit: 10,
  allowPublicKeyRetrieval: true
});

// ==================== KẾT NỐI MQTT BROKER ====================
const mqttOptions = {};
if (process.env.MQTT_USER) {
  mqttOptions.username = process.env.MQTT_USER;
  mqttOptions.password = process.env.MQTT_PASS || '';
}
const mqttClient = mqtt.connect(process.env.MQTT_URL || 'mqtt://127.0.0.1:1883', mqttOptions);

mqttClient.on('connect', () => {
  console.log('[MQTT] Đã kết nối tới Broker.');
  mqttClient.subscribe([
    'iot/rfid/access/request',
    'iot/rfid/access/offline_sync',
    'iot/rfid/device/heartbeat/+'
  ]);
});

mqttClient.on('error', (err) => {
  console.error('[MQTT] Lỗi kết nối:', err.message);
});

// ==================== HÀM ĐỒNG BỘ WHITELIST ====================
async function syncWhitelistToDevice(deviceId) {
  if (!mqttClient.connected) return;
  try {
    const [[device]] = await pool.query(
      'SELECT open_duration FROM Devices WHERE device_id = ?',
      [deviceId]
    );
    const [rows] = await pool.query(
      `SELECT c.card_uid AS uid,
              TIME_FORMAT(r.start_time, '%H:%i:%s') AS start,
              TIME_FORMAT(r.end_time, '%H:%i:%s') AS end
       FROM RFID_Cards c
       JOIN Users u ON c.user_id = u.user_id
       JOIN Access_Rules r ON u.user_id = r.user_id
       WHERE r.device_id = ?
         AND r.is_enabled = TRUE
         AND c.is_active = TRUE
         AND u.status = 'ACTIVE'
         AND (c.expiry_date IS NULL OR c.expiry_date > NOW())`,
      [deviceId]
    );

    const payload = JSON.stringify({
      open_duration: device ? device.open_duration : 3,
      whitelist: rows
    });
    mqttClient.publish(`iot/rfid/device/sync/${deviceId}`, payload);
    console.log(`[SYNC] Đã đẩy ${rows.length} thẻ hợp lệ xuống ${deviceId}`);
  } catch (err) {
    console.error('[SYNC] Lỗi đồng bộ Whitelist:', err.message);
  }
}

async function syncAllDevices() {
  const [devices] = await pool.query('SELECT device_id FROM Devices');
  for (const d of devices) {
    await syncWhitelistToDevice(d.device_id);
  }
}

// ==================== XỬ LÝ TIN NHẮN MQTT ====================
mqttClient.on('message', async (topic, message) => {
  try {
    const data = JSON.parse(message.toString());

    // 1. Luồng quẹt thẻ Online
    if (topic === 'iot/rfid/access/request') {
      const deviceId = data.device_id || 'DOOR_01';
      const cardUid = String(data.card_uid || '').trim().toUpperCase();
      if (!cardUid) return;

      const [cards] = await pool.query(
        `SELECT c.card_id, c.is_active, c.expiry_date, u.user_id, u.full_name, u.status AS user_status
         FROM RFID_Cards c
         JOIN Users u ON c.user_id = u.user_id
         WHERE c.card_uid = ?`,
        [cardUid]
      );

      let granted = false;
      let reason = 'Thẻ chưa đăng ký trong hệ thống';
      let userId = null;
      let fullName = 'Khách lạ';
      let openDuration = 3;

      const [[device]] = await pool.query(
        'SELECT open_duration FROM Devices WHERE device_id = ?',
        [deviceId]
      );
      if (device) openDuration = device.open_duration;

      if (cards.length > 0) {
        const card = cards[0];
        userId = card.user_id;
        fullName = card.full_name;

        if (!card.is_active) {
          reason = 'Thẻ đang bị khóa';
        } else if (card.user_status !== 'ACTIVE') {
          reason = 'Tài khoản người dùng bị khóa';
        } else if (card.expiry_date && new Date(card.expiry_date) < new Date()) {
          reason = 'Thẻ đã hết hạn sử dụng';
        } else {
          const [rules] = await pool.query(
            `SELECT rule_id FROM Access_Rules
             WHERE user_id = ? AND device_id = ? AND is_enabled = TRUE
               AND CURTIME() BETWEEN start_time AND end_time`,
            [userId, deviceId]
          );
          if (rules.length > 0) {
            granted = true;
            reason = 'Hợp lệ';
          } else {
            reason = 'Không có quyền hoặc ngoài khung giờ cho phép';
          }
        }
      }

      const [insertRes] = await pool.query(
        `INSERT INTO Access_Logs (card_uid, user_id, device_id, access_granted, reason)
         VALUES (?, ?, ?, ?, ?)`,
        [cardUid, userId, deviceId, granted, reason]
      );

      mqttClient.publish(
        `iot/rfid/access/response/${deviceId}`,
        JSON.stringify({
          card_uid: cardUid,
          granted,
          open_duration: openDuration,
          reason
        })
      );

      io.emit('new_access_log', {
        log_id: insertRes.insertId,
        card_uid: cardUid,
        full_name: fullName,
        device_id: deviceId,
        access_granted: granted,
        reason,
        timestamp: new Date().toISOString()
      });
    }

    // 2. Luồng đồng bộ bù Offline (Store-and-Forward)
    else if (topic === 'iot/rfid/access/offline_sync') {
      const deviceId = data.device_id || 'DOOR_01';
      const logs = Array.isArray(data.logs) ? data.logs : [];
      for (const item of logs) {
        const uid = String(item.card_uid || '').toUpperCase();
        const [[card]] = await pool.query(
          'SELECT user_id FROM RFID_Cards WHERE card_uid = ?',
          [uid]
        );
        const granted = Boolean(item.granted);
        const reason = granted ? 'OFFLINE_SWIPE (Hợp lệ)' : 'OFFLINE_SWIPE (Từ chối)';
        const ts = item.timestamp ? new Date(item.timestamp) : new Date();

        await pool.query(
          `INSERT INTO Access_Logs (card_uid, user_id, device_id, timestamp, access_granted, reason, is_offline_sync)
           VALUES (?, ?, ?, ?, ?, ?, TRUE)`,
          [uid, card ? card.user_id : null, deviceId, ts, granted, reason]
        );
      }
      io.emit('offline_synced', { device_id: deviceId, count: logs.length });
    }

    // 3. Heartbeat thiết bị
    else if (topic.startsWith('iot/rfid/device/heartbeat/')) {
      const deviceId = data.device_id || topic.split('/').pop();
      await pool.query(
        `UPDATE Devices SET status = 'ONLINE', ip_address = ?, last_ping = NOW() WHERE device_id = ?`,
        [data.ip || null, deviceId]
      );
      io.emit('device_status', {
        device_id: deviceId,
        status: 'ONLINE',
        ip: data.ip,
        rssi: data.rssi,
        last_ping: new Date().toISOString()
      });
    }
  } catch (err) {
    console.error('[MQTT] Lỗi xử lý message:', err.message);
  }
});

// ==================== MIDDLEWARE XÁC THỰC JWT ====================
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ message: 'Thiếu token xác thực' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ message: 'Token không hợp lệ hoặc đã hết hạn' });
  }
}

// ==================== REST API ====================
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const [[user]] = await pool.query('SELECT * FROM Users WHERE email = ?', [email]);
    if (!user || user.role !== 'ADMIN') {
      return res.status(401).json({ message: 'Sai email hoặc không có quyền quản trị' });
    }
    const isDemoHash = user.password_hash === '$2b$10$examplehashforadmin123';
    const valid = isDemoHash
      ? password === 'admin123'
      : await bcrypt.compare(password, user.password_hash || '');

    if (!valid) return res.status(401).json({ message: 'Mật khẩu không đúng' });

    const token = jwt.sign(
      { user_id: user.user_id, role: user.role, full_name: user.full_name },
      JWT_SECRET,
      { expiresIn: '12h' }
    );
    res.json({
      token,
      user: { user_id: user.user_id, full_name: user.full_name, email: user.email, role: user.role }
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get('/api/users', authMiddleware, async (req, res) => {
  const search = `%${req.query.search || ''}%`;
  const [rows] = await pool.query(
    `SELECT u.user_id, u.full_name, u.user_code, u.email, u.phone, u.role, u.status,
            c.card_id, c.card_uid, c.is_active AS card_active
     FROM Users u
     LEFT JOIN RFID_Cards c ON u.user_id = c.user_id
     WHERE u.full_name LIKE ? OR u.user_code LIKE ?
     ORDER BY u.user_id DESC`,
    [search, search]
  );
  res.json(rows);
});

app.post('/api/users', authMiddleware, async (req, res) => {
  try {
    const { full_name, user_code, email, phone, role } = req.body;
    const [result] = await pool.query(
      'INSERT INTO Users (full_name, user_code, email, phone, role) VALUES (?, ?, ?, ?, ?)',
      [full_name, user_code, email, phone || null, role || 'USER']
    );
    res.status(201).json({ user_id: result.insertId, full_name, user_code, email });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.post('/api/cards', authMiddleware, async (req, res) => {
  try {
    const cardUid = String(req.body.card_uid || '').trim().toUpperCase();
    const { user_id, card_type } = req.body;
    const [result] = await pool.query(
      'INSERT INTO RFID_Cards (card_uid, user_id, card_type) VALUES (?, ?, ?)',
      [cardUid, user_id, card_type || 'Mifare 1K']
    );
    await syncAllDevices();
    res.status(201).json({ card_id: result.insertId, card_uid: cardUid, is_active: true });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.patch('/api/cards/:id/status', authMiddleware, async (req, res) => {
  const { is_active } = req.body;
  await pool.query('UPDATE RFID_Cards SET is_active = ? WHERE card_id = ?', [Boolean(is_active), req.params.id]);
  await syncAllDevices();
  res.json({ message: 'Updated & synced to device' });
});

app.get('/api/rules', authMiddleware, async (req, res) => {
  const [rows] = await pool.query(
    `SELECT r.rule_id, r.user_id, u.full_name, u.user_code, r.device_id,
            TIME_FORMAT(r.start_time, '%H:%i:%s') AS start_time,
            TIME_FORMAT(r.end_time, '%H:%i:%s') AS end_time, r.is_enabled
     FROM Access_Rules r
     JOIN Users u ON r.user_id = u.user_id
     ORDER BY r.rule_id DESC`
  );
  res.json(rows);
});

app.put('/api/rules', authMiddleware, async (req, res) => {
  try {
    const { user_id, device_id, start_time, end_time, is_enabled } = req.body;
    await pool.query(
      `INSERT INTO Access_Rules (user_id, device_id, start_time, end_time, is_enabled)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE start_time = VALUES(start_time), end_time = VALUES(end_time), is_enabled = VALUES(is_enabled)`,
      [user_id, device_id || 'DOOR_01', start_time || '00:00:00', end_time || '23:59:59', is_enabled !== false]
    );
    await syncWhitelistToDevice(device_id || 'DOOR_01');
    res.json({ message: 'Rule saved & synced' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.get('/api/devices', authMiddleware, async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM Devices ORDER BY device_id');
  res.json(rows);
});

app.get('/api/logs', authMiddleware, async (req, res) => {
  const q = `%${req.query.q || ''}%`;
  const [rows] = await pool.query(
    `SELECT l.log_id, l.card_uid, l.device_id, l.timestamp, l.access_granted, l.reason, l.is_offline_sync,
            COALESCE(u.full_name, 'Khách lạ') AS full_name, COALESCE(u.user_code, '-') AS user_code
     FROM Access_Logs l
     LEFT JOIN Users u ON l.user_id = u.user_id
     WHERE l.card_uid LIKE ? OR COALESCE(u.full_name, '') LIKE ? OR COALESCE(u.user_code, '') LIKE ?
     ORDER BY l.timestamp DESC
     LIMIT 200`,
    [q, q, q]
  );
  res.json(rows);
});

server.listen(PORT, () => {
  console.log(`[SERVER] Backend + Dashboard đang chạy tại http://localhost:${PORT}`);
});

