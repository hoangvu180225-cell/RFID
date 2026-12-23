const API_BASE = '';
let token = localStorage.getItem('rfid_token') || '';
let cachedLogs = [];

const $ = (id) => document.getElementById(id);

async function apiFetch(path, options = {}) {
  const res = await fetch(API_BASE + path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    }
  });
  if (res.status === 401) {
    logout();
    throw new Error('Phiên đăng nhập hết hạn');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Lỗi API');
  return data;
}

function showApp(user) {
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  if (user) $('admin-name').textContent = user.full_name;
  loadAllData();
  connectSocket();
}

function logout() {
  token = '';
  localStorage.removeItem('rfid_token');
  $('app-view').classList.add('hidden');
  $('login-view').classList.remove('hidden');
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    const data = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: $('login-email').value,
        password: $('login-password').value
      })
    });
    token = data.token;
    localStorage.setItem('rfid_token', token);
    showApp(data.user);
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

$('btn-logout').addEventListener('click', logout);

// TABS
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $('tab-' + btn.dataset.tab).classList.add('active');
  });
});

// LOAD DATA
async function loadAllData() {
  await Promise.all([loadDevices(), loadLogs(), loadUsers()]);
}

let cachedDevices = [];

function initDeviceCombo(prefix) {
  const input = $(`${prefix}-device-combo`);
  const hidden = $(`${prefix}-device-id`);
  const list = $(`${prefix}-device-list`);
  const wrap = $(`${prefix}-device-combo-wrap`);

  const renderList = (query = '') => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? cachedDevices.filter((d) => d.device_id.toLowerCase().includes(q))
      : cachedDevices;
    list.innerHTML = filtered.length
      ? filtered
          .map((d) => `<div class="combo-item" data-id="${d.device_id}" data-label="${d.device_id}">${d.device_id}</div>`)
          .join('')
      : '<div class="combo-empty">Không tìm thấy thiết bị</div>';
  };

  input.addEventListener('focus', () => {
    renderList(hidden.value ? '' : input.value);
    list.classList.remove('hidden');
  });

  input.addEventListener('input', () => {
    hidden.value = '';
    renderList(input.value);
    list.classList.remove('hidden');
  });

  list.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.combo-item');
    if (!item) return;
    hidden.value = item.dataset.id;
    input.value = item.dataset.label;
    list.classList.add('hidden');
  });

  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) list.classList.add('hidden');
  });
}

initDeviceCombo('c');

async function loadDevices() {
  cachedDevices = await apiFetch('/api/devices');
  $('devices-list').innerHTML = cachedDevices.length
    ? cachedDevices.map((d) => {
        const isOnline = d.status === 'ONLINE';
        const durOpts = Array.from({ length: 10 }, (_, i) => i + 1)
          .map((s) => `<option value="${s}" ${Number(d.open_duration) === s ? 'selected' : ''}>${s}s</option>`)
          .join('');
        return `<div class="device-row">
          <div>
            <strong>${d.device_id}</strong>
            <span class="${isOnline ? 'pill-ok' : 'pill-err'}" style="margin-left:6px;">${d.status}</span>
            ${d.ip_address ? `<span class="muted" style="margin-left:6px;">(${d.ip_address})</span>` : ''}
          </div>
          <div class="device-controls">
            <span class="muted">Giữ chốt:</span>
            <select id="dur-${d.device_id}" onchange="updateDeviceDuration('${d.device_id}')">${durOpts}</select>
            <button class="btn-success" style="padding:5px 12px;font-size:13px;" onclick="remoteUnlock('${d.device_id}')">Mở cửa từ xa</button>
          </div>
        </div>`;
      }).join('')
    : '<span class="muted">Chưa có thiết bị</span>';
}

window.remoteUnlock = async (deviceId) => {
  try {
    const res = await apiFetch(`/api/devices/${deviceId}/unlock`, { method: 'POST' });
    alert(res.message);
  } catch (err) {
    alert(err.message);
  }
};

window.updateDeviceDuration = async (deviceId) => {
  const open_duration = Number($(`dur-${deviceId}`).value);
  await apiFetch(`/api/devices/${deviceId}/config`, {
    method: 'PATCH',
    body: JSON.stringify({ open_duration })
  });
};

async function loadLogs() {
  const q = encodeURIComponent($('log-search').value.trim());
  cachedLogs = await apiFetch(`/api/logs?q=${q}`);
  renderLogs();
}

