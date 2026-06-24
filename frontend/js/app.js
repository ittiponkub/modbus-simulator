/* Modbus Simulator — Frontend App */

const API = '';
let registers = [];
let currentFilter = 'all';
let currentMode = 'server';
let searchQuery = '';
let uidFilter = 'all';
let configDirty = false;

function setConfigDirty(dirty) {
  configDirty = dirty;
  const btn = document.getElementById('btnApplyConfig');
  if (dirty) {
    btn.classList.add('btn-config-dirty');
    btn.textContent = 'Save Config *';
  } else {
    btn.classList.remove('btn-config-dirty');
    btn.textContent = 'Save Config';
  }
}
let ws = null;
let statusPollTimer = null;
let lastTx = 0, lastRx = 0;
// Simulation state: { index: { mode, min, max, interval, cycle, intervalId, startTime } }
const simState = {};
let trendTimer = null;
let trendPaused = false;
let trendZoom = null; // { tMin, tMax } or null for full range
let trendDragStart = null; // for drag-to-zoom
let trendLastAllData = {}; // cached for tooltip

// --- Init ---
document.addEventListener('DOMContentLoaded', async () => {
  await loadProfiles();
  await loadConfig();
  await loadRegisters();
  await pollEngineStatus();
  connectWebSocket();
  bindEvents();
  statusPollTimer = setInterval(pollEngineStatus, 1000);
});

// --- API helpers ---
async function apiFetch(url, opts = {}) {
  const resp = await fetch(API + url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(text || resp.statusText);
  }
  return resp.json();
}

// --- Config ---
async function loadConfig() {
  try {
    const cfg = await apiFetch('/api/config');
    currentMode = cfg.mode;
    document.getElementById('cfgMode').value = cfg.mode;
    document.getElementById('cfgInterface').value = cfg.connection.tcp.interface;
    document.getElementById('cfgPort').value = cfg.connection.tcp.port;
    document.getElementById('cfgUnitId').value = cfg.connection.unit_id;
    const ct = cfg.connection.client_target;
    document.getElementById('cfgTargetHost').value = ct.host;
    document.getElementById('cfgTargetPort').value = ct.port;
    document.getElementById('cfgTargetUnitId').value = ct.unit_id;
    document.getElementById('cfgPollInterval').value = ct.poll_interval_ms;
    document.getElementById('cfgTimeout').value = ct.timeout_ms;
    const rtu = cfg.connection.rtu;
    document.getElementById('cfgBaud').value = rtu.baud;
    document.getElementById('cfgParity').value = rtu.parity;
    document.getElementById('cfgDataBits').value = rtu.data_bits;
    document.getElementById('cfgStopBits').value = rtu.stop_bits;
    const transport = rtu.enabled ? 'rtu' : 'tcp';
    document.getElementById('cfgTransport').value = transport;
    updateTransportUI(transport);
    updateModeUI(cfg.mode);
    await loadSerialPorts(rtu.serial_port);
  } catch { /* config load failed */ }
}

async function loadSerialPorts(selectedPort) {
  try {
    const ports = await apiFetch('/api/serial-ports');
    const sel = document.getElementById('cfgSerialPort');
    sel.innerHTML = '<option value="">-- select --</option>';
    for (const p of ports) {
      const opt = document.createElement('option');
      opt.value = p.device;
      opt.textContent = `${p.device} - ${p.description}`;
      sel.appendChild(opt);
    }
    if (selectedPort) sel.value = selectedPort;
    document.getElementById('rtuHint').textContent =
      ports.length === 0 ? 'No serial ports found' : '';
  } catch { /* ignore */ }
}

function updateModeUI(mode) {
  currentMode = mode;
  document.getElementById('modeLabel').textContent = mode.toUpperCase();
  document.getElementById('serverConfig').style.display = mode === 'server' ? '' : 'none';
  document.getElementById('clientConfig').style.display = mode === 'client' ? '' : 'none';
}

function updateTransportUI(transport) {
  const isTcp = transport === 'tcp';
  document.getElementById('rtuConfig').style.display = isTcp ? 'none' : '';
  ['cfgInterface', 'cfgPort'].forEach(id => {
    const el = document.getElementById(id)?.closest('.form-group');
    if (el) el.style.display = isTcp ? '' : 'none';
  });
}


async function applyConfig() {
  const mode = document.getElementById('cfgMode').value;
  const transport = document.getElementById('cfgTransport').value;
  const isRtu = transport === 'rtu';
  const serialPort = document.getElementById('cfgSerialPort').value;
  if (isRtu && !serialPort) { toast('Select a serial port for RTU', 'error'); return; }
  try {
    await apiFetch('/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        mode,
        connection: {
          tcp: { enabled: !isRtu, interface: document.getElementById('cfgInterface').value,
                 port: parseInt(document.getElementById('cfgPort').value, 10) },
          rtu: { enabled: isRtu, serial_port: serialPort,
                 baud: parseInt(document.getElementById('cfgBaud').value, 10),
                 parity: document.getElementById('cfgParity').value,
                 data_bits: parseInt(document.getElementById('cfgDataBits').value, 10),
                 stop_bits: parseInt(document.getElementById('cfgStopBits').value, 10) },
          unit_id: parseInt(document.getElementById('cfgUnitId').value, 10),
          client_target: {
            host: document.getElementById('cfgTargetHost').value,
            port: parseInt(document.getElementById('cfgTargetPort').value, 10),
            unit_id: parseInt(document.getElementById('cfgTargetUnitId').value, 10),
            poll_interval_ms: parseInt(document.getElementById('cfgPollInterval').value, 10),
            timeout_ms: parseInt(document.getElementById('cfgTimeout').value, 10),
          },
        },
      }),
    });
    updateModeUI(mode);
    setConfigDirty(false);
    toast('Config saved. Stop and Start to apply changes.', 'success');
    await pollEngineStatus();
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

// --- Registers ---
async function loadRegisters() {
  try {
    registers = await apiFetch('/api/registers');
    updateUidFilter();
    renderTable();
  } catch {
    registers = [];
    renderTable();
  }
}

function updateUidFilter() {
  const sel = document.getElementById('uidFilter');
  const prev = sel.value;
  const uids = [...new Set(registers.map(r => r.unit_id || 1))].sort((a, b) => a - b);
  sel.innerHTML = '<option value="all">All UIDs</option>';
  for (const uid of uids) {
    const opt = document.createElement('option');
    opt.value = String(uid);
    opt.textContent = `UID ${uid}`;
    sel.appendChild(opt);
  }
  sel.value = prev;
}

function renderTable() {
  const tbody = document.getElementById('regTableBody');
  let filtered = currentFilter === 'all'
    ? registers : registers.filter(r => r.table === currentFilter);
  if (uidFilter !== 'all') {
    filtered = filtered.filter(r => String(r.unit_id) === uidFilter);
  }
  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    filtered = filtered.filter(r => r.name.toLowerCase().includes(q));
  }

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="9">No points yet — click + Add</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(r => {
    const dm = r.data_model_address;
    const pdu = r.pdu_address;
    const ts = { coil:'CO', discrete_input:'DI', input_register:'IR', holding_register:'HR' }[r.table] || '?';
    const orderLbl = r.data_type === 'bool' ? '-' :
      orderLabel(r.word_order, r.byte_order, r.data_type);
    const rawStr = r.raw_registers ? r.raw_registers.join(' ') : '';
    const isBool = r.data_type === 'bool';
    const isRandom = !!simState[r.index];

    let valueCell;
    if (isBool) {
      const on = !!r.value;
      valueCell = `<div class="cell-value-wrap" style="justify-content:flex-end">
        ${isRandom ? '<span class="random-dot"></span>' : ''}
        <span class="val-toggle ${on ? 'on' : 'off'}" data-idx="${r.index}" onclick="toggleBool(${r.index})">
          <span class="toggle-dot"></span>${on ? 'ON' : 'OFF'}
        </span>
      </div>`;
    } else {
      const val = formatValue(r.value, r.data_type);
      valueCell = `<div class="cell-value-wrap">
        ${isRandom ? '<span class="random-dot"></span>' : ''}
        <input class="val-input" id="val-${r.index}" value="${esc(val)}"
               data-idx="${r.index}" onchange="inlineValueChange(${r.index}, this.value)"
               onkeydown="if(event.key==='Enter')this.blur()" />
      </div>`;
    }

    return `<tr data-idx="${r.index}" data-table="${r.table}">
      <td class="cell-uid" data-uid="${r.unit_id || 1}">${r.unit_id || 1}</td>
      <td class="cell-addr">
        <span class="table-badge ${r.table}">${ts}</span>
        <span class="cell-addr-dm">${dm}</span>
        <span class="cell-addr-pdu">(PDU ${pdu})</span>
      </td>
      <td class="cell-name">${esc(r.name)}${r.writable ? '' : '<span class="readonly-badge">RO</span>'}</td>
      <td><span class="cell-type" data-table="${r.table}">${r.data_type}</span></td>
      <td>${valueCell}</td>
      <td class="cell-raw">${esc(rawStr)}</td>
      <td class="cell-unit">${esc(r.units || '')}</td>
      <td class="cell-order">${orderLbl}</td>
      <td class="cell-actions">
        <button class="btn btn-sm" onclick="openEdit(${r.index})" title="Edit">&#9998;</button>
        <button class="btn btn-sm btn-danger" onclick="deleteReg(${r.index})" title="Delete">&#10005;</button>
      </td>
    </tr>`;
  }).join('');
}

function formatValue(val, dataType) {
  if (dataType === 'bool') return val ? 'ON' : 'OFF';
  if (dataType === 'float32' || dataType === 'float64') {
    const n = typeof val === 'string' ? parseFloat(val) : val;
    return Number.isFinite(n) ? n.toFixed(4).replace(/\.?0+$/, '') : String(val);
  }
  if ((dataType === 'uint64' || dataType === 'int64') && typeof val === 'string') return val;
  return String(val);
}

