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
       JOIN Access_Rules r ON u.user_id = r.user_id AND (r.card_id = c.card_id OR r.card_id IS NULL)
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

// Theo dõi số lần quẹt sai liên tiếp theo từng thiết bị để phát cảnh báo xâm nhập
const failCounterByDevice = {};

// Tự động chuyển thiết bị sang OFFLINE nếu quá 25 giây không nhận được Heartbeat
setInterval(async () => {
  try {
    const [stale] = await pool.query(
      `SELECT device_id FROM Devices
       WHERE status = 'ONLINE' AND last_ping < DATE_SUB(NOW(), INTERVAL 25 SECOND)`
    );
    if (stale.length > 0) {
      await pool.query(
        `UPDATE Devices SET status = 'OFFLINE'
         WHERE status = 'ONLINE' AND last_ping < DATE_SUB(NOW(), INTERVAL 25 SECOND)`
      );
      for (const d of stale) {
        io.emit('device_status', { device_id: d.device_id, status: 'OFFLINE' });
      }
    }
  } catch (err) {
    console.error('[WATCHDOG] Lỗi kiểm tra thiết bị Offline:', err.message);
  }
}, 10000);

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
            `SELECT rule_id, is_enabled, start_time, end_time, days_of_week, weekly_schedule
             FROM Access_Rules
             WHERE user_id = ? AND device_id = ? AND (card_id = ? OR card_id IS NULL)
             ORDER BY (card_id IS NOT NULL) DESC
             LIMIT 1`,
            [userId, deviceId, card.card_id]
          );
          if (rules.length > 0 && rules[0].is_enabled) {
            const [[vnNow]] = await pool.query(
              `SELECT TIME_FORMAT(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 7 HOUR), '%H:%i:%s') AS now_time,
                      CAST(DAYOFWEEK(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 7 HOUR)) AS CHAR) AS now_day`
            );
            const ws = rules[0].weekly_schedule;
            if (ws && typeof ws === 'object' && ws[vnNow.now_day]) {
              const dayCfg = ws[vnNow.now_day];
              if (!dayCfg.enabled) {
                reason = 'Không được phép vào ngày hôm nay';
              } else {
                const startT = `${dayCfg.start || '00:00'}:00`;
                const endT = `${dayCfg.end || '23:59'}:59`;
                if (vnNow.now_time >= startT && vnNow.now_time <= endT) {
                  granted = true;
                  reason = 'Hợp lệ';
                } else {
                  reason = 'Ngoài khung giờ cho phép hôm nay';
                }
              }
            } else {
              const inDay = (rules[0].days_of_week || '1,2,3,4,5,6,7').split(',').includes(vnNow.now_day);
              const inTime = vnNow.now_time >= rules[0].start_time && vnNow.now_time <= rules[0].end_time;
              if (inDay && inTime) {
                granted = true;
                reason = 'Hợp lệ';
              } else {
                reason = !inDay ? 'Không được phép vào ngày hôm nay' : 'Không có quyền hoặc ngoài khung giờ cho phép';
              }
            }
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

      if (granted) {
        failCounterByDevice[deviceId] = 0;
      } else {
        failCounterByDevice[deviceId] = (failCounterByDevice[deviceId] || 0) + 1;
        if (failCounterByDevice[deviceId] > 3) {
          io.emit('intrusion_alert', {
            device_id: deviceId,
            card_uid: cardUid,
            count: failCounterByDevice[deviceId],
            timestamp: new Date().toISOString()
          });
          failCounterByDevice[deviceId] = 0;
        }
      }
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
  const [users] = await pool.query(
    `SELECT user_id, full_name, user_code, email, phone, role, status, created_at
     FROM Users
     WHERE full_name LIKE ? OR user_code LIKE ?
     ORDER BY full_name ASC, user_id ASC`,
    [search, search]
  );
  const [cards] = await pool.query(
    `SELECT c.card_id, c.card_uid, c.user_id, c.card_type, c.issue_date, c.expiry_date, c.is_active,
            COALESCE(r_card.device_id, r_user.device_id, 'DOOR_01') AS device_id,
            TIME_FORMAT(COALESCE(r_card.start_time, r_user.start_time, '00:00:00'), '%H:%i:%s') AS start_time,
            TIME_FORMAT(COALESCE(r_card.end_time, r_user.end_time, '23:59:59'), '%H:%i:%s') AS end_time,
            COALESCE(r_card.days_of_week, r_user.days_of_week, '1,2,3,4,5,6,7') AS days_of_week,
            COALESCE(r_card.weekly_schedule, r_user.weekly_schedule) AS weekly_schedule
     FROM RFID_Cards c
     LEFT JOIN Access_Rules r_card ON r_card.card_id = c.card_id
     LEFT JOIN Access_Rules r_user ON r_user.user_id = c.user_id AND r_user.card_id IS NULL
     ORDER BY c.card_id ASC`
  );
  const cardsByUser = new Map();
  for (const c of cards) {
    if (!cardsByUser.has(c.user_id)) cardsByUser.set(c.user_id, []);
    cardsByUser.get(c.user_id).push(c);
  }
  res.json(users.map((u) => ({
    ...u,
    cards: cardsByUser.get(u.user_id) || []
  })));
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

app.patch('/api/users/:id/status', authMiddleware, async (req, res) => {
  try {
    const status = req.body.status === 'LOCKED' ? 'LOCKED' : 'ACTIVE';
    await pool.query('UPDATE Users SET status = ? WHERE user_id = ?', [status, req.params.id]);
    await syncAllDevices();
    res.json({ message: 'Đã cập nhật trạng thái người dùng', status });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.delete('/api/users/:id', authMiddleware, async (req, res) => {
  try {
    if (Number(req.params.id) === Number(req.user.user_id)) {
      return res.status(400).json({ message: 'Không thể tự xóa tài khoản Admin đang đăng nhập' });
    }
    await pool.query('DELETE FROM Users WHERE user_id = ?', [req.params.id]);
    await syncAllDevices();
    res.json({ message: 'Đã xóa người dùng' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.post('/api/cards', authMiddleware, async (req, res) => {
  try {
    const cardUid = String(req.body.card_uid || '').trim().toUpperCase();
    const { user_id, card_type, device_id } = req.body;
    const [result] = await pool.query(
      'INSERT INTO RFID_Cards (card_uid, user_id, card_type) VALUES (?, ?, ?)',
      [cardUid, user_id, card_type || 'Mifare 1K']
    );
    if (device_id) {
      await pool.query(
        `INSERT INTO Access_Rules (user_id, card_id, device_id, start_time, end_time, is_enabled)
         VALUES (?, ?, ?, '00:00:00', '23:59:59', TRUE)`,
        [user_id, result.insertId, device_id]
      );
    }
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
    `SELECT r.rule_id, r.user_id, r.card_id, c.card_uid, u.full_name, u.user_code, r.device_id,
            TIME_FORMAT(r.start_time, '%H:%i:%s') AS start_time,
            TIME_FORMAT(r.end_time, '%H:%i:%s') AS end_time, r.is_enabled
     FROM Access_Rules r
     JOIN Users u ON r.user_id = u.user_id
     LEFT JOIN RFID_Cards c ON r.card_id = c.card_id
     ORDER BY r.rule_id DESC`
  );
  res.json(rows);
});

app.put('/api/rules', authMiddleware, async (req, res) => {
  try {
    const { user_id, card_id, device_id, start_time, end_time, days_of_week, weekly_schedule, is_enabled } = req.body;
    const targetDevice = device_id || 'DOOR_01';
    const targetCardId = card_id ? Number(card_id) : null;
    const startT = start_time || '00:00:00';
    const endT = end_time || '23:59:59';
    const days = days_of_week || '1,2,3,4,5,6,7';
    const scheduleJson = weekly_schedule ? JSON.stringify(weekly_schedule) : null;
    const enabled = is_enabled !== false;

    const [existing] = await pool.query(
      targetCardId === null
        ? 'SELECT rule_id, days_of_week, weekly_schedule FROM Access_Rules WHERE user_id = ? AND device_id = ? AND card_id IS NULL'
        : 'SELECT rule_id, days_of_week, weekly_schedule FROM Access_Rules WHERE user_id = ? AND device_id = ? AND card_id = ?',
      targetCardId === null ? [user_id, targetDevice] : [user_id, targetDevice, targetCardId]
    );

    if (existing.length > 0) {
      const nextDays = days_of_week !== undefined ? days : (existing[0].days_of_week || '1,2,3,4,5,6,7');
      const nextSchedule = weekly_schedule !== undefined
        ? scheduleJson
        : (existing[0].weekly_schedule ? JSON.stringify(existing[0].weekly_schedule) : null);
      await pool.query(
        'UPDATE Access_Rules SET start_time = ?, end_time = ?, days_of_week = ?, weekly_schedule = ?, is_enabled = ? WHERE rule_id = ?',
        [startT, endT, nextDays, nextSchedule, enabled, existing[0].rule_id]
      );
    } else {
      await pool.query(
        'INSERT INTO Access_Rules (user_id, card_id, device_id, start_time, end_time, days_of_week, weekly_schedule, is_enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [user_id, targetCardId, targetDevice, startT, endT, days, scheduleJson, enabled]
      );
    }
    await syncWhitelistToDevice(targetDevice);
    res.json({ message: 'Rule saved & synced' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.delete('/api/rules/:id', authMiddleware, async (req, res) => {
  await pool.query('DELETE FROM Access_Rules WHERE rule_id = ?', [req.params.id]);
  await syncAllDevices();
  res.json({ message: 'Đã xóa quy tắc' });
});

app.get('/api/devices', authMiddleware, async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM Devices ORDER BY device_id');
  res.json(rows);
});

app.post('/api/devices/:id/unlock', authMiddleware, async (req, res) => {
  try {
    const deviceId = req.params.id;
    const [[device]] = await pool.query('SELECT open_duration FROM Devices WHERE device_id = ?', [deviceId]);
    const openDuration = device ? device.open_duration : 3;

    if (!mqttClient.connected) {
      return res.status(503).json({ message: 'MQTT Broker chưa kết nối' });
    }

    mqttClient.publish(
      `iot/rfid/access/response/${deviceId}`,
      JSON.stringify({
        card_uid: 'REMOTE_ADMIN',
        granted: true,
        open_duration: openDuration,
        reason: 'Mở cửa từ xa (Admin)'
      })
    );

    const [insertRes] = await pool.query(
      `INSERT INTO Access_Logs (card_uid, user_id, device_id, access_granted, reason)
       VALUES ('REMOTE_ADMIN', ?, ?, TRUE, 'Mở cửa từ xa (Admin)')`,
      [req.user.user_id, deviceId]
    );

    io.emit('new_access_log', {
      log_id: insertRes.insertId,
      card_uid: 'REMOTE_ADMIN',
      full_name: req.user.full_name || 'Admin',
      device_id: deviceId,
      access_granted: true,
      reason: 'Mở cửa từ xa (Admin)',
      timestamp: new Date().toISOString()
    });

    res.json({ message: `Đã gửi lệnh mở cửa ${deviceId} trong ${openDuration}s` });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.patch('/api/devices/:id/config', authMiddleware, async (req, res) => {
  try {
    const duration = Math.min(10, Math.max(1, Number(req.body.open_duration || 3)));
    await pool.query('UPDATE Devices SET open_duration = ? WHERE device_id = ?', [duration, req.params.id]);
    await syncWhitelistToDevice(req.params.id);
    res.json({ message: 'Đã cập nhật thời gian giữ chốt', open_duration: duration });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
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

app.delete('/api/logs/:id', authMiddleware, async (req, res) => {
  await pool.query('DELETE FROM Access_Logs WHERE log_id = ?', [req.params.id]);
  res.json({ message: 'Đã xóa bản ghi nhật ký' });
});

app.delete('/api/logs', authMiddleware, async (req, res) => {
  await pool.query('TRUNCATE TABLE Access_Logs');
  res.json({ message: 'Đã xóa toàn bộ nhật ký' });
});

server.listen(PORT, () => {
  console.log(`[SERVER] Backend + Dashboard đang chạy tại http://localhost:${PORT}`);
});