function renderLogs() {
  let ok = 0, deny = 0;
  $('logs-tbody').innerHTML = cachedLogs.map((l) => {
    if (l.access_granted) ok++; else deny++;
    const timeStr = new Date(l.timestamp).toLocaleString('vi-VN');
    return `<tr>
      <td>${timeStr}</td>
      <td><code>${l.card_uid}</code></td>
      <td>${l.full_name}</td>
      <td>${l.user_code}</td>
      <td>${l.device_id}</td>
      <td>${l.access_granted ? '<span class="pill-ok">Mở cửa</span>' : '<span class="pill-err">Từ chối</span>'}</td>
      <td>${l.reason || ''}</td>
      <td><button class="btn-danger" onclick="deleteLog(${l.log_id})">Xóa</button></td>
    </tr>`;
  }).join('');
  $('stat-total').textContent = cachedLogs.length;
  $('stat-ok').textContent = ok;
  $('stat-deny').textContent = deny;
}

let cachedUsers = [];
let selectedUserId = null;

function initUserCombo(prefix) {
  const input = $(`${prefix}-user-combo`);
  const hidden = $(`${prefix}-user-id`);
  const list = $(`${prefix}-user-list`);
  const wrap = $(`${prefix}-user-combo-wrap`);

  const renderList = (query = '') => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? cachedUsers.filter((u) =>
          u.full_name.toLowerCase().includes(q) || u.user_code.toLowerCase().includes(q)
        )
      : cachedUsers;
    list.innerHTML = filtered.length
      ? filtered
          .map(
            (u) =>
              `<div class="combo-item" data-id="${u.user_id}" data-label="${u.full_name} (${u.user_code})">${u.full_name} <span class="muted">(${u.user_code})</span></div>`
          )
          .join('')
      : '<div class="combo-empty">Không tìm thấy User</div>';
  };

  input.addEventListener('focus', () => {
    renderList(hidden.value ? '' : input.value);
    list.classList.remove('hidden');
  });

  input.addEventListener('input', () => {
    hidden.value = '';
    renderList(input.value);
    list.classList.remove('hidden');
  });

  list.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.combo-item');
    if (!item) return;
    hidden.value = item.dataset.id;
    input.value = item.dataset.label;
    list.classList.add('hidden');
  });

  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) list.classList.add('hidden');
  });
}

initUserCombo('c');

async function loadUsers() {
  cachedUsers = await apiFetch('/api/users');

  $('users-tbody').innerHTML = cachedUsers.map((u, idx) => {
    const isUserActive = u.status === 'ACTIVE';
    const cardSummary = u.cards.length
      ? u.cards.map((c) => `<code>${c.card_uid}</code>`).join(', ')
      : '<span class="muted">Chưa cấp</span>';
    return `<tr class="clickable-row" onclick="openUserModal(${u.user_id})" title="Bấm để xem chi tiết & thao tác">
      <td>${idx + 1}</td>
      <td><strong>${u.full_name}</strong></td>
      <td>${u.user_code}</td>
      <td>${isUserActive ? '<span class="pill-ok">ACTIVE</span>' : '<span class="pill-err">LOCKED</span>'}</td>
      <td>${cardSummary} <span class="muted">(${u.cards.length} thẻ)</span></td>
    </tr>`;
  }).join('');

  if (selectedUserId !== null && !$('user-modal').classList.contains('hidden')) {
    renderUserModal(selectedUserId);
  }
}

window.openUserModal = (userId) => {
  selectedUserId = userId;
  renderUserModal(userId);
  $('user-modal').classList.remove('hidden');
};

function buildHourOptions(selected) {
  return Array.from({ length: 24 }, (_, i) => {
    const val = String(i).padStart(2, '0');
    return `<option value="${val}" ${val === selected ? 'selected' : ''}>${val}</option>`;
  }).join('');
}

function buildMinOptions(selected) {
  return Array.from({ length: 60 }, (_, i) => {
    const val = String(i).padStart(2, '0');
    return `<option value="${val}" ${val === selected ? 'selected' : ''}>${val}</option>`;
  }).join('');
}