// --- Inline value change ---
async function inlineValueChange(idx, rawVal) {
  const r = registers.find(x => x.index === idx);
  if (!r) return;
  const value = parseInputValue(rawVal, r.data_type);
  try {
    await apiFetch(`/api/registers/${idx}`, { method: 'PUT', body: JSON.stringify({ value }) });
    r.value = value;
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

async function toggleBool(idx) {
  const r = registers.find(x => x.index === idx);
  if (!r) return;
  const newVal = r.value ? 0 : 1;
  try {
    await apiFetch(`/api/registers/${idx}`, { method: 'PUT', body: JSON.stringify({ value: newVal }) });
    r.value = newVal;
    renderTable();
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

// --- Value simulation (Random / Ramp / Sine / Step) ---
function startSim(idx, mode, min, max, intervalSec, cycleSec) {
  stopSim(idx);
  const r = registers.find(x => x.index === idx);
  if (!r) return;
  const isBool = r.data_type === 'bool';
  const isFloat = ['float32', 'float64'].includes(r.data_type);
  const ms = Math.max(intervalSec * 1000, 200);
  const startTime = Date.now();
  const cycleMs = (cycleSec || 60) * 1000;

  const intervalId = setInterval(async () => {
    const elapsed = Date.now() - startTime;
    let val;
    if (mode === 'random') {
      if (isBool) val = Math.random() > 0.5 ? 1 : 0;
      else if (isFloat) { val = Math.random() * (max - min) + min; val = Math.round(val * 100) / 100; }
      else val = Math.floor(Math.random() * (max - min + 1)) + min;
    } else if (mode === 'ramp') {
      const phase = (elapsed % cycleMs) / cycleMs;
      const rampPhase = phase < 0.5 ? phase * 2 : 2 - phase * 2;
      val = min + (max - min) * rampPhase;
      if (!isFloat) val = Math.round(val);
      else val = Math.round(val * 100) / 100;
    } else if (mode === 'sine') {
      const phase = (elapsed % cycleMs) / cycleMs;
      const sineVal = (Math.sin(phase * 2 * Math.PI) + 1) / 2;
      val = min + (max - min) * sineVal;
      if (!isFloat) val = Math.round(val);
      else val = Math.round(val * 100) / 100;
    } else if (mode === 'step') {
      const phase = (elapsed % cycleMs) / cycleMs;
      val = phase < 0.5 ? min : max;
      if (isBool) val = phase < 0.5 ? 0 : 1;
    }
    try {
      await apiFetch(`/api/registers/${idx}`, { method: 'PUT', body: JSON.stringify({ value: val }) });
      r.value = val;
      const el = document.getElementById(`val-${idx}`);
      if (el) { el.value = formatValue(val, r.data_type); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 200); }
      if (isBool) {
        const toggle = document.querySelector(`.val-toggle[data-idx="${idx}"]`);
        if (toggle) { toggle.className = `val-toggle ${val ? 'on' : 'off'}`; toggle.innerHTML = `<span class="toggle-dot"></span>${val ? 'ON' : 'OFF'}`; }
      }
    } catch { /* ignore */ }
  }, ms);
  simState[idx] = { mode, min, max, interval: intervalSec, cycle: cycleSec, intervalId, startTime };
  renderTable();
}

function stopSim(idx) {
  if (simState[idx]) {
    clearInterval(simState[idx].intervalId);
    delete simState[idx];
  }
}

// --- Add Point (modal) ---
function closeAddModal() { document.getElementById('addModal').classList.remove('open'); }

async function addRegister() {
  const table = document.getElementById('addTable').value;
  const writable = (table === 'coil' || table === 'holding_register');
  const body = {
    table,
    unit_id: parseInt(document.getElementById('addUnitId').value, 10) || 1,
    pdu_address: parseInt(document.getElementById('addAddress').value, 10),
    name: document.getElementById('addName').value,
    data_type: document.getElementById('addDataType').value,
    ...comboToOrders(document.getElementById('addByteOrderCombo').value),
    scale: parseFloat(document.getElementById('addScale').value) || 1,
    offset: parseFloat(document.getElementById('addOffset').value) || 0,
    value: parseInputValue(document.getElementById('addValue').value, document.getElementById('addDataType').value),
    units: document.getElementById('addUnits').value,
    writable,
  };
  try {
    const data = await apiFetch('/api/registers', { method: 'POST', body: JSON.stringify(body) });
    if (data.warning) toast('Warning: ' + data.warning, 'error');
    toast('Point added', 'success');
    closeAddModal();
    await loadRegisters();
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

// --- Edit register (modal) ---
function openEdit(idx) {
  const r = registers.find(x => x.index === idx);
  if (!r) return;
  document.getElementById('editIdx').value = idx;
  document.getElementById('editName').value = r.name;
  document.getElementById('editValue').value = String(r.value);
  document.getElementById('editScale').value = r.scale;
  document.getElementById('editOffset').value = r.offset;
  document.getElementById('editByteOrderCombo').value = orderToCombo(r.word_order, r.byte_order);
  // Simulation settings
  const rs = simState[idx];
  const cb = document.getElementById('editSimEnabled');
  cb.checked = !!rs;
  document.getElementById('editSimMode').value = rs ? rs.mode : 'random';
  document.getElementById('editSimMin').value = rs ? rs.min : 0;
  document.getElementById('editSimMax').value = rs ? rs.max : 100;
  document.getElementById('editSimInterval').value = rs ? rs.interval : 5;
  document.getElementById('editSimCycle').value = rs ? (rs.cycle || 60) : 60;
  document.getElementById('editSimFields').style.display = cb.checked ? '' : 'none';
  updateSimCycleVisibility();
  document.getElementById('editModal').classList.add('open');
}
function closeEdit() { document.getElementById('editModal').classList.remove('open'); }

async function saveEdit() {
  const idx = parseInt(document.getElementById('editIdx').value, 10);
  const r = registers.find(x => x.index === idx);
  if (!r) return;
  const body = {
    name: document.getElementById('editName').value,
    value: parseInputValue(document.getElementById('editValue').value, r.data_type),
    scale: parseFloat(document.getElementById('editScale').value) || 1,
    offset: parseFloat(document.getElementById('editOffset').value) || 0,
    ...comboToOrders(document.getElementById('editByteOrderCombo').value),
  };
  try {
    await apiFetch(`/api/registers/${idx}`, { method: 'PUT', body: JSON.stringify(body) });
    // Handle simulation
    const simEnabled = document.getElementById('editSimEnabled').checked;
    if (simEnabled) {
      const mode = document.getElementById('editSimMode').value;
      const min = parseFloat(document.getElementById('editSimMin').value) || 0;
      const max = parseFloat(document.getElementById('editSimMax').value) || 100;
      const interval = parseFloat(document.getElementById('editSimInterval').value) || 5;
      const cycle = parseFloat(document.getElementById('editSimCycle').value) || 60;
      startSim(idx, mode, min, max, interval, cycle);
    } else {
      stopSim(idx);
    }
    toast('Saved', 'success');
    closeEdit();
    renderTable();
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

// --- Delete register ---
async function deleteReg(idx) {
  const r = registers.find(x => x.index === idx);
  const name = r ? r.name : `#${idx}`;
  const ok = await showConfirm('Delete Point', `Delete "${name}"? This cannot be undone.`);
  if (!ok) return;
  try {
    await apiFetch(`/api/registers/${idx}`, { method: 'DELETE' });
    stopSim(idx);
    toast('Removed', 'success');
    await loadRegisters();
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

// --- Import / Export CSV ---
async function exportCsv() {
  try {
    const resp = await fetch('/api/registers/export-csv');
    const text = await resp.text();
    // Use native Save-As dialog in pywebview, fallback to blob download in browser
    if (window.pywebview && window.pywebview.api) {
      const now = new Date();
      const ts = now.getFullYear().toString()
        + String(now.getMonth()+1).padStart(2,'0')
        + String(now.getDate()).padStart(2,'0') + '_'
        + String(now.getHours()).padStart(2,'0')
        + String(now.getMinutes()).padStart(2,'0')
        + String(now.getSeconds()).padStart(2,'0');
      const path = await window.pywebview.api.save_file_dialog(text, `registers_${ts}.csv`);
      if (path) toast('Exported to ' + path, 'success');
    } else {
      const blob = new Blob([text], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const now2 = new Date();
      const ts2 = now2.getFullYear().toString()
        + String(now2.getMonth()+1).padStart(2,'0')
        + String(now2.getDate()).padStart(2,'0') + '_'
        + String(now2.getHours()).padStart(2,'0')
        + String(now2.getMinutes()).padStart(2,'0')
        + String(now2.getSeconds()).padStart(2,'0');
      a.download = `registers_${ts2}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast('Exported registers.csv', 'success');
    }
  } catch (e) { toast('Export failed: ' + e.message, 'error'); }
}

// --- Import CSV with mode selection ---
let pendingImportData = null; // holds CSV text or File

async function importCsv() {
  const btnStart = document.getElementById('btnStart');
  if (btnStart && btnStart.disabled) {
    toast('Stop the engine before importing', 'error');
    return;
  }
  try {
    if (window.pywebview && window.pywebview.api) {
      const csvText = await window.pywebview.api.open_file_dialog();
      if (!csvText) return;
      pendingImportData = csvText;
    } else {
      // Browser: use file input, modal opens in handleCsvFile
      document.getElementById('csvFileInput').click();
      return;
    }
    openImportModal();
  } catch (e) { toast('Import failed: ' + e.message, 'error'); }
}

function handleCsvFile(file) {
  pendingImportData = file;
  openImportModal();
}

function openImportModal() {
  document.querySelector('input[name="importMode"][value="overwrite"]').checked = true;
  document.getElementById('importModal').classList.add('open');
}
function closeImportModal() {
  document.getElementById('importModal').classList.remove('open');
  pendingImportData = null;
}

async function executeImport() {
  if (!pendingImportData) return;
  const mode = document.querySelector('input[name="importMode"]:checked').value;
  const formData = new FormData();
  if (typeof pendingImportData === 'string') {
    const blob = new Blob([pendingImportData], { type: 'text/csv' });
    formData.append('file', blob, 'import.csv');
  } else {
    formData.append('file', pendingImportData);
  }
  try {
    const resp = await fetch(`/api/registers/import-csv?mode=${mode}`, { method: 'POST', body: formData });
    const data = await resp.json();
    toast(`Imported ${data.imported} points (${mode})`, 'success');
    closeImportModal();
    await loadRegisters();
  } catch (e) { toast('Import failed: ' + e.message, 'error'); }
}

// --- WebSocket ---
function connectWebSocket() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/api/ws`);
  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.type === 'snapshot') {
      for (const item of msg.data) updateValueInUI(item);
    } else if (msg.type === 'update') {
      if (msg.data.type !== 'client_status') updateValueInUI(msg.data);
    } else if (msg.type === 'log') {
      appendLog(msg.data);
    }
  };
  ws.onclose = () => { setTimeout(connectWebSocket, 3000); };
  ws.onerror = () => ws.close();
}

function updateValueInUI(item) {
  const reg = registers.find(r => r.name === item.name && r.table === item.table && (r.unit_id || 1) === (item.unit_id || 1));
  if (!reg) return;
  reg.value = item.value;
  const isBool = reg.data_type === 'bool';
  if (isBool) {
    const toggle = document.querySelector(`.val-toggle[data-idx="${reg.index}"]`);
    if (toggle) {
      const on = !!item.value;
      toggle.className = `val-toggle ${on ? 'on' : 'off'}`;
      toggle.innerHTML = `<span class="toggle-dot"></span>${on ? 'ON' : 'OFF'}`;
    }
  } else {
    const el = document.getElementById(`val-${reg.index}`);
    if (el && document.activeElement !== el) {
      el.value = formatValue(item.value, item.data_type || reg.data_type);
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 300);
    }
  }
}


// --- Engine control ---
async function engineStart() {
  if (configDirty) {
    toast('Save config first before starting', 'error');
    return;
  }
  try {
    await apiFetch('/api/engine/start', { method: 'POST' });
    toast('Started', 'success');
    await pollEngineStatus();
    await loadRegisters();
  } catch (e) { toast('Start failed: ' + e.message, 'error'); }
}

async function engineStop() {
  try {
    await apiFetch('/api/engine/stop', { method: 'POST' });
    toast('Stopped', 'success');
    await pollEngineStatus();
  } catch (e) { toast('Stop failed: ' + e.message, 'error'); }
}

async function pollEngineStatus() {
  try {
    const s = await apiFetch('/api/engine/status');
    const stateEl = document.getElementById('engineState');
    stateEl.textContent = s.running ? 'Running' : 'Stopped';
    stateEl.className = 'txrx-state ' + (s.running ? 'running' : 'stopped');
    document.getElementById('btnStart').disabled = s.running;
    document.getElementById('btnStop').disabled = !s.running;
    const txEl = document.getElementById('txCount');
    const rxEl = document.getElementById('rxCount');
    const txDot = document.getElementById('txDot');
    const rxDot = document.getElementById('rxDot');
    txEl.textContent = s.tx;
    rxEl.textContent = s.rx;
    if (s.tx !== lastTx) { txDot.classList.add('active'); setTimeout(() => txDot.classList.remove('active'), 300); }
    if (s.rx !== lastRx) { rxDot.classList.add('active'); setTimeout(() => rxDot.classList.remove('active'), 300); }
    lastTx = s.tx; lastRx = s.rx;
    // Clients count
    const cb = document.getElementById('clientsBadge');
    if (cb) cb.textContent = `${s.clients || 0} client${(s.clients || 0) !== 1 ? 's' : ''}`;
    setStatus(s.running, s.connected);
  } catch { /* ignore */ }
}

async function shutdownApp() {
  const ok = await showConfirm('Shutdown', 'Shutdown the application? All connections will be closed.');
  if (!ok) return;
  try {
    await apiFetch('/api/shutdown', { method: 'POST' });
    toast('Shutting down...', 'success');
    if (statusPollTimer) clearInterval(statusPollTimer);
  } catch { /* app closing */ }
}

// --- Status ---
function setStatus(running, connected) {
  const badge = document.getElementById('statusBadge');
  const text = badge.querySelector('.status-text');
  if (running) {
    badge.classList.add('online');
    text.textContent = currentMode === 'server' ? 'Listening' : (connected ? 'Connected' : 'Connecting...');
  } else {
    badge.classList.remove('online');
    text.textContent = 'Stopped';
  }
}

// --- Toast ---
function toast(msg, type = 'success') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

// --- Event bindings ---
function bindEvents() {
  document.getElementById('btnApplyConfig').addEventListener('click', applyConfig);
  document.getElementById('btnStart').addEventListener('click', engineStart);
  document.getElementById('btnStop').addEventListener('click', engineStop);
  document.getElementById('btnShutdown').addEventListener('click', shutdownApp);
  document.getElementById('btnOpenAddPoint').addEventListener('click', openAddModal);
  document.getElementById('btnAddCancel').addEventListener('click', closeAddModal);
  document.getElementById('btnAddRegister').addEventListener('click', addRegister);
  document.getElementById('btnEditCancel').addEventListener('click', closeEdit);
  document.getElementById('btnEditSave').addEventListener('click', saveEdit);
  document.getElementById('editSimEnabled').addEventListener('change', (e) => {
    document.getElementById('editSimFields').style.display = e.target.checked ? '' : 'none';
  });
  document.getElementById('editSimMode').addEventListener('change', updateSimCycleVisibility);
  // Trend modal
  document.getElementById('btnTrendClose').addEventListener('click', closeTrendModal);
  document.getElementById('trendModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeTrendModal(); });
  document.getElementById('trendAddSelect').addEventListener('change', (e) => {
    if (e.target.value) { addToTrend(e.target.value); e.target.value = ''; }
  });
  document.getElementById('btnTrendPause').addEventListener('click', toggleTrendPause);
  document.getElementById('btnTrendResetZoom').addEventListener('click', resetTrendZoom);
  document.getElementById('btnTrendClear').addEventListener('click', clearAllTrends);
  initTrendMouse();
  document.getElementById('trendAutoY').addEventListener('change', (e) => {
    document.getElementById('trendYMin').disabled = e.target.checked;
    document.getElementById('trendYMax').disabled = e.target.checked;
    drawAllTrends();
  });
  document.getElementById('trendYMin').addEventListener('change', drawAllTrends);
  document.getElementById('trendYMax').addEventListener('change', drawAllTrends);
  // Profile
  document.getElementById('profileSelect').addEventListener('change', switchProfile);
  document.getElementById('btnProfileSave').addEventListener('click', saveCurrentProfile);
  document.getElementById('btnProfileNew').addEventListener('click', openNewProfileModal);
  document.getElementById('btnNewProfileCancel').addEventListener('click', closeNewProfileModal);
  document.getElementById('btnNewProfileCreate').addEventListener('click', createNewProfile);
  document.getElementById('newProfileModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeNewProfileModal(); });
  document.getElementById('btnProfileDelete').addEventListener('click', deleteCurrentProfile);
  // Search
  document.getElementById('searchInput').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    renderTable();
  });
  document.getElementById('uidFilter').addEventListener('change', (e) => {
    uidFilter = e.target.value;
    renderTable();
  });
  // Log
  document.getElementById('btnClearLog').addEventListener('click', clearLog);
  document.getElementById('btnPauseLog').addEventListener('click', toggleLogPause);
  document.getElementById('btnSaveLog').addEventListener('click', saveLog);

  document.getElementById('btnHelp').addEventListener('click', () => openHelp('quickstart'));
  document.getElementById('btnHelpClose').addEventListener('click', closeHelp);
  document.getElementById('helpModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeHelp(); });
  document.querySelectorAll('.help-tab').forEach(tab => {
    tab.addEventListener('click', () => showHelpSection(tab.dataset.help));
  });
  document.getElementById('btnOpenTrend').addEventListener('click', () => openTrendModal(null));
  document.getElementById('btnImportCsv').addEventListener('click', importCsv);
  document.getElementById('btnExportCsv').addEventListener('click', exportCsv);
  document.getElementById('csvFileInput').addEventListener('change', (e) => {
    if (e.target.files[0]) { handleCsvFile(e.target.files[0]); e.target.value = ''; }
  });
  document.getElementById('btnImportConfirm').addEventListener('click', executeImport);
  document.getElementById('btnImportCancel').addEventListener('click', closeImportModal);
  document.getElementById('btnImportClose').addEventListener('click', closeImportModal);
  document.getElementById('importModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeImportModal(); });
  document.getElementById('btnConfirmYes').addEventListener('click', () => _closeConfirm(true));
  document.getElementById('btnConfirmNo').addEventListener('click', () => _closeConfirm(false));
  document.getElementById('confirmModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) _closeConfirm(false); });
  // Track config changes
  for (const id of ['cfgMode','cfgTransport','cfgInterface','cfgPort','cfgUnitId',
    'cfgTargetHost','cfgTargetPort','cfgTargetUnitId','cfgPollInterval','cfgTimeout',
    'cfgSerialPort','cfgBaud','cfgParity','cfgDataBits','cfgStopBits']) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', () => setConfigDirty(true));
    if (el && el.tagName === 'INPUT') el.addEventListener('input', () => setConfigDirty(true));
  }
  document.getElementById('cfgMode').addEventListener('change', (e) => updateModeUI(e.target.value));
  document.getElementById('cfgTransport').addEventListener('change', (e) => {
    updateTransportUI(e.target.value);
    if (e.target.value === 'rtu') loadSerialPorts('');
  });
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentFilter = tab.dataset.table;
      renderTable();
    });
  });
  document.getElementById('editModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeEdit(); });
  document.getElementById('addModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeAddModal(); });

}

// --- Trend chart (modal, multi-register, analog/bool split) ---
const TREND_BASE_COLORS = [
  '#38BDF8','#34D399','#FBBF24','#F87171','#A78BFA',
  '#FB923C','#22D3EE','#F472B6','#4ADE80','#E879F9',
];
function getTrendColor(index) {
  const base = TREND_BASE_COLORS[index % TREND_BASE_COLORS.length];
  const cycle = Math.floor(index / TREND_BASE_COLORS.length);
  if (cycle === 0) return base;
  // Fade: mix toward gray by 30% per cycle
  const fade = Math.min(cycle * 0.3, 0.7);
  const r = parseInt(base.slice(1,3),16), g = parseInt(base.slice(3,5),16), b = parseInt(base.slice(5,7),16);
  const mr = Math.round(r + (160 - r) * fade), mg = Math.round(g + (160 - g) * fade), mb = Math.round(b + (160 - b) * fade);
  return `#${mr.toString(16).padStart(2,'0')}${mg.toString(16).padStart(2,'0')}${mb.toString(16).padStart(2,'0')}`;
}
const trendRegisters = []; // [{name, isBool, color}]

function openTrendModal(name) {
  const isNew = !document.getElementById('trendModal').classList.contains('open');
  if (isNew) {
    trendRegisters.length = 0;
    restoreTrendSession();
    document.getElementById('trendModal').classList.add('open');
    populateTrendSelect();
    renderTrendLegend();
  }
  if (name && !trendRegisters.find(t => t.name === name)) {
    addToTrend(name);
  }
  if (trendTimer) clearInterval(trendTimer);
  drawAllTrends();
  trendTimer = setInterval(drawAllTrends, 2000);
}
function closeTrendModal() {
  document.getElementById('trendModal').classList.remove('open');
  if (trendTimer) { clearInterval(trendTimer); trendTimer = null; }
}
function populateTrendSelect() {
  const sel = document.getElementById('trendAddSelect');
  sel.innerHTML = '<option value="">+ Add register...</option>';
  for (const r of registers) {
    const opt = document.createElement('option');
    opt.value = r.name;
    opt.textContent = `${r.name} (${r.data_type})`;
    sel.appendChild(opt);
  }
}
function addToTrend(name) {
  if (trendRegisters.find(t => t.name === name)) return;
  const r = registers.find(x => x.name === name);
  if (!r) return;
  const isBool = r.data_type === 'bool';
  const color = getTrendColor(trendRegisters.length);
  trendRegisters.push({ name, isBool, color });
  saveTrendSession();
  renderTrendLegend();
  drawAllTrends();
}
function removeFromTrend(name) {
  const idx = trendRegisters.findIndex(t => t.name === name);
  if (idx >= 0) trendRegisters.splice(idx, 1);
  saveTrendSession();
  renderTrendLegend();
  drawAllTrends();
}
function clearAllTrends() {
  trendRegisters.length = 0;
  saveTrendSession();
  renderTrendLegend();
  drawAllTrends();
}
function saveTrendSession() {
  try { sessionStorage.setItem('trendRegs', JSON.stringify(trendRegisters.map(t => t.name))); } catch {}
}
function restoreTrendSession() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('trendRegs') || '[]');
    for (const name of saved) {
      if (!trendRegisters.find(t => t.name === name)) {
        const r = registers.find(x => x.name === name);
        if (r) {
          const isBool = r.data_type === 'bool';
          const color = getTrendColor(trendRegisters.length);
          trendRegisters.push({ name, isBool, color });
        }
      }
    }
  } catch {}
}
function renderTrendLegend() {
  const el = document.getElementById('trendLegend');
  el.innerHTML = trendRegisters.map(t =>
    `<span class="trend-legend-item" onclick="removeFromTrend('${esc(t.name)}')" title="Click to remove">
      <span class="trend-legend-dot" style="background:${t.color}"></span>
      <span class="trend-legend-name">${esc(t.name)}</span>
      <span class="trend-legend-value" id="tleg-${esc(t.name)}"></span>
    </span>`
  ).join('');
}

async function drawAllTrends() {
  if (!trendRegisters.length) {
    clearCanvas('trendAnalogCanvas');
    clearCanvas('trendBoolCanvas');
    return;
  }
  if (!trendPaused) {
    for (const t of trendRegisters) {
      try { trendLastAllData[t.name] = await apiFetch(`/api/trend/${encodeURIComponent(t.name)}`); }
      catch { trendLastAllData[t.name] = []; }
    }
  }
  const autoY = document.getElementById('trendAutoY').checked;
  const manualMin = parseFloat(document.getElementById('trendYMin').value);
  const manualMax = parseFloat(document.getElementById('trendYMax').value);

  const analogRegs = trendRegisters.filter(t => !t.isBool);
  const boolRegs = trendRegisters.filter(t => t.isBool);

  drawChart('trendAnalogCanvas', analogRegs, trendLastAllData, autoY, manualMin, manualMax, false, trendZoom);
  drawChart('trendBoolCanvas', boolRegs, trendLastAllData, false, 0, 1, true, trendZoom);

  // Update legend values
  for (const t of trendRegisters) {
    const d = trendLastAllData[t.name] || [];
    const lastVal = d.length ? d[d.length - 1].v : '-';
    const el = document.getElementById(`tleg-${t.name}`);
    if (el) el.textContent = typeof lastVal === 'number' ? lastVal.toFixed(2) : String(lastVal);
  }
}

function clearCanvas(id) {
  const canvas = document.getElementById(id);
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * dpr;
  canvas.height = canvas.clientHeight * dpr;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
}

function drawChart(canvasId, regs, allData, autoY, yMin, yMax, isBool, zoom) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth;
  const H = canvas.clientHeight;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  if (!regs.length) {
    ctx.fillStyle = 'rgba(255,255,255,0.15)';
    ctx.font = '12px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No data — add registers from dropdown', W / 2, H / 2);
    return;
  }

  const leftPad = 55;
  const rightPad = 10;
  const topPad = 24;
  const bottomPad = 22;
  const chartW = W - leftPad - rightPad;
  const chartH = H - topPad - bottomPad;

  // Compute Y range
  let min = Infinity, max = -Infinity;
  for (const t of regs) {
    for (const d of (allData[t.name] || [])) {
      const v = typeof d.v === 'number' ? d.v : typeof d.v === 'boolean' ? (d.v ? 1 : 0) : parseFloat(d.v) || 0;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (!autoY && !isNaN(yMin) && !isNaN(yMax)) { min = yMin; max = yMax; }
  if (min === Infinity) { min = 0; max = 1; }
  if (min === max) { min -= 1; max += 1; }

  // Find time range
  let tMin = Infinity, tMax = -Infinity;
  for (const t of regs) {
    for (const d of (allData[t.name] || [])) {
      if (d.t < tMin) tMin = d.t;
      if (d.t > tMax) tMax = d.t;
    }
  }
  if (tMin === Infinity) return;
  if (zoom) { tMin = zoom.tMin; tMax = zoom.tMax; }
  if (tMax === tMin) tMax = tMin + 1;

  // --- Y axis ---
  const gridLines = isBool ? 1 : 4;
  ctx.strokeStyle = 'rgba(255,255,255,0.06)';
  ctx.lineWidth = 1;
  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.font = '10px JetBrains Mono, monospace';
  ctx.textAlign = 'right';
  for (let i = 0; i <= gridLines; i++) {
    const ratio = i / gridLines;
    const y = topPad + chartH * ratio;
    ctx.beginPath(); ctx.moveTo(leftPad, y); ctx.lineTo(leftPad + chartW, y); ctx.stroke();
    const labelVal = max - (max - min) * ratio;
    if (isBool) {
      ctx.fillText(i === 0 ? 'ON' : 'OFF', leftPad - 6, y + 4);
    } else {
      ctx.fillText(labelVal.toFixed(1), leftPad - 6, y + 4);
    }
  }
  // Y axis line
  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.beginPath(); ctx.moveTo(leftPad, topPad); ctx.lineTo(leftPad, topPad + chartH); ctx.stroke();

  // --- X axis ---
  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.beginPath(); ctx.moveTo(leftPad, topPad + chartH); ctx.lineTo(leftPad + chartW, topPad + chartH); ctx.stroke();
  // X time labels
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.font = '9px JetBrains Mono, monospace';
  ctx.textAlign = 'center';
  const xTicks = Math.min(6, Math.floor(chartW / 80));
  for (let i = 0; i <= xTicks; i++) {
    const ratio = i / xTicks;
    const x = leftPad + chartW * ratio;
    const t = tMin + (tMax - tMin) * ratio;
    const d = new Date(t * 1000);
    const label = d.getHours().toString().padStart(2, '0') + ':' +
                  d.getMinutes().toString().padStart(2, '0') + ':' +
                  d.getSeconds().toString().padStart(2, '0');
    ctx.fillText(label, x, topPad + chartH + 14);
    // Tick mark
    ctx.strokeStyle = 'rgba(255,255,255,0.1)';
    ctx.beginPath(); ctx.moveTo(x, topPad + chartH); ctx.lineTo(x, topPad + chartH + 4); ctx.stroke();
  }

  // --- Data lines (clip to chart area) ---
  ctx.save();
  ctx.beginPath();
  ctx.rect(leftPad, topPad, chartW, chartH);
  ctx.clip();
  for (const t of regs) {
    const data = allData[t.name] || [];
    if (!data.length) continue;
    ctx.strokeStyle = t.color;
    ctx.lineWidth = isBool ? 2 : 1.5;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let i = 0; i < data.length; i++) {
      const v = typeof data[i].v === 'number' ? data[i].v : typeof data[i].v === 'boolean' ? (data[i].v ? 1 : 0) : parseFloat(data[i].v) || 0;
      const x = leftPad + ((data[i].t - tMin) / (tMax - tMin)) * chartW;
      const y = topPad + (1 - (v - min) / (max - min)) * chartH;
      if (isBool && i > 0) {
        const prevV = typeof data[i-1].v === 'number' ? data[i-1].v : typeof data[i-1].v === 'boolean' ? (data[i-1].v ? 1 : 0) : parseFloat(data[i-1].v) || 0;
        const prevY = topPad + (1 - (prevV - min) / (max - min)) * chartH;
        ctx.lineTo(x, prevY);
        ctx.lineTo(x, y);
      } else {
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    // Last point dot
    if (data.length) {
      const lastRaw = data[data.length-1].v;
      const lastV = typeof lastRaw === 'number' ? lastRaw : typeof lastRaw === 'boolean' ? (lastRaw ? 1 : 0) : parseFloat(lastRaw) || 0;
      const lx = leftPad + ((data[data.length-1].t - tMin) / (tMax - tMin)) * chartW;
      const ly = topPad + (1 - (lastV - min) / (max - min)) * chartH;
      ctx.fillStyle = t.color;
      ctx.beginPath(); ctx.arc(lx, ly, 3, 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.restore();
}

// --- Trend pause/zoom ---
function toggleTrendPause() {
  trendPaused = !trendPaused;
  const btn = document.getElementById('btnTrendPause');
  btn.textContent = trendPaused ? 'Resume' : 'Pause';
  btn.classList.toggle('btn-log-paused', trendPaused);
  if (!trendPaused) {
    if (trendTimer) clearInterval(trendTimer);
    drawAllTrends();
    trendTimer = setInterval(drawAllTrends, 2000);
  } else {
    if (trendTimer) { clearInterval(trendTimer); trendTimer = null; }
  }
}
function resetTrendZoom() {
  trendZoom = null;
  document.getElementById('btnTrendResetZoom').style.display = 'none';
  drawAllTrends();
}

let trendPanStart = null; // for middle-click or shift+drag pan

function initTrendMouse() {
  const analog = document.getElementById('trendAnalogCanvas');
  const bool = document.getElementById('trendBoolCanvas');
  [analog, bool].forEach(canvas => {
    if (!canvas) return;
    canvas.addEventListener('mousedown', (e) => {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      // Middle button or shift+left = pan
      if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
        e.preventDefault();
        trendPanStart = { x: mx, zoom: trendZoom ? { ...trendZoom } : null, canvas };
        canvas.style.cursor = 'grabbing';
        return;
      }
      // Left button = drag-to-zoom (only when paused)
      if (e.button === 0 && trendPaused) {
        trendDragStart = { x: mx, canvas };
      }
    });
    canvas.addEventListener('mousemove', (e) => {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      // Pan
      if (trendPanStart && trendPanStart.canvas === canvas) {
        applyPan(canvas, trendPanStart.x, mx, trendPanStart.zoom);
        return;
      }
      // Drag zoom overlay
      if (trendDragStart && trendDragStart.canvas === canvas) {
        drawZoomOverlay(canvas, trendDragStart.x, mx);
        return;
      }
      showTrendTooltip(canvas, mx, my, e.clientX, e.clientY);
    });
    canvas.addEventListener('mouseup', (e) => {
      if (trendPanStart && trendPanStart.canvas === canvas) {
        trendPanStart = null;
        canvas.style.cursor = 'crosshair';
        return;
      }
      if (trendDragStart && trendDragStart.canvas === canvas) {
        const rect = canvas.getBoundingClientRect();
        const endX = e.clientX - rect.left;
        applyZoom(canvas, trendDragStart.x, endX);
        trendDragStart = null;
      }
    });
    canvas.addEventListener('mouseleave', () => {
      document.getElementById('trendTooltip').style.display = 'none';
      trendDragStart = null;
      if (trendPanStart) { trendPanStart = null; canvas.style.cursor = 'crosshair'; }
    });
    // Scroll zoom
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      applyScrollZoom(canvas, e);
    }, { passive: false });
  });
}

function applyPan(canvas, startX, currentX, origZoom) {
  const W = canvas.clientWidth;
  const leftPad = 55, rightPad = 10;
  const chartW = W - leftPad - rightPad;
  const dx = (currentX - startX) / chartW;

  // Get full time range from data
  let fullMin = Infinity, fullMax = -Infinity;
  for (const t of trendRegisters) {
    const data = trendLastAllData[t.name] || [];
    for (const d of data) { if (d.t < fullMin) fullMin = d.t; if (d.t > fullMax) fullMax = d.t; }
  }
  if (fullMin === Infinity) return;

  let zMin, zMax;
  if (origZoom) {
    const span = origZoom.tMax - origZoom.tMin;
    const shift = -dx * span;
    zMin = origZoom.tMin + shift;
    zMax = origZoom.tMax + shift;
  } else {
    const span = fullMax - fullMin;
    const shift = -dx * span;
    zMin = fullMin + shift;
    zMax = fullMax + shift;
  }
  trendZoom = { tMin: zMin, tMax: zMax };
  document.getElementById('btnTrendResetZoom').style.display = '';
  drawAllTrends();
}

function applyScrollZoom(canvas, e) {
  const W = canvas.clientWidth;
  const leftPad = 55, rightPad = 10;
  const chartW = W - leftPad - rightPad;
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const ratio = Math.max(0, Math.min(1, (mx - leftPad) / chartW));

  // Get current range
  let tMin = Infinity, tMax = -Infinity;
  for (const t of trendRegisters) {
    const data = trendLastAllData[t.name] || [];
    for (const d of data) { if (d.t < tMin) tMin = d.t; if (d.t > tMax) tMax = d.t; }
  }
  if (tMin === Infinity) return;
  if (trendZoom) { tMin = trendZoom.tMin; tMax = trendZoom.tMax; }

  const span = tMax - tMin;
  const factor = e.deltaY > 0 ? 1.3 : 0.7; // scroll down = zoom out, up = zoom in
  const newSpan = span * factor;
  const pivot = tMin + span * ratio;
  const newMin = pivot - newSpan * ratio;
  const newMax = pivot + newSpan * (1 - ratio);

  trendZoom = { tMin: newMin, tMax: newMax };
  document.getElementById('btnTrendResetZoom').style.display = '';
  drawAllTrends();
}

function showTrendTooltip(canvas, mx, my, pageX, pageY) {
  const tooltip = document.getElementById('trendTooltip');
  const isBoolCanvas = canvas.id === 'trendBoolCanvas';
  const regs = isBoolCanvas ? trendRegisters.filter(t => t.isBool) : trendRegisters.filter(t => !t.isBool);
  if (!regs.length) { tooltip.style.display = 'none'; return; }
  const W = canvas.clientWidth;
  const leftPad = 55, rightPad = 10;
  const chartW = W - leftPad - rightPad;
  if (mx < leftPad || mx > leftPad + chartW) { tooltip.style.display = 'none'; return; }
  const ratio = (mx - leftPad) / chartW;

  // Find time range
  let tMin = Infinity, tMax = -Infinity;
  for (const t of regs) {
    const data = trendLastAllData[t.name] || [];
    for (const d of data) { if (d.t < tMin) tMin = d.t; if (d.t > tMax) tMax = d.t; }
  }
  if (trendZoom) { tMin = trendZoom.tMin; tMax = trendZoom.tMax; }
  if (tMin === Infinity) { tooltip.style.display = 'none'; return; }
  const targetTime = tMin + (tMax - tMin) * ratio;
  const d = new Date(targetTime * 1000);
  const timeStr = d.getHours().toString().padStart(2,'0') + ':' +
                  d.getMinutes().toString().padStart(2,'0') + ':' +
                  d.getSeconds().toString().padStart(2,'0');

  let html = `<div class="trend-tooltip-time">${timeStr}</div>`;
  for (const t of regs) {
    const data = trendLastAllData[t.name] || [];
    let closest = null, minDist = Infinity;
    for (const d of data) {
      const dist = Math.abs(d.t - targetTime);
      if (dist < minDist) { minDist = dist; closest = d; }
    }
    if (closest) {
      const v = typeof closest.v === 'number' ? closest.v.toFixed(2) :
                typeof closest.v === 'boolean' ? (closest.v ? 'ON' : 'OFF') : String(closest.v);
      html += `<div class="trend-tooltip-line"><span class="trend-tooltip-dot" style="background:${t.color}"></span>${t.name}: <b>${v}</b></div>`;
    }
  }
  tooltip.innerHTML = html;
  tooltip.style.display = '';
  const modal = document.getElementById('trendModal').querySelector('.modal-trend');
  const modalRect = modal.getBoundingClientRect();
  tooltip.style.left = (pageX - modalRect.left + 12) + 'px';
  tooltip.style.top = (pageY - modalRect.top - 10) + 'px';
}

function drawZoomOverlay(canvas, startX, endX) {
  drawAllTrends();
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const left = Math.min(startX, endX) * dpr;
  const width = Math.abs(endX - startX) * dpr;
  ctx.fillStyle = 'rgba(56, 189, 248, 0.1)';
  ctx.fillRect(left, 0, width, canvas.height);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
  ctx.lineWidth = 1;
  ctx.strokeRect(left, 0, width, canvas.height);
}

function applyZoom(canvas, startX, endX) {
  const W = canvas.clientWidth;
  const leftPad = 55, rightPad = 10;
  const chartW = W - leftPad - rightPad;
  const x1 = Math.max(Math.min(startX, endX) - leftPad, 0) / chartW;
  const x2 = Math.min(Math.max(startX, endX) - leftPad, chartW) / chartW;
  if (Math.abs(x2 - x1) < 0.02) return; // too small

  // Find global time range
  let tMin = Infinity, tMax = -Infinity;
  for (const t of trendRegisters) {
    const data = trendLastAllData[t.name] || [];
    for (const d of data) { if (d.t < tMin) tMin = d.t; if (d.t > tMax) tMax = d.t; }
  }
  if (trendZoom) { tMin = trendZoom.tMin; tMax = trendZoom.tMax; }
  if (tMin === Infinity) return;

  trendZoom = { tMin: tMin + (tMax - tMin) * x1, tMax: tMin + (tMax - tMin) * x2 };
  document.getElementById('btnTrendResetZoom').style.display = '';
  drawAllTrends();
}

// --- Simulation cycle visibility ---
function updateSimCycleVisibility() {
  const mode = document.getElementById('editSimMode').value;
  document.getElementById('editSimCycleGroup').style.display =
    (mode === 'ramp' || mode === 'sine' || mode === 'step') ? '' : 'none';
}

// --- Custom confirm dialog (replaces native confirm) ---
let _confirmResolve = null;
function showConfirm(title, message) {
  return new Promise(resolve => {
    _confirmResolve = resolve;
    document.getElementById('confirmTitle').textContent = title;
    document.getElementById('confirmMessage').textContent = message;
    document.getElementById('confirmModal').classList.add('open');
  });
}
function _closeConfirm(result) {
  document.getElementById('confirmModal').classList.remove('open');
  if (_confirmResolve) { _confirmResolve(result); _confirmResolve = null; }
}

// --- Communication Log ---
const MAX_LOG_LINES = 500;
let logPaused = false;
const logBuffer = []; // keep all lines for save

function toggleLogPause() {
  logPaused = !logPaused;
  const btn = document.getElementById('btnPauseLog');
  btn.textContent = logPaused ? 'Resume' : 'Pause';
  btn.classList.toggle('btn-log-paused', logPaused);
}

async function saveLog() {
  const text = logBuffer.join('\n');
  const now = new Date();
  const ts = now.getFullYear().toString()
    + String(now.getMonth()+1).padStart(2,'0')
    + String(now.getDate()).padStart(2,'0') + '_'
    + String(now.getHours()).padStart(2,'0')
    + String(now.getMinutes()).padStart(2,'0')
    + String(now.getSeconds()).padStart(2,'0');
  const filename = `modbus_log_${ts}.txt`;
  if (window.pywebview && window.pywebview.api) {
    const path = await window.pywebview.api.save_file_dialog(text, filename);
    if (path) toast('Log saved to ' + path, 'success');
  } else {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('Log saved', 'success');
  }
}

function appendLog(entry) {
  const d = entry;
  let plainText;

  if (d.pkt) {
    plainText = `${d.dir}:${d.id}-${d.hex}`;
  } else {
    const vals = d.values ? ` [${d.values.join(', ')}]` : '';
    plainText = `[${d.time || ''}] ${d.dir || ''} ${d.fc_name || ''} addr=${d.addr} count=${d.count}${vals}`;
  }
  logBuffer.push(plainText);
  if (logBuffer.length > 5000) logBuffer.splice(0, logBuffer.length - 5000);

  if (logPaused) return;

  const body = document.getElementById('logBody');
  if (!body) return;
  const line = document.createElement('div');
  line.className = 'log-line';

  if (d.pkt) {
    const dirClass = d.dir === 'Rx' ? 'log-dir-rx' : 'log-dir-tx';
    line.innerHTML = `<span class="${dirClass}">${d.dir}</span>:<span class="log-time">${d.id}</span>-<span class="log-hex">${d.hex}</span>`;
  } else {
    const vals = d.values ? ` [${d.values.map(v => typeof v === 'number' ? '0x' + v.toString(16).toUpperCase() : v).join(', ')}]` : '';
    const dirClass = d.dir === 'RX' ? 'log-dir-rx' : 'log-dir-tx';
    line.innerHTML = `<span class="log-time">[${esc(d.time || '')}]</span> `
      + `<span class="${dirClass}">${esc(d.dir || '')}</span> `
      + `<span class="log-fc">${esc(d.fc_name || '')}</span> `
      + `<span class="log-addr">addr=${d.addr} count=${d.count}</span>`
      + `<span class="log-vals">${esc(vals)}</span>`;
  }

  body.appendChild(line);
  while (body.children.length > MAX_LOG_LINES) body.removeChild(body.firstChild);
  body.scrollTop = body.scrollHeight;
}
function clearLog() {
  const body = document.getElementById('logBody');
  if (body) body.innerHTML = '';
  logBuffer.length = 0;
}

// --- Profile management ---
async function loadProfiles() {
  try {
    const data = await apiFetch('/api/profiles');
    const sel = document.getElementById('profileSelect');
    sel.innerHTML = '';
    for (const name of data.profiles) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      if (name === data.active) opt.selected = true;
      sel.appendChild(opt);
    }
  } catch { /* ignore */ }
}

async function switchProfile() {
  const name = document.getElementById('profileSelect').value;
  try {
    await apiFetch('/api/profiles/switch', { method: 'PUT', body: JSON.stringify({ name }) });
    await loadConfig();
    await loadRegisters();
    // Stop all random
    for (const idx in simState) { stopSim(parseInt(idx)); }
    toast(`Switched to "${name}"`, 'success');
  } catch (e) { toast('Switch failed: ' + e.message, 'error'); }
}

function openAddModal() {
  const btnStart = document.getElementById('btnStart');
  if (btnStart && btnStart.disabled) {
    toast('Stop the engine before adding points', 'error');
    return;
  }
  document.getElementById('addModal').classList.add('open');
}

async function openNewProfileModal() {
  document.getElementById('newProfileName').value = '';
  const sel = document.getElementById('newProfilePreset');
  sel.innerHTML = '<option value="">Empty (Default registers)</option>';
  try {
    const presets = await apiFetch('/api/profiles/presets');
    for (const p of presets) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = p;
      sel.appendChild(opt);
    }
  } catch {}
  document.getElementById('newProfileModal').classList.add('open');
}
function closeNewProfileModal() {
  document.getElementById('newProfileModal').classList.remove('open');
}
async function createNewProfile() {
  const name = document.getElementById('newProfileName').value.trim();
  const preset = document.getElementById('newProfilePreset').value;
  if (!name) { toast('Enter a profile name', 'error'); return; }
  try {
    await apiFetch('/api/profiles', { method: 'POST', body: JSON.stringify({ name, preset }) });
    await loadProfiles();
    await apiFetch('/api/profiles/switch', { method: 'PUT', body: JSON.stringify({ name }) });
    document.getElementById('profileSelect').value = name;
    await loadConfig();
    await loadRegisters();
    closeNewProfileModal();
    toast(`Profile "${name}" created` + (preset ? ` from ${preset}` : ''), 'success');
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

async function deleteCurrentProfile() {
  const name = document.getElementById('profileSelect').value;
  const ok = await showConfirm('Delete Profile', `Delete profile "${name}"?`);
  if (!ok) return;
  try {
    await apiFetch(`/api/profiles/${encodeURIComponent(name)}`, { method: 'DELETE' });
    await loadProfiles();
    // Switch to whatever is now active
    const data = await apiFetch('/api/profiles');
    await apiFetch('/api/profiles/switch', { method: 'PUT', body: JSON.stringify({ name: data.active }) });
    await loadConfig();
    await loadRegisters();
    toast(`Deleted "${name}"`, 'success');
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

async function saveCurrentProfile() {
  const name = document.getElementById('profileSelect').value;
  try {
    await apiFetch('/api/profiles/save', { method: 'PUT', body: JSON.stringify({ name }) });
    toast(`Saved "${name}"`, 'success');
  } catch (e) { toast('Failed: ' + e.message, 'error'); }
}

// --- Help content ---
const HELP_CONTENT = {
quickstart: `
<h3>Quick Start</h3>
<h4>1. Profiles</h4>
<p>Use the <b>Profile</b> section at the top of the sidebar to manage configurations:</p>
<ul>
<li>Select a profile from the dropdown to load its settings and registers</li>
<li>Click <b>+</b> to create a new profile — choose a preset template (AHU, Chiller, Power Meter) or start empty</li>
<li>Click <b>Save</b> to persist changes to the current profile</li>
<li>Each profile is saved to its own file — multiple instances can run different profiles simultaneously</li>
</ul>
<h4>2. Server Mode — TCP (Simulate a device)</h4>
<ol>
<li>Select <code>Server / Slave</code> mode and <code>TCP</code> transport</li>
<li>Set <code>Interface</code> (127.0.0.1 for local, 0.0.0.0 for all interfaces) and <code>TCP Port</code> (default 502)</li>
<li>Click <b>Save Config</b> then <b>Start</b></li>
<li>Your simulator is now listening — connect any Modbus master to read/write registers</li>
</ol>
<p><b>Example:</b> Start server on 127.0.0.1:502 → open QModMaster → connect to 127.0.0.1:502 → FC03 Read Holding Registers addr 0 count 2 → reads float32 22.5</p>

<h4>3. Server Mode — RTU (Simulate a device on RS-485)</h4>
<ol>
<li>Connect a <b>USB-to-RS485 adapter</b> to your PC</li>
<li>Select <code>Server / Slave</code> mode and <code>RTU</code> transport</li>
<li>Select the <code>Serial Port</code> (e.g. COM3), set <code>Baud Rate</code>, <code>Parity</code>, <code>Data Bits</code>, <code>Stop Bits</code></li>
<li>Click <b>Save Config</b> then <b>Start</b></li>
</ol>
<p><b>Important:</b> Baud/parity/stop bits must match all devices on the RS-485 bus.</p>

<h4>4. Client Mode (Poll a remote device)</h4>
<ol>
<li>Select <code>Client / Master</code> mode</li>
<li>For TCP: set <code>Target Host</code> and <code>Target Port</code></li>
<li>For RTU: select <code>Serial Port</code> and serial parameters</li>
<li>Set <code>Device ID</code> (Unit ID of target), <code>Poll Interval</code>, and <code>Timeout</code></li>
<li>Click <b>Save Config</b> then <b>Start</b></li>
</ol>
<p>The simulator polls the target device at the configured interval and displays live values in the register table. Works for both TCP and RTU.</p>

<h4>5. Config Workflow</h4>
<ul>
<li>When you change any connection setting, the Save button shows <b>"Save Config *"</b> (yellow) to remind you to save</li>
<li>Click <b>Save Config</b> to persist changes</li>
<li>You must <b>Stop</b> and <b>Start</b> the engine for new settings to take effect</li>
<li>You cannot start the engine while config is unsaved — save first</li>
</ul>

<h4>6. Add / Edit Points</h4>
<ul>
<li>Click <b>+ Add</b> in the toolbar to create a new register point (the engine must be stopped)</li>
<li>Assign a <b>Unit ID</b> to each point (see Multi-Unit ID below)</li>
<li>Edit values directly in the table — type a value and press Enter</li>
<li>Coils and Discrete Inputs: click the <b>ON/OFF toggle</b> to switch</li>
<li>Click the <b>edit button</b> for full settings (name, scale, byte order, simulation)</li>
<li>Import/Export points via CSV — also requires engine to be stopped</li>
</ul>

<h4>7. Multi-Unit ID (Multiple devices on one port)</h4>
<p>Simulate multiple Modbus devices on a single TCP port or RTU serial bus:</p>
<ul>
<li>Each register point has a <b>Unit ID</b> (UID) field — set it when adding or editing</li>
<li>Registers with different UIDs act as separate devices with independent values</li>
<li>Same address on different UIDs = different values (like real devices on a bus)</li>
<li>Use the <b>UID filter</b> dropdown in the toolbar to view registers for a specific device</li>
</ul>
<p><b>Example — TCP:</b> Port 502 with UID 1 (AHU), UID 2 (Chiller), UID 3 (Power Meter). A SCADA connects to port 502 and reads each device by specifying the Unit ID in the request.</p>
<p><b>Example — RTU:</b> COM3 with UID 1, 2, 3. A PLC on the RS-485 bus polls each slave by Unit ID — exactly like a real multi-device bus.</p>

<h4>8. Value Simulation</h4>
<ul>
<li>Click the edit button on any register, then enable <b>Value Simulation</b></li>
<li>Choose a mode:</li>
</ul>
<table>
<tr><th>Mode</th><th>Behavior</th><th>Example</th></tr>
<tr><td>Random</td><td>Random value between min and max</td><td>Temperature fluctuation 20-25</td></tr>
<tr><td>Ramp</td><td>Linear sweep min→max→min (triangle)</td><td>Valve slowly opening/closing</td></tr>
<tr><td>Sine</td><td>Sine wave between min and max</td><td>Power load cycle</td></tr>
<tr><td>Step</td><td>Toggle between min and max</td><td>On/off cycling</td></tr>
</table>
<p>Set <b>Interval</b> (update frequency) and <b>Cycle Period</b> (time for one full pattern).</p>
`,

ui: `
<h3>UI Guide</h3>
<h4>Sidebar</h4>
<table>
<tr><th>Section</th><th>Description</th></tr>
<tr><td>Profile</td><td>Save/load/switch between register configurations. Click <b>+</b> to create from presets (AHU, Chiller, Power Meter) or empty. Each profile saves to its own file for multi-instance use</td></tr>
<tr><td>Connection</td><td>Mode (Server/Client), Transport (TCP/RTU). TCP: set IP + Port. RTU: select COM port + baud/parity/databits/stopbits. Settings show <b>"Save Config *"</b> (yellow) when changed — save before starting</td></tr>
<tr><td>Start/Stop</td><td>Start or stop the Modbus engine. TX/RX counters show traffic, dots flash on activity. Engine state shows Running/Stopped</td></tr>
<tr><td>Shutdown</td><td>Gracefully close the application and release all ports</td></tr>
</table>
<h4>Top Bar</h4>
<table>
<tr><th>Element</th><th>Description</th></tr>
<tr><td>Status badge</td><td>Shows Listening (server) / Connected (client) / Stopped with green/gray indicator</td></tr>
<tr><td>N clients</td><td>Number of Modbus masters currently connected (server mode)</td></tr>
<tr><td>Mode label</td><td>Shows SERVER or CLIENT</td></tr>
<tr><td>? button</td><td>Opens this help page</td></tr>
</table>
<h4>Register Table</h4>
<table>
<tr><th>Column</th><th>Description</th></tr>
<tr><td>UID</td><td>Unit ID — color-coded per device. Registers with different UIDs are independent devices</td></tr>
<tr><td>Address</td><td>Table badge (CO/DI/IR/HR) + Data Model address (40001) + PDU address (0)</td></tr>
<tr><td>Name</td><td>Point name. <b>RO</b> = read-only (Discrete Input / Input Register)</td></tr>
<tr><td>Type</td><td>Data type (bool, uint16, float32, etc.)</td></tr>
<tr><td>Value</td><td>Current value. <b>Inline editable</b> — type and press Enter. Bool types show ON/OFF toggle. Green dot = simulation active</td></tr>
<tr><td>Raw Registers</td><td>Raw 16-bit hex values in Modbus datastore — compare with device documentation to verify byte order</td></tr>
<tr><td>Unit</td><td>Engineering units (degC, %, kW, etc.)</td></tr>
<tr><td>Byte Order</td><td>ABCD/CDAB/BADC/DCBA for 32-bit, ABCDEFGH etc. for 64-bit</td></tr>
<tr><td>Actions</td><td>Edit (settings, simulation) / Delete</td></tr>
</table>
<h4>Toolbar</h4>
<table>
<tr><th>Element</th><th>Function</th></tr>
<tr><td>Table tabs</td><td>Filter by register type: All / Coils / Discrete Inputs / Input Registers / Holding Registers</td></tr>
<tr><td>UID filter</td><td>Filter by Unit ID — show registers for a specific device or all</td></tr>
<tr><td>Search</td><td>Filter registers by name — type to search instantly</td></tr>
<tr><td>Trend</td><td>Open trend chart modal — multi-register, zoom, pan, tooltip</td></tr>
<tr><td>Import</td><td>Import points from CSV file. Choose mode: Overwrite / Skip duplicates / Replace All. Engine must be stopped</td></tr>
<tr><td>Export</td><td>Export all points to CSV with Save-As dialog (includes Unit ID column)</td></tr>
<tr><td>+ Add</td><td>Add a new register point. Engine must be stopped</td></tr>
</table>
<h4>Trend Chart Modal</h4>
<p>Open via the <b>Trend</b> button. Add multiple registers to monitor values over time.</p>
<table>
<tr><th>Action</th><th>How</th></tr>
<tr><td>Add register</td><td>Use the dropdown at the top to add registers to the chart. Click legend item to remove</td></tr>
<tr><td>Tooltip</td><td>Hover mouse on chart — shows time + value for all plotted registers</td></tr>
<tr><td>Scroll Zoom</td><td>Mouse wheel up/down — zooms at cursor position</td></tr>
<tr><td>Pan</td><td><span class="key">Shift</span> + drag, or middle-click drag left/right</td></tr>
<tr><td>Drag Zoom</td><td>Click <b>Pause</b> first, then drag to select a time range</td></tr>
<tr><td>Y-Axis</td><td>Uncheck <b>Auto Y</b> to set manual min/max for the Y axis</td></tr>
<tr><td>Reset</td><td>Click <b>Reset Zoom</b> to return to full view</td></tr>
</table>
<p>The chart has two sections: <b>Analog</b> (top, for numeric types) and <b>Digital</b> (bottom, for bool/coil types with step display). Added registers are remembered during the session.</p>
<h4>Communication Log</h4>
<p>Shows raw Modbus frames in hex format for both TCP and RTU:</p>
<pre>Rx:000001-00 01 00 00 00 06 01 03 00 00 00 0A      (TCP request)
Tx:000002-00 01 00 00 00 17 01 03 14 41 B4 00 00 ... (TCP response)

Rx:000003-01 03 00 00 00 02 C4 0B                    (RTU request)
Tx:000004-01 03 04 41 B4 00 00 9B D4                  (RTU response)</pre>
<p><b>Pause</b> — freeze display (data still buffered). <b>Save</b> — export log as .txt file with timestamp. <b>Clear</b> — reset log and buffer.</p>
<h4>Address Overlap Warning</h4>
<p>When adding a register that overlaps with an existing register at the same address range and Unit ID, a warning toast is displayed. For example, a float32 at address 0 occupies addresses 0-1 — adding another register at address 1 on the same UID will trigger a warning. Adjust PDU addresses to avoid conflicts.</p>
`,

protocol: `
<h3>Modbus Protocol Overview</h3>
<p>Modbus is a serial communication protocol developed by Modicon in 1979. It is widely used in industrial automation (PLC, sensor, meter, VFD, BMS).</p>
<h4>Architecture</h4>
<ul>
<li><b>Master/Client</b> — initiates requests (reads/writes)</li>
<li><b>Slave/Server</b> — responds to requests, holds data in registers</li>
<li>Each slave has a <b>Unit ID</b> (1–247)</li>
<li><b>No discovery</b> — you must know the target address</li>
</ul>
<h4>Transport</h4>
<table>
<tr><th>Type</th><th>Medium</th><th>Port</th><th>Frame</th></tr>
<tr><td>Modbus TCP</td><td>Ethernet/IP</td><td>502</td><td>MBAP header + PDU (no CRC)</td></tr>
<tr><td>Modbus RTU</td><td>RS-485 serial</td><td>COM port</td><td>Binary + CRC16</td></tr>
</table>
<h4>Modbus TCP Frame (MBAP)</h4>
<pre>| Transaction ID | Protocol ID | Length | Unit ID | FC | Data... |
|    2 bytes     |   2 bytes   | 2 bytes| 1 byte  | 1  | N bytes |</pre>
<table>
<tr><th>Field</th><th>Bytes</th><th>Description</th></tr>
<tr><td>Transaction ID</td><td>2</td><td>Sequence number to match request/response</td></tr>
<tr><td>Protocol ID</td><td>2</td><td>Always 0x0000 for Modbus</td></tr>
<tr><td>Length</td><td>2</td><td>Number of bytes following (Unit ID + PDU)</td></tr>
<tr><td>Unit ID</td><td>1</td><td>Slave/device address (1–247)</td></tr>
<tr><td>Function Code</td><td>1</td><td>Operation to perform (see Function Codes tab)</td></tr>
<tr><td>Data</td><td>N</td><td>Request parameters or response data</td></tr>
</table>
<h4>Data Model — 4 Tables</h4>
<table>
<tr><th>Table</th><th>Size</th><th>Access</th><th>Address Range</th></tr>
<tr><td>Coils</td><td>1 bit</td><td>Read/Write</td><td>0xxxx (00001–)</td></tr>
<tr><td>Discrete Inputs</td><td>1 bit</td><td>Read only</td><td>1xxxx (10001–)</td></tr>
<tr><td>Input Registers</td><td>16 bit</td><td>Read only</td><td>3xxxx (30001–)</td></tr>
<tr><td>Holding Registers</td><td>16 bit</td><td>Read/Write</td><td>4xxxx (40001–)</td></tr>
</table>
<h4>Modbus TCP — Details</h4>
<ul>
<li>Runs over standard <b>Ethernet / IP</b> network</li>
<li>Default port: <b>502</b> (privileged — may need admin rights)</li>
<li>Uses <b>MBAP header</b> (7 bytes) for framing — no CRC needed (TCP handles reliability)</li>
<li><b>Transaction ID</b> matches request to response — allows concurrent requests</li>
<li>Multiple clients can connect to one server simultaneously</li>
<li>No distance limit (standard Ethernet)</li>
</ul>

<h4>Modbus RTU — Details</h4>
<ul>
<li>Runs over <b>RS-485</b> serial bus (2-wire: A, B + GND)</li>
<li>Requires <b>USB-to-RS485 adapter</b> hardware</li>
<li><b>Half-duplex</b> — only one device talks at a time</li>
<li>Frame uses <b>CRC16</b> (2 bytes) for error detection</li>
<li>No Transaction ID — communication is strictly sequential (request → wait → response)</li>
</ul>

<h4>RTU Serial Parameters</h4>
<table>
<tr><th>Parameter</th><th>Common Values</th><th>Notes</th></tr>
<tr><td>Baud Rate</td><td>9600, 19200, 38400, 115200</td><td>Must match all devices on bus. 9600 most common</td></tr>
<tr><td>Parity</td><td>None (N), Even (E), Odd (O)</td><td>Even parity + 1 stop bit is Modbus standard default</td></tr>
<tr><td>Data Bits</td><td>8</td><td>Always 8 for Modbus RTU</td></tr>
<tr><td>Stop Bits</td><td>1 or 2</td><td>Use 2 stop bits if parity = None</td></tr>
</table>

<h4>RTU Bus Topology</h4>
<pre>
  ┌──────┐    RS-485 Bus (A, B, GND)    ┌──────┐    ┌──────┐
  │Master├──────────┬───────────────────┤Slave1├────┤Slave2│ ...
  │(ID=0)│          │                   │(ID=1)│    │(ID=2)│
  └──────┘     120Ω termination         └──────┘    └──────┘
               (at both ends)
</pre>
<ul>
<li><b>Max devices</b>: 32 per segment (247 with repeaters)</li>
<li><b>Max cable length</b>: ~1200m at 9600 baud (shorter at higher speeds)</li>
<li><b>Termination</b>: 120Ω resistor at both ends of the bus</li>
<li><b>Daisy-chain</b> wiring — no star topology</li>
</ul>

<h4>RTU Frame Timing</h4>
<p>Frames are separated by <b>silence of 3.5 character times</b> (e.g. ~4ms at 9600 baud). If there's a gap > 1.5 char times within a frame, it's treated as an error.</p>

<h4>TCP vs RTU — When to use which</h4>
<table>
<tr><th></th><th>Use TCP when...</th><th>Use RTU when...</th></tr>
<tr><td>Network</td><td>Ethernet available</td><td>Only serial RS-485</td></tr>
<tr><td>Distance</td><td>Any (over IP network)</td><td>< 1200m direct cable</td></tr>
<tr><td>Speed</td><td>Fast (Ethernet speed)</td><td>Limited by baud rate</td></tr>
<tr><td>Devices</td><td>Multiple clients to one server</td><td>One master, many slaves on bus</td></tr>
<tr><td>Typical use</td><td>BMS, SCADA over LAN</td><td>PLC, sensors, meters on field bus</td></tr>
<tr><td>Cost</td><td>Standard Ethernet</td><td>Needs RS-485 adapter</td></tr>
</table>

<h4>Addressing</h4>
<p>Modbus has two address conventions — a common source of bugs:</p>
<table>
<tr><th>Convention</th><th>Example</th><th>Description</th></tr>
<tr><td>Data Model (1-based)</td><td>40001</td><td>Used in documentation, includes table prefix</td></tr>
<tr><td>PDU (0-based)</td><td>0</td><td>Actually sent in the protocol frame</td></tr>
</table>
<p><code>PDU address = Data Model address (remove prefix) - 1</code></p>
<p>Example: <code>40001</code> → PDU <code>0</code>, <code>30005</code> → PDU <code>4</code></p>
`,

datatypes: `
<h3>Data Types &amp; Register Mapping</h3>
<p>Each Modbus register is 16-bit (2 bytes). Larger types span multiple consecutive registers.</p>
<table>
<tr><th>Data Type</th><th>Registers</th><th>Range</th><th>Notes</th></tr>
<tr><td><code>bool</code></td><td>—</td><td>0 / 1</td><td>Coils and Discrete Inputs (1-bit)</td></tr>
<tr><td><code>uint16</code></td><td>1</td><td>0 – 65,535</td><td>Most common register type</td></tr>
<tr><td><code>int16</code></td><td>1</td><td>-32,768 – 32,767</td><td>Signed 16-bit</td></tr>
<tr><td><code>uint32</code></td><td>2</td><td>0 – 4.29 billion</td><td></td></tr>
<tr><td><code>int32</code></td><td>2</td><td>±2.1 billion</td><td></td></tr>
<tr><td><code>float32</code></td><td>2</td><td>IEEE-754 single</td><td>Most common for analog values</td></tr>
<tr><td><code>uint64</code></td><td>4</td><td>0 – 1.8×10¹⁹</td><td>Energy counters. Values > 2⁵³ sent as string in JSON</td></tr>
<tr><td><code>int64</code></td><td>4</td><td>±9.2×10¹⁸</td><td></td></tr>
<tr><td><code>float64</code></td><td>4</td><td>IEEE-754 double</td><td>High precision</td></tr>
<tr><td><code>string</code></td><td>N</td><td>ASCII</td><td>2 characters per register</td></tr>
</table>
<h4>Scale &amp; Offset</h4>
<p>Some devices store scaled values. Example: register value <code>225</code> with scale <code>0.1</code> = actual value <code>22.5</code></p>
<p>Formula: <code>actual = raw × scale + offset</code></p>
`,

byteorder: `
<h3>Byte Order (Endianness)</h3>
<p>The #1 cause of misread values in Modbus. Different devices use different byte arrangements.</p>
<h4>Two Independent Settings</h4>
<ul>
<li><b>Word Order</b> — order of 16-bit registers when value spans 2+ registers</li>
<li><b>Byte Order</b> — order of bytes within each 16-bit register</li>
</ul>
<h4>32-bit (2 registers)</h4>
<p>Example: <code>float32 22.5</code> = bytes <code>41 B4 00 00</code></p>
<table>
<tr><th>Name</th><th>Code</th><th>Word</th><th>Byte</th><th>Reg[0]</th><th>Reg[1]</th></tr>
<tr><td>Big-endian</td><td>ABCD</td><td>Big</td><td>Big</td><td><code>0x41B4</code></td><td><code>0x0000</code></td></tr>
<tr><td>Little-endian</td><td>DCBA</td><td>Little</td><td>Little</td><td><code>0x0000</code></td><td><code>0xB441</code></td></tr>
<tr><td>Big-endian byte swap</td><td>BADC</td><td>Big</td><td>Little</td><td><code>0xB441</code></td><td><code>0x0000</code></td></tr>
<tr><td>Little-endian byte swap</td><td>CDAB</td><td>Little</td><td>Big</td><td><code>0x0000</code></td><td><code>0x41B4</code></td></tr>
</table>
<h4>64-bit (4 registers)</h4>
<p>Example: <code>0x1122334455667788</code></p>
<table>
<tr><th>Name</th><th>Code</th><th>Reg[0]</th><th>Reg[1]</th><th>Reg[2]</th><th>Reg[3]</th></tr>
<tr><td>Big-endian</td><td>ABCDEFGH</td><td><code>0x1122</code></td><td><code>0x3344</code></td><td><code>0x5566</code></td><td><code>0x7788</code></td></tr>
<tr><td>Little-endian</td><td>HGFEDCBA</td><td><code>0x8877</code></td><td><code>0x6655</code></td><td><code>0x4433</code></td><td><code>0x2211</code></td></tr>
<tr><td>Big-endian byte swap</td><td>BADCFEHG</td><td><code>0x2211</code></td><td><code>0x4433</code></td><td><code>0x6655</code></td><td><code>0x8877</code></td></tr>
<tr><td>Little-endian byte swap</td><td>GHEFCDAB</td><td><code>0x7788</code></td><td><code>0x5566</code></td><td><code>0x3344</code></td><td><code>0x1122</code></td></tr>
</table>
<h4>How to find the correct byte order</h4>
<ol>
<li>Read the raw register values from the device</li>
<li>Compare with a known value (e.g., temperature displayed on the device)</li>
<li>Try each byte order until the decoded value matches</li>
<li>Most devices use <b>Big-endian (ABCD)</b> — try this first</li>
</ol>
`,

fccodes: `
<h3>Function Codes</h3>
<table>
<tr><th>FC</th><th>Name</th><th>Table</th><th>Operation</th></tr>
<tr><td><code>01</code></td><td>Read Coils</td><td>Coils</td><td>Read 1–2000 coil bits</td></tr>
<tr><td><code>02</code></td><td>Read Discrete Inputs</td><td>Discrete Inputs</td><td>Read 1–2000 input bits</td></tr>
<tr><td><code>03</code></td><td>Read Holding Registers</td><td>Holding</td><td>Read 1–125 registers</td></tr>
<tr><td><code>04</code></td><td>Read Input Registers</td><td>Input</td><td>Read 1–125 registers</td></tr>
<tr><td><code>05</code></td><td>Write Single Coil</td><td>Coils</td><td>Write one coil (0xFF00=ON, 0x0000=OFF)</td></tr>
<tr><td><code>06</code></td><td>Write Single Register</td><td>Holding</td><td>Write one 16-bit register</td></tr>
<tr><td><code>15</code></td><td>Write Multiple Coils</td><td>Coils</td><td>Write N coils at once</td></tr>
<tr><td><code>16</code></td><td>Write Multiple Registers</td><td>Holding</td><td>Write N registers at once</td></tr>
</table>
<h4>Exception Responses</h4>
<p>When an error occurs, the server responds with FC + 0x80 and an exception code:</p>
<table>
<tr><th>Code</th><th>Name</th><th>Meaning</th></tr>
<tr><td><code>0x01</code></td><td>Illegal Function</td><td>Function code not supported</td></tr>
<tr><td><code>0x02</code></td><td>Illegal Data Address</td><td>Address out of range</td></tr>
<tr><td><code>0x03</code></td><td>Illegal Data Value</td><td>Invalid value in request</td></tr>
<tr><td><code>0x04</code></td><td>Server Device Failure</td><td>Internal error</td></tr>
</table>
<h4>Modbus TCP — Read Holding Registers (FC03)</h4>
<p>Read 2 registers starting at address 0 from Unit ID 1 → returns float32 22.5</p>
<pre>Request:  00 01 00 00 00 06 01 03 00 00 00 02
          ├─────────────────┤ ├──────────────┤
          MBAP header         PDU

  00 01  Transaction ID = 1
  00 00  Protocol ID = Modbus
  00 06  Length = 6 bytes follow
  01     Unit ID = 1
  03     FC = Read Holding Registers
  00 00  Start address = 0 (PDU) = 40001
  00 02  Quantity = 2 registers</pre>
<pre>Response: 00 01 00 00 00 07 01 03 04 41 B4 00 00
          ├─────────────────┤ ├──────────────────┤
          MBAP header         PDU

  00 01  Transaction ID = 1 (matches request)
  00 00  Protocol ID
  00 07  Length = 7 bytes follow
  01     Unit ID = 1
  03     FC = Read Holding Registers
  04     Byte count = 4 (2 regs × 2 bytes)
  41 B4  Register 0 = 0x41B4 ┐
  00 00  Register 1 = 0x0000 ┘ float32 = 22.5</pre>

<h4>Modbus TCP — Write Single Register (FC06)</h4>
<p>Write value 500 (0x01F4) to address 2, Unit ID 1</p>
<pre>Request:  00 02 00 00 00 06 01 06 00 02 01 F4
  00 02  Transaction ID = 2
  01     Unit ID = 1
  06     FC = Write Single Register
  00 02  Address = 2 (PDU) = 40003
  01 F4  Value = 500 (scale 0.1 = 50.0%)

Response: 00 02 00 00 00 06 01 06 00 02 01 F4
  (echo — identical to request = success)</pre>

<h4>Modbus TCP — Write Multiple Registers (FC16)</h4>
<p>Write float32 25.0 (2 registers) to address 0</p>
<pre>Request:  00 03 00 00 00 0B 01 10 00 00 00 02 04 41 C8 00 00
  00 03  Transaction ID = 3
  01     Unit ID = 1
  10     FC = 16 (0x10) Write Multiple Registers
  00 00  Start address = 0
  00 02  Quantity = 2 registers
  04     Byte count = 4
  41 C8  Register 0 = 0x41C8 ┐
  00 00  Register 1 = 0x0000 ┘ float32 = 25.0

Response: 00 03 00 00 00 06 01 10 00 00 00 02
  (confirms address 0, quantity 2 written)</pre>

<h4>Modbus RTU — Read Holding Registers (FC03)</h4>
<p>Same operation but on serial (RS-485) — no MBAP header, uses CRC16 instead</p>
<pre>Request:  01 03 00 00 00 02 C4 0B
          ├┤ ├┤ ├───┤ ├───┤ ├───┤
          │  FC Start  Count CRC16
          Unit ID=1

  01     Unit ID = 1 (slave address)
  03     FC = Read Holding Registers
  00 00  Start address = 0
  00 02  Quantity = 2
  C4 0B  CRC16 checksum (auto-calculated)</pre>
<pre>Response: 01 03 04 41 B4 00 00 9B D4
          ├┤ ├┤ ├┤ ├──────────┤ ├───┤
          │  FC Len  Data        CRC16
          Unit ID=1

  01     Unit ID = 1
  03     FC = Read Holding Registers
  04     Byte count = 4
  41 B4  Register 0 ┐
  00 00  Register 1 ┘ float32 = 22.5
  9B D4  CRC16 checksum</pre>

<h4>TCP vs RTU Frame Comparison</h4>
<table>
<tr><th></th><th>Modbus TCP</th><th>Modbus RTU</th></tr>
<tr><td>Header</td><td>MBAP (7 bytes: TxID + Protocol + Length + Unit)</td><td>Unit ID only (1 byte)</td></tr>
<tr><td>Error check</td><td>None (TCP handles it)</td><td>CRC16 (2 bytes at end)</td></tr>
<tr><td>PDU</td><td>Identical</td><td>Identical</td></tr>
<tr><td>Addressing</td><td>IP + Port + Unit ID</td><td>Serial port + Unit ID</td></tr>
<tr><td>Transaction ID</td><td>Yes (match req/resp)</td><td>No (serial is sequential)</td></tr>
<tr><td>Max frame</td><td>260 bytes</td><td>256 bytes</td></tr>
</table>
`,

troubleshoot: `
<h3>Troubleshooting</h3>
<h4>Cannot connect / No response</h4>
<ul>
<li>Check IP address and port are correct</li>
<li>Check firewall allows the port (502 or custom)</li>
<li>Verify Unit ID matches the target device</li>
<li>Port 502 requires admin/root privileges on some systems — use a higher port for testing</li>
<li>Check if another program is already using the port</li>
</ul>
<h4>Values are wrong / garbled</h4>
<ul>
<li><b>#1 cause: wrong byte order</b> — try all 4 options (ABCD, CDAB, BADC, DCBA)</li>
<li>Check the data type matches the device specification (uint16 vs float32 etc.)</li>
<li>Check scale/offset — some devices store raw integer values that need scaling</li>
<li>Compare Raw Registers in the table with device documentation</li>
</ul>
<h4>Address off by one</h4>
<ul>
<li>Some tools use 0-based (PDU) addressing, others use 1-based (Data Model)</li>
<li>If values are shifted by one position, try adjusting the PDU address ±1</li>
<li>This simulator shows both: <code>40001 (PDU 0)</code></li>
</ul>
<h4>RTU serial not working</h4>
<ul>
<li>A physical <b>USB-to-RS485 adapter</b> is required — no software emulation</li>
<li><b>Baud rate, parity, data bits, stop bits</b> must match ALL devices on the bus exactly</li>
<li>Check the correct <b>COM port</b> is selected (click Transport → RTU to refresh the list)</li>
<li>Check <b>wiring</b>: A↔A, B↔B, GND↔GND between devices. Reversed A/B = no communication</li>
<li>Long cables (>100m): add <b>120Ω termination</b> resistors at both ends of the bus</li>
<li>Only <b>one master</b> on RTU bus — two masters cause bus contention</li>
<li>CRC errors in log = wrong baud/parity/wiring or electrical noise</li>
<li>No response = wrong Unit ID, device powered off, or wiring disconnected</li>
<li>Cannot test RTU loopback on one PC without a <b>virtual serial port pair</b> (e.g. com0com)</li>
</ul>
<h4>Write is rejected</h4>
<ul>
<li>Discrete Inputs (1xxxx) and Input Registers (3xxxx) are <b>read-only</b> by protocol — they cannot be written via Modbus</li>
<li>In server mode, you can change their values from the UI for simulation purposes</li>
</ul>
<h4>Application won't start</h4>
<ul>
<li>Check if the API port is available (auto-detects free port in range 8736–8836)</li>
<li>On Windows, ensure Edge WebView2 Runtime is installed</li>
<li>Use <code>--no-gui</code> flag to run in headless mode and open in browser</li>
</ul>
`,
};

function openHelp(section) {
  document.getElementById('helpModal').classList.add('open');
  showHelpSection(section || 'quickstart');
}
function closeHelp() {
  document.getElementById('helpModal').classList.remove('open');
}
function showHelpSection(section) {
  document.getElementById('helpBody').innerHTML = HELP_CONTENT[section] || '<p>Section not found</p>';
  document.querySelectorAll('.help-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.help === section);
  });
}

// --- Byte order helpers ---
const ORDER_32 = {
  'big-big': 'ABCD', 'little-big': 'CDAB',
  'big-little': 'BADC', 'little-little': 'DCBA',
};
const ORDER_64 = {
  'big-big': 'ABCDEFGH', 'little-big': 'GHEFCDAB',
  'big-little': 'BADCFEHG', 'little-little': 'HGFEDCBA',
};
function orderToCombo(wordOrder, byteOrder) {
  return `${wordOrder}-${byteOrder}`;
}
function comboToOrders(combo) {
  const [w, b] = combo.split('-');
  return { word_order: w, byte_order: b };
}
function orderLabel(wordOrder, byteOrder, dataType) {
  const key = orderToCombo(wordOrder, byteOrder);
  const is64 = ['uint64','int64','float64'].includes(dataType);
  return is64 ? ORDER_64[key] || '?' : ORDER_32[key] || '?';
}

// --- Helpers ---
function esc(str) {
  const d = document.createElement('div');
  d.textContent = str;
  return d.innerHTML;
}

function parseInputValue(str, dataType) {
  if (dataType === 'bool') return str === 'true' || str === '1' || str === 'ON' ? 1 : 0;
  if (dataType === 'string') return str;
  if (dataType === 'uint64' || dataType === 'int64') {
    try { BigInt(str); return str; } catch { return parseInt(str, 10); }
  }
  const n = parseFloat(str);
  return Number.isFinite(n) ? n : 0;
}
