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
  await Promise.all([loadDevices(), loadLogs(), loadUsers(), loadRules()]);
}

async function loadDevices() {
  const devices = await apiFetch('/api/devices');
  $('devices-list').textContent = devices
    .map((d) => `${d.device_id} (${d.status})`)
    .join(', ') || 'Chưa có thiết bị';
}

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
    </tr>`;
  }).join('');
  $('stat-total').textContent = cachedLogs.length;
  $('stat-ok').textContent = ok;
  $('stat-deny').textContent = deny;
}

async function loadUsers() {
  const users = await apiFetch('/api/users');
  const options = users.map((u) => `<option value="${u.user_id}">${u.full_name} (${u.user_code})</option>`).join('');
  $('c-user-id').innerHTML = options;
  $('r-user-id').innerHTML = options;

  $('users-tbody').innerHTML = users.map((u) => `<tr>
    <td>${u.user_id}</td>
    <td>${u.full_name}</td>
    <td>${u.user_code}</td>
    <td>${u.card_uid ? `<code>${u.card_uid}</code>` : '<span class="muted">Chưa cấp</span>'}</td>
    <td>${u.card_id ? (u.card_active ? '<span class="pill-ok">Đang mở</span>' : '<span class="pill-err">Đang khóa</span>') : '-'}</td>
    <td>${u.card_id ? `<button class="${u.card_active ? 'btn-danger' : 'btn-success'}" onclick="toggleCard(${u.card_id}, ${!u.card_active})">${u.card_active ? 'Khóa thẻ' : 'Mở thẻ'}</button>` : ''}</td>
  </tr>`).join('');
}

window.toggleCard = async (cardId, nextActive) => {
  await apiFetch(`/api/cards/${cardId}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ is_active: nextActive })
  });
  await loadUsers();
};

async function loadRules() {
  const rules = await apiFetch('/api/rules');
  $('rules-tbody').innerHTML = rules.map((r) => `<tr>
    <td>${r.full_name}</td>
    <td>${r.user_code}</td>
    <td>${r.device_id}</td>
    <td>${r.start_time}</td>
    <td>${r.end_time}</td>
    <td>${r.is_enabled ? '<span class="pill-ok">Bật</span>' : '<span class="pill-err">Tắt</span>'}</td>
  </tr>`).join('');
}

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
  await apiFetch('/api/cards', {
    method: 'POST',
    body: JSON.stringify({
      user_id: Number($('c-user-id').value),
      card_uid: $('c-uid').value
    })
  });
  e.target.reset();
  await loadUsers();
});

$('form-add-rule').addEventListener('submit', async (e) => {
  e.preventDefault();
  await apiFetch('/api/rules', {
    method: 'PUT',
    body: JSON.stringify({
      user_id: Number($('r-user-id').value),
      device_id: $('r-device-id').value,
      start_time: $('r-start').value + ':00',
      end_time: $('r-end').value + ':00'
    })
  });
  await loadRules();
});

$('btn-refresh-logs').addEventListener('click', loadLogs);
$('log-search').addEventListener('input', loadLogs);

$('btn-export-csv').addEventListener('click', () => {
  const header = 'Thoi_gian,UID,Ho_ten,MSSV,Cua,Ket_qua,Ly_do\n';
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
}

if (token) showApp();