function renderUserModal(userId) {
  const u = cachedUsers.find((item) => item.user_id === userId);
  if (!u) {
    $('user-modal').classList.add('hidden');
    return;
  }
  $('modal-user-title').textContent = `${u.full_name} (${u.user_code})`;
  const isUserActive = u.status === 'ACTIVE';
  const nextUserStatus = isUserActive ? 'LOCKED' : 'ACTIVE';
  $('modal-user-info').innerHTML = `
    <div><strong>Email:</strong> ${u.email}</div>
    <div><strong>SĐT:</strong> ${u.phone || 'Chưa cập nhật'}</div>
    <div><strong>Vai trò:</strong> ${u.role}</div>
    <div><strong>Trạng thái:</strong> ${isUserActive ? '<span class="pill-ok">ACTIVE</span>' : '<span class="pill-err">LOCKED</span>'}</div>
  `;
  $('modal-user-actions').innerHTML = `
    <button class="${isUserActive ? 'btn-danger' : 'btn-success'}" onclick="toggleUserStatus(${u.user_id}, '${nextUserStatus}')">${isUserActive ? 'Khóa User' : 'Mở User'}</button>
    ${u.role !== 'ADMIN' ? `<button class="btn-danger" onclick="deleteUser(${u.user_id}, '${u.full_name.replace(/'/g, "\\'")}')">Xóa người dùng</button>` : ''}
  `;
  $('modal-cards-tbody').innerHTML = u.cards.length
    ? u.cards.map((c) => {
        const [sh, sm] = (c.start_time || '00:00:00').split(':');
        const [eh, em] = (c.end_time || '23:59:59').split(':');
        return `<tr>
          <td><code>${c.card_uid}</code></td>
          <td>${c.device_id || 'DOOR_01'}</td>
          <td>
            <div class="time-24h">
              <select id="sh-${c.card_id}">${buildHourOptions(sh)}</select>:
              <select id="sm-${c.card_id}">${buildMinOptions(sm)}</select>
              <span>→</span>
              <select id="eh-${c.card_id}">${buildHourOptions(eh)}</select>:
              <select id="em-${c.card_id}">${buildMinOptions(em)}</select>
            </div>
          </td>
          <td>${c.is_active ? '<span class="pill-ok">Đang mở</span>' : '<span class="pill-err">Đang khóa</span>'}</td>
          <td>
            <div class="action-group">
              <button class="btn-primary" style="padding:4px 9px;font-size:12px;" onclick="saveCardTime(${u.user_id}, ${c.card_id}, '${c.device_id || 'DOOR_01'}')">Lưu giờ</button>
              <button class="btn-secondary" style="padding:4px 9px;font-size:12px;" onclick="openScheduleModal(${u.user_id}, ${c.card_id})">Lịch tuần</button>
              <button class="${c.is_active ? 'btn-danger' : 'btn-success'}" onclick="toggleCard(${c.card_id}, ${!c.is_active})">${c.is_active ? 'Khóa thẻ' : 'Mở thẻ'}</button>
            </div>
          </td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="5" class="muted">Người dùng này chưa được cấp thẻ nào.</td></tr>';
}

window.saveCardTime = async (userId, cardId, deviceId) => {
  const startTime = `${$(`sh-${cardId}`).value}:${$(`sm-${cardId}`).value}:00`;
  const endTime = `${$(`eh-${cardId}`).value}:${$(`em-${cardId}`).value}:59`;
  await apiFetch('/api/rules', {
    method: 'PUT',
    body: JSON.stringify({
      user_id: userId,
      card_id: cardId,
      device_id: deviceId,
      start_time: startTime,
      end_time: endTime
    })
  });
  await loadUsers();
  alert('Đã lưu khung giờ & đồng bộ xuống thiết bị!');
};

const WEEK_DAYS = [
  { val: '2', label: 'Thứ 2' },
  { val: '3', label: 'Thứ 3' },
  { val: '4', label: 'Thứ 4' },
  { val: '5', label: 'Thứ 5' },
  { val: '6', label: 'Thứ 6' },
  { val: '7', label: 'Thứ 7' },
  { val: '1', label: 'Chủ nhật' }
];
let scheduleTarget = null;

window.openScheduleModal = (userId, cardId) => {
  const u = cachedUsers.find((item) => item.user_id === userId);
  const c = u ? u.cards.find((card) => card.card_id === cardId) : null;
  if (!c) return;
  const deviceId = c.device_id || 'DOOR_01';
  scheduleTarget = { userId, cardId, deviceId };
  $('schedule-modal-title').textContent = `Lịch tuần - Thẻ ${c.card_uid}`;

  const defaultStart = (c.start_time || '00:00:00').slice(0, 5);
  const defaultEnd = (c.end_time || '23:59:59').slice(0, 5);
  const activeDays = new Set((c.days_of_week || '1,2,3,4,5,6,7').split(','));
  const ws = c.weekly_schedule || {};

  $('schedule-days-wrap').innerHTML = `<table>
    <thead><tr><th>Ngày</th><th>Cho phép</th><th>Khung giờ (24h)</th></tr></thead>
    <tbody>
      ${WEEK_DAYS.map((d) => {
        const cfg = ws[d.val] || { enabled: activeDays.has(d.val), start: defaultStart, end: defaultEnd };
        const [sh, sm] = (cfg.start || '00:00').split(':');
        const [eh, em] = (cfg.end || '23:59').split(':');
        return `<tr>
          <td><strong>${d.label}</strong></td>
          <td><input type="checkbox" id="day-en-${d.val}" ${cfg.enabled ? 'checked' : ''} /></td>
          <td>
            <div class="time-24h">
              <select id="day-sh-${d.val}">${buildHourOptions(sh)}</select>:
              <select id="day-sm-${d.val}">${buildMinOptions(sm)}</select>
              <span>→</span>
              <select id="day-eh-${d.val}">${buildHourOptions(eh)}</select>:
              <select id="day-em-${d.val}">${buildMinOptions(em)}</select>
            </div>
          </td>
        </tr>`;
      }).join('')}
    </tbody>
  </table>`;
  $('schedule-modal').classList.remove('hidden');
};

$('btn-copy-mon').addEventListener('click', () => {
  const en = $('day-en-2').checked;
  const sh = $('day-sh-2').value;
  const sm = $('day-sm-2').value;
  const eh = $('day-eh-2').value;
  const em = $('day-em-2').value;
  for (const d of WEEK_DAYS) {
    $(`day-en-${d.val}`).checked = en;
    $(`day-sh-${d.val}`).value = sh;
    $(`day-sm-${d.val}`).value = sm;
    $(`day-eh-${d.val}`).value = eh;
    $(`day-em-${d.val}`).value = em;
  }
});

$('btn-close-schedule').addEventListener('click', () => $('schedule-modal').classList.add('hidden'));
$('schedule-modal').addEventListener('click', (e) => {
  if (e.target === $('schedule-modal')) $('schedule-modal').classList.add('hidden');
});

$('btn-save-schedule').addEventListener('click', async () => {
  if (!scheduleTarget) return;
  const { userId, cardId, deviceId } = scheduleTarget;
  const weekly_schedule = {};
  const enabledDays = [];
  for (const d of WEEK_DAYS) {
    const enabled = $(`day-en-${d.val}`).checked;
    const start = `${$(`day-sh-${d.val}`).value}:${$(`day-sm-${d.val}`).value}`;
    const end = `${$(`day-eh-${d.val}`).value}:${$(`day-em-${d.val}`).value}`;
    weekly_schedule[d.val] = { enabled, start, end };
    if (enabled) enabledDays.push(d.val);
  }
  const startTime = `${$(`sh-${cardId}`).value}:${$(`sm-${cardId}`).value}:00`;
  const endTime = `${$(`eh-${cardId}`).value}:${$(`em-${cardId}`).value}:59`;
  await apiFetch('/api/rules', {
    method: 'PUT',
    body: JSON.stringify({
      user_id: userId,
      card_id: cardId,
      device_id: deviceId,
      start_time: startTime,
      end_time: endTime,
      days_of_week: enabledDays.join(','),
      weekly_schedule
    })
  });
  $('schedule-modal').classList.add('hidden');
  await loadUsers();
  alert('Đã lưu lịch từng ngày trong tuần!');
});

$('btn-close-modal').addEventListener('click', () => {
  $('user-modal').classList.add('hidden');
  selectedUserId = null;
});
$('user-modal').addEventListener('click', (e) => {
  if (e.target === $('user-modal')) {
    $('user-modal').classList.add('hidden');
    selectedUserId = null;
  }
});

window.toggleUserStatus = async (userId, status) => {
  await apiFetch(`/api/users/${userId}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status })
  });
  await loadUsers();
};

window.deleteUser = async (userId, fullName) => {
  if (!confirm(`Bạn có chắc muốn xóa người dùng "${fullName}" (kèm thẻ và quyền của họ)?`)) return;
  try {
    await apiFetch(`/api/users/${userId}`, { method: 'DELETE' });
    $('user-modal').classList.add('hidden');
    selectedUserId = null;
    await loadUsers();
  } catch (err) {
    alert(err.message);
  }
};

window.toggleCard = async (cardId, nextActive) => {
  await apiFetch(`/api/cards/${cardId}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ is_active: nextActive })
  });
  await loadUsers();
};

const USER_PRESETS = [
  { name: 'Tran Minh Quan', code: '001203045678', email: 'quan.tm@hust.edu.vn' },
  { name: 'Le Thi Thu Ha', code: '001303089123', email: 'ha.ltt@hust.edu.vn' },
  { name: 'Pham Duc Anh', code: '001204011223', email: 'anh.pd@hust.edu.vn' }
];

(function initUserPresetDropdown() {
  const nameInput = $('u-name');
  const list = $('u-preset-list');
  const wrap = $('u-preset-wrap');

  const renderPresets = () => {
    list.innerHTML = USER_PRESETS.map(
      (p, i) => `<div class="combo-item" data-idx="${i}"><strong>${p.name}</strong> <span class="muted">(${p.code})</span></div>`
    ).join('');
  };

  nameInput.addEventListener('focus', () => {
    renderPresets();
    list.classList.remove('hidden');
  });

  nameInput.addEventListener('input', () => {
    list.classList.add('hidden');
  });

  list.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.combo-item');
    if (!item) return;
    const p = USER_PRESETS[Number(item.dataset.idx)];
    $('u-name').value = p.name;
    $('u-code').value = p.code;
    $('u-email').value = p.email;
    list.classList.add('hidden');
  });

  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) list.classList.add('hidden');
  });
})();

$('form-add-user').addEventListener('submit', async (e) => {
  e.preventDefault();
  await apiFetch('/api/users', {
    method: 'POST',
    body: JSON.stringify({
      full_name: $('u-name').value,
      user_code: $('u-code').value,
      email: $('u-email').value
    })
  });
  e.target.reset();
  await loadUsers();
});

$('form-add-card').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!$('c-user-id').value) return alert('Vui lòng chọn một User từ danh sách!');
  if (!$('c-device-id').value) return alert('Vui lòng chọn một Thiết bị từ danh sách!');
  await apiFetch('/api/cards', {
    method: 'POST',
    body: JSON.stringify({
      user_id: Number($('c-user-id').value),
      device_id: $('c-device-id').value,
      card_uid: $('c-uid').value
    })
  });
  e.target.reset();
  $('c-user-id').value = '';
  $('c-device-id').value = '';
  await loadUsers();
});

$('btn-refresh-logs').addEventListener('click', loadLogs);
$('log-search').addEventListener('input', loadLogs);

window.deleteLog = async (logId) => {
  await apiFetch(`/api/logs/${logId}`, { method: 'DELETE' });
  cachedLogs = cachedLogs.filter((l) => l.log_id !== logId);
  renderLogs();
};

$('btn-clear-logs').addEventListener('click', async () => {
  if (!confirm('Bạn có chắc muốn xóa toàn bộ nhật ký ra vào không?')) return;
  await apiFetch('/api/logs', { method: 'DELETE' });
  cachedLogs = [];
  renderLogs();
});

$('btn-export-csv').addEventListener('click', () => {
  const header = 'Thoi_gian,UID,Ho_ten,CCCD,Cua,Ket_qua,Ly_do\n';
  const rows = cachedLogs.map((l) =>
    `"${new Date(l.timestamp).toLocaleString('vi-VN')}","${l.card_uid}","${l.full_name}","${l.user_code}","${l.device_id}","${l.access_granted ? 'Mo cua' : 'Tu choi'}","${l.reason || ''}"`
  ).join('\n');
  const blob = new Blob(['\uFEFF' + header + rows], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'access_logs.csv';
  a.click();
});

// WEBSOCKET REALTIME
let socket;
function connectSocket() {
  if (socket) return;
  socket = io();
  socket.on('new_access_log', (log) => {
    cachedLogs.unshift(log);
    renderLogs();
  });
  socket.on('device_status', () => loadDevices());
  socket.on('offline_synced', () => loadLogs());
  socket.on('intrusion_alert', (alertData) => {
    const timeStr = new Date(alertData.timestamp).toLocaleTimeString('vi-VN');
    $('intrusion-text').textContent = `Phát hiện quẹt thẻ sai ${alertData.count} lần liên tiếp tại ${alertData.device_id} (UID: ${alertData.card_uid}) lúc ${timeStr}!`;
    $('intrusion-banner').classList.remove('hidden');
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
    } catch {}
  });
}

$('btn-dismiss-alert').addEventListener('click', () => {
  $('intrusion-banner').classList.add('hidden');
});

if (token) showApp();

