const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const STATUS_META = {
  online: { label: "在线", cls: "online" },
  offline: { label: "离线", cls: "offline" },
  unknown: { label: "未知", cls: "unknown" },
  checking: { label: "检测中", cls: "checking" },
};

const WAKE_COOLDOWN_SECONDS = 30;
const WAKE_COOLDOWN_KEY = "wol.wakeCooldowns";

const state = {
  devices: [],
  schedules: [],
  statuses: {},
  selectedId: null,
  tab: "manual",
  editingDeviceId: null,
  editingScheduleId: null,
  authed: false,
  sessionReady: false,
  online: navigator.onLine,
  sending: false,
  wakeCooldowns: {},
  csrfToken: "",
};

let statusTimer = null;
let statusRequestId = 0;
let fastStatusTimer = null;
let fastStatusDeadline = 0;
let fastStatusDeviceId = null;
let fastStatusInFlight = false;
let toastTimer = null;
let confirmCallback = null;
let deferredInstallPrompt = null;

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  const installButton = $("#installBtn");
  if (installButton && !isStandalone()) installButton.classList.remove("hidden");
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  $("#installBtn")?.classList.add("hidden");
  showToast("已添加到桌面");
});

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function formatRelative(iso) {
  if (!iso) return "从未";
  const timestamp = new Date(iso).getTime();
  if (Number.isNaN(timestamp)) return "—";
  const diff = Math.max(0, Date.now() - timestamp);
  const minute = 60000;
  const hour = 3600000;
  const day = 86400000;
  if (diff < minute) return "刚刚";
  if (diff < hour) return `${Math.floor(diff / minute)}分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)}小时前`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}天前`;
  return formatDateTime(iso);
}

function formatDateTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const startOfDay = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(date) - startOfDay(new Date())) / 86400000);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (dayDiff === 0) return `今天 ${time}`;
  if (dayDiff === 1) return `明天 ${time}`;
  if (dayDiff === -1) return `昨天 ${time}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

function describeCron(expression) {
  const parts = String(expression || "").trim().split(/\s+/);
  if (parts.length !== 5) return expression;
  const [minute, hour, day, month, weekday] = parts;
  const isNumber = (value) => /^\d+$/.test(value);
  const pad = (value) => String(value).padStart(2, "0");
  if (isNumber(minute) && isNumber(hour) && day === "*" && month === "*") {
    const time = `${pad(hour)}:${pad(minute)}`;
    if (weekday === "*") return `每天 ${time}`;
    if (weekday === "1-5") return `工作日 ${time}`;
    const weekdayNames = { "0": "日", "7": "日", "1": "一", "2": "二", "3": "三", "4": "四", "5": "五", "6": "六" };
    if (weekdayNames[weekday]) return `每周${weekdayNames[weekday]} ${time}`;
  }
  return expression;
}

function deviceIcon(kind) {
  if (kind === "server") return "i-server";
  if (kind === "laptop") return "i-laptop";
  return "i-desktop";
}

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}

function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

async function api(path, options = {}) {
  const config = {
    method: options.method || "GET",
    headers: { ...(options.headers || {}) },
  };
  if (options.body !== undefined) {
    config.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    config.headers["Content-Type"] = "application/json";
  }
  const method = config.method.toUpperCase();
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && state.csrfToken) {
    config.headers["X-CSRF-Token"] = state.csrfToken;
  }
  let response;
  try {
    response = await fetch(path, config);
  } catch (error) {
    throw new Error("无法连接服务器");
  }
  let data = {};
  try {
    data = await response.json();
  } catch (error) {
    data = {};
  }
  if (response.status === 401 && path !== "/api/login") {
    showLogin("登录已过期，请重新输入密码");
    throw new Error("未登录");
  }
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || "请求失败");
  }
  return data;
}

function showToast(message, type = "ok") {
  const toast = $("#toast");
  toast.textContent = message;
  toast.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.className = `toast ${type}`;
  }, 3200);
}

function showBoot() {
  $("#boot").classList.remove("is-hidden");
  $("#app").classList.add("is-hidden");
  $("#loginOverlay").classList.add("hidden");
}

function showLogin(message = "") {
  state.authed = false;
  state.sessionReady = false;
  state.csrfToken = "";
  stopFastStatusPolling();
  localStorage.removeItem("wol.authed");
  $("#boot").classList.add("is-hidden");
  $("#app").classList.add("is-hidden");
  $("#loginOverlay").classList.remove("hidden");
  $("#loginError").textContent = message;
  $("#passwordInput").value = "";
  setTimeout(() => $("#passwordInput").focus(), 80);
}

function showApp() {
  $("#boot").classList.add("is-hidden");
  $("#loginOverlay").classList.add("hidden");
  $("#app").classList.remove("is-hidden");
}

function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.remove("hidden");
  requestAnimationFrame(() => modal.classList.add("open"));
  document.body.classList.add("modal-open");
}

function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.remove("open");
  setTimeout(() => modal.classList.add("hidden"), 180);
  if (!$$(".modal.open").length) document.body.classList.remove("modal-open");
}

function confirmAction(title, message, callback) {
  $("#confirmTitle").textContent = title;
  $("#confirmMessage").textContent = message;
  confirmCallback = callback;
  openModal("confirmModal");
}

function renderDevices() {
  const list = $("#deviceList");
  const empty = $("#deviceEmpty");
  if (!state.devices.length) {
    list.innerHTML = "";
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");
  list.innerHTML = state.devices.map((device) => {
    const selected = device.id === state.selectedId;
    const status = state.statuses[device.id] || "checking";
    const meta = STATUS_META[status] || STATUS_META.checking;
    const lastWake = device.last_wake_at ? `上次唤醒 · ${formatRelative(device.last_wake_at)}` : "尚未唤醒";
    return `
      <article class="device-card ${selected ? "selected" : ""}" data-id="${device.id}" tabindex="0" role="radio" aria-checked="${selected}">
        <button class="device-select" type="button" aria-label="选择 ${escapeHtml(device.name)}">
          <span class="radio-dot"></span>
        </button>
        <div class="device-icon ${escapeHtml(device.kind)}">
          <svg class="icon"><use href="#${deviceIcon(device.kind)}"></use></svg>
        </div>
        <div class="device-main">
          <div class="device-title">
            <h3>${escapeHtml(device.name)}</h3>
            <span class="status-pill ${meta.cls}"><i></i>${meta.label}</span>
          </div>
          <p class="device-mac">${escapeHtml(device.mac)}</p>
          <p class="device-meta">${lastWake}</p>
        </div>
        <div class="device-actions">
          <button class="mini-btn" type="button" data-action="edit" aria-label="编辑 ${escapeHtml(device.name)}">
            <svg class="icon"><use href="#i-edit"></use></svg><span>编辑</span>
          </button>
          <button class="mini-btn danger" type="button" data-action="delete" aria-label="删除 ${escapeHtml(device.name)}">
            <svg class="icon"><use href="#i-trash"></use></svg><span>删除</span>
          </button>
        </div>
      </article>`;
  }).join("");
}

function updateStatusPills() {
  $$("#deviceList .device-card").forEach((card) => {
    const id = Number(card.dataset.id);
    const status = state.statuses[id] || "checking";
    const meta = STATUS_META[status] || STATUS_META.checking;
    const pill = card.querySelector(".status-pill");
    if (pill) {
      pill.className = `status-pill ${meta.cls}`;
      pill.innerHTML = `<i></i>${meta.label}`;
    }
  });
}

function renderSchedules() {
  const list = $("#scheduleList");
  const empty = $("#scheduleEmpty");
  if (!state.schedules.length) {
    list.innerHTML = "";
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");
  list.innerHTML = state.schedules.map((schedule) => `
    <article class="schedule-card" data-id="${schedule.id}">
      <div class="schedule-icon">
        <svg class="icon"><use href="#i-clock"></use></svg>
      </div>
      <div class="schedule-main">
        <div class="schedule-title">
          <h3>${escapeHtml(schedule.device_name || "未知设备")}</h3>
          <span class="cron-badge">${escapeHtml(describeCron(schedule.cron))}</span>
        </div>
        <p class="schedule-meta">下次唤醒 · ${schedule.enabled ? formatDateTime(schedule.next_run) : "已停用"}</p>
        <p class="schedule-last">${schedule.last_run_at ? `上次执行 · ${formatRelative(schedule.last_run_at)}` : "尚未执行"}</p>
      </div>
      <label class="switch" title="启用 / 停用">
        <input type="checkbox" data-action="toggle" ${schedule.enabled ? "checked" : ""} aria-label="启用计划">
        <span class="switch-track"><span class="switch-thumb"></span></span>
      </label>
      <div class="schedule-actions">
        <button class="mini-btn" type="button" data-action="edit" aria-label="编辑计划">
          <svg class="icon"><use href="#i-edit"></use></svg><span>编辑</span>
        </button>
        <button class="mini-btn danger" type="button" data-action="delete" aria-label="删除计划">
          <svg class="icon"><use href="#i-trash"></use></svg><span>删除</span>
        </button>
      </div>
    </article>`).join("");
}

function updateAutoSummary() {
  const enabled = state.schedules.filter((schedule) => schedule.enabled);
  $("#autoCountText").textContent = `${enabled.length} 个已启用计划`;
  const nextRuns = enabled.map((schedule) => schedule.next_run).filter(Boolean).sort();
  $("#autoNextText").textContent = nextRuns.length ? `下次 ${formatDateTime(nextRuns[0])}` : "暂无启用计划";
}

function loadWakeCooldowns() {
  try {
    const raw = JSON.parse(localStorage.getItem(WAKE_COOLDOWN_KEY) || "{}");
    const now = Date.now();
    state.wakeCooldowns = {};
    for (const [deviceId, until] of Object.entries(raw)) {
      const timestamp = Number(until);
      if (Number.isFinite(timestamp) && timestamp > now) {
        state.wakeCooldowns[deviceId] = timestamp;
      }
    }
  } catch (error) {
    state.wakeCooldowns = {};
  }
}

function saveWakeCooldowns() {
  const now = Date.now();
  for (const [deviceId, until] of Object.entries(state.wakeCooldowns)) {
    if (!Number.isFinite(until) || until <= now) delete state.wakeCooldowns[deviceId];
  }
  localStorage.setItem(WAKE_COOLDOWN_KEY, JSON.stringify(state.wakeCooldowns));
}

function cooldownRemaining(deviceId) {
  const until = Number(state.wakeCooldowns[deviceId] || 0);
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

function setWakeCooldown(deviceId, seconds = WAKE_COOLDOWN_SECONDS) {
  state.wakeCooldowns[deviceId] = Date.now() + seconds * 1000;
  saveWakeCooldowns();
  updateWakeButton();
}

function updateWakeButton() {
  const device = state.devices.find((item) => item.id === state.selectedId);
  const remaining = device ? cooldownRemaining(device.id) : 0;
  const cooling = Boolean(device) && remaining > 0 && !state.sending;
  const disabled = !device || !state.online || !state.sessionReady;
  const wakeButton = $("#wakeButton");
  wakeButton.disabled = disabled;
  wakeButton.classList.toggle("cooldown", cooling);
  wakeButton.classList.toggle("no-target", !device);
  wakeButton.setAttribute("aria-disabled", disabled || state.sending ? "true" : "false");
  if (state.sending) {
    $("#orbLabel").textContent = "正在发送…";
    $("#orbSub").textContent = "魔法包已在路上";
  } else if (cooling) {
    $("#orbLabel").textContent = "请稍后再试";
    $("#orbSub").textContent = `剩余 ${remaining} 秒`;
  } else {
    $("#orbLabel").textContent = "发送开机指令";
    $("#orbSub").textContent = device ? "通过 .3 发送魔法包" : "请先选择目标设备";
  }
  const hint = $("#selectedHint");
  if (device) {
    hint.innerHTML = `当前目标：<strong>${escapeHtml(device.name)}</strong> · ${escapeHtml(device.mac)}`;
    hint.classList.remove("hidden");
  } else {
    hint.textContent = "";
    hint.classList.add("hidden");
  }
}

function updateOfflineState() {
  $("#offlineBanner").classList.toggle("hidden", state.online);
  updateWakeButton();
}

function renderAll() {
  renderDevices();
  renderSchedules();
  updateAutoSummary();
  updateOfflineState();
}

function cacheState() {
  try {
    localStorage.setItem("wol.cache", JSON.stringify({
      devices: state.devices,
      schedules: state.schedules,
      statuses: state.statuses,
      savedAt: Date.now(),
    }));
  } catch (error) {
    // localStorage 不可用时忽略
  }
}

function restoreCache() {
  try {
    const cached = JSON.parse(localStorage.getItem("wol.cache") || "null");
    if (!cached) return false;
    state.devices = cached.devices || [];
    state.schedules = cached.schedules || [];
    state.statuses = cached.statuses || {};
    const saved = Number(localStorage.getItem("wol.selectedDeviceId"));
    state.selectedId = state.devices.some((device) => device.id === saved) ? saved : null;
    renderAll();
    return true;
  } catch (error) {
    return false;
  }
}

async function loadAll() {
  const [devicesData, schedulesData, statusData] = await Promise.all([
    api("/api/devices"),
    api("/api/schedules"),
    api("/api/status"),
  ]);
  state.devices = devicesData.devices;
  state.schedules = schedulesData.schedules;
  state.statuses = statusData.statuses;
  const saved = Number(localStorage.getItem("wol.selectedDeviceId"));
  if (!state.devices.some((device) => device.id === state.selectedId)) {
    state.selectedId = state.devices.some((device) => device.id === saved) ? saved : null;
  }
  renderAll();
  cacheState();
}

async function loadSchedules() {
  const data = await api("/api/schedules");
  state.schedules = data.schedules;
  renderSchedules();
  updateAutoSummary();
  cacheState();
}

async function refreshStatus(freshDeviceId = null) {
  if (!state.authed || !state.sessionReady || !state.online) return false;
  const requestId = ++statusRequestId;
  try {
    const query = freshDeviceId ? `?fresh=${encodeURIComponent(freshDeviceId)}` : "";
    const data = await api(`/api/status${query}`);
    if (requestId !== statusRequestId) return false;
    state.statuses = data.statuses;
    updateStatusPills();
    cacheState();
    return true;
  } catch (error) {
    // 轮询失败不打扰用户，下一次继续
    return false;
  }
}

function isFastStatusPolling() {
  return fastStatusTimer !== null && Date.now() < fastStatusDeadline;
}

function stopFastStatusPolling() {
  if (fastStatusTimer) {
    clearInterval(fastStatusTimer);
    fastStatusTimer = null;
  }
  fastStatusDeadline = 0;
  fastStatusDeviceId = null;
  fastStatusInFlight = false;
}

function startFastStatusPolling(deviceId, durationMs = WAKE_COOLDOWN_SECONDS * 1000) {
  if (durationMs <= 0) return;
  stopFastStatusPolling();
  fastStatusDeviceId = deviceId;
  fastStatusDeadline = Date.now() + durationMs;
  const tick = async () => {
    if (Date.now() >= fastStatusDeadline) {
      stopFastStatusPolling();
      return;
    }
    if (fastStatusInFlight || document.hidden || !state.sessionReady || !state.online) return;
    fastStatusInFlight = true;
    try {
      const refreshed = await refreshStatus(deviceId);
      if (refreshed && state.statuses[String(deviceId)] === "online") stopFastStatusPolling();
    } finally {
      fastStatusInFlight = false;
    }
  };
  fastStatusTimer = setInterval(tick, 1000);
  tick();
}

function resumeFastPollingForActiveCooldown() {
  const device = state.devices.find((item) => item.id === state.selectedId);
  if (!device) return;
  const remainingMs = (state.wakeCooldowns[device.id] || 0) - Date.now();
  if (remainingMs <= 0) return;
  if (isFastStatusPolling() && fastStatusDeviceId === device.id) return;
  startFastStatusPolling(device.id, remainingMs);
}

function startPolling() {
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(() => {
    if (document.hidden || !state.authed || !state.sessionReady || !state.online) return;
    if (isFastStatusPolling()) return;
    refreshStatus();
  }, 10000);
}

function setTab(tab) {
  state.tab = tab === "auto" ? "auto" : "manual";
  localStorage.setItem("wol.tab", state.tab);
  $$(".tab").forEach((button) => {
    const active = button.dataset.tab === state.tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  $("#manualView").classList.toggle("hidden", state.tab !== "manual");
  $("#autoView").classList.toggle("hidden", state.tab !== "auto");
  $("#manualHero").classList.toggle("hidden", state.tab !== "manual");
  $("#autoHero").classList.toggle("hidden", state.tab !== "auto");
}

function selectDevice(id) {
  state.selectedId = id;
  localStorage.setItem("wol.selectedDeviceId", String(id));
  renderDevices();
  updateWakeButton();
}

function setOrbBusy(busy) {
  state.sending = busy;
  $("#wakeButton").classList.toggle("sending", busy);
  updateWakeButton();
}

async function wakeSelected() {
  const device = state.devices.find((item) => item.id === state.selectedId);
  if (!device || state.sending) return;
  const remaining = cooldownRemaining(device.id);
  if (remaining > 0) {
    showToast(`30 秒内请勿重复发送（还需 ${remaining} 秒）`, "error");
    return;
  }
  setOrbBusy(true);
  try {
    const [data] = await Promise.all([
      api(`/api/devices/${device.id}/wake`, { method: "POST" }),
      new Promise((resolve) => setTimeout(resolve, 900)),
    ]);
    setWakeCooldown(device.id);
    device.last_wake_at = data.at;
    renderDevices();
    showToast(`已向 ${device.name} 发送开机指令，30 秒内请勿重复发送`);
    startFastStatusPolling(device.id);
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    setOrbBusy(false);
  }
}

function populateScheduleDevices(selectedId) {
  $("#scheduleDevice").innerHTML = state.devices.map((device) => `
    <option value="${device.id}" ${device.id === selectedId ? "selected" : ""}>
      ${escapeHtml(device.name)} · ${escapeHtml(device.mac)}
    </option>`).join("");
}

function openDeviceModal(id = null) {
  const device = id ? state.devices.find((item) => item.id === id) : null;
  state.editingDeviceId = device?.id ?? null;
  $("#deviceModalTitle").textContent = device ? "编辑设备" : "添加设备";
  $("#deviceSubmitBtn").textContent = "保存设备";
  $("#deviceName").value = device?.name || "";
  $("#deviceMac").value = device?.mac || "";
  $("#deviceIp").value = device?.ip || "";
  $("#deviceBroadcast").value = device?.broadcast || "192.168.1.255";
  $("#deviceWolPort").value = device?.wol_port ?? 9;
  $("#deviceCheckPort").value = device?.check_port ?? "";
  $("#deviceKind").value = device?.kind || "desktop";
  $("#deviceFormError").textContent = "";
  openModal("deviceModal");
  setTimeout(() => $("#deviceName").focus(), 80);
}

function openScheduleModal(id = null) {
  if (!state.devices.length) {
    showToast("请先添加设备", "error");
    return;
  }
  const schedule = id ? state.schedules.find((item) => item.id === id) : null;
  state.editingScheduleId = schedule?.id ?? null;
  $("#scheduleModalTitle").textContent = schedule ? "编辑定时计划" : "添加定时计划";
  $("#scheduleSubmitBtn").textContent = "保存计划";
  populateScheduleDevices(schedule?.device_id ?? state.selectedId ?? state.devices[0].id);
  $("#scheduleCron").value = schedule?.cron || "0 8 * * *";
  $("#scheduleEnabled").checked = schedule ? schedule.enabled : true;
  $("#scheduleFormError").textContent = "";
  updateCronPreview();
  openModal("scheduleModal");
}

function updateCronPreview() {
  const value = $("#scheduleCron").value.trim();
  const preview = $("#cronPreview");
  if (value.split(/\s+/).length !== 5) {
    preview.textContent = "需要 5 段：分 时 日 月 周";
    preview.classList.add("invalid");
    return;
  }
  preview.classList.remove("invalid");
  preview.textContent = describeCron(value);
}

async function handleDeviceSubmit(event) {
  event.preventDefault();
  const button = $("#deviceSubmitBtn");
  const errorBox = $("#deviceFormError");
  const wasEditing = Boolean(state.editingDeviceId);
  errorBox.textContent = "";
  button.disabled = true;
  button.textContent = "保存中…";
  try {
    const payload = {
      name: $("#deviceName").value.trim(),
      mac: $("#deviceMac").value.trim(),
      ip: $("#deviceIp").value.trim(),
      broadcast: $("#deviceBroadcast").value.trim(),
      wol_port: $("#deviceWolPort").value.trim(),
      check_port: $("#deviceCheckPort").value.trim(),
      kind: $("#deviceKind").value,
    };
    const path = wasEditing ? `/api/devices/${state.editingDeviceId}` : "/api/devices";
    const data = await api(path, { method: wasEditing ? "PUT" : "POST", body: payload });
    if (!wasEditing) state.selectedId = data.device.id;
    state.editingDeviceId = null;
    closeModal("deviceModal");
    await loadAll();
    showToast(wasEditing ? "设备已更新" : "设备已添加");
  } catch (error) {
    errorBox.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "保存设备";
  }
}

async function handleScheduleSubmit(event) {
  event.preventDefault();
  const button = $("#scheduleSubmitBtn");
  const errorBox = $("#scheduleFormError");
  const wasEditing = Boolean(state.editingScheduleId);
  errorBox.textContent = "";
  button.disabled = true;
  button.textContent = "保存中…";
  try {
    const payload = {
      device_id: Number($("#scheduleDevice").value),
      cron: $("#scheduleCron").value.trim(),
      enabled: $("#scheduleEnabled").checked,
    };
    const path = wasEditing ? `/api/schedules/${state.editingScheduleId}` : "/api/schedules";
    await api(path, { method: wasEditing ? "PUT" : "POST", body: payload });
    state.editingScheduleId = null;
    closeModal("scheduleModal");
    await loadSchedules();
    showToast(wasEditing ? "定时计划已更新" : "定时计划已添加");
  } catch (error) {
    errorBox.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "保存计划";
  }
}

async function handleLogin(event) {
  event.preventDefault();
  const button = $("#loginSubmit");
  const password = $("#passwordInput").value;
  $("#loginError").textContent = "";
  if (!password) {
    $("#loginError").textContent = "请输入密码";
    return;
  }
  button.disabled = true;
  button.textContent = "正在验证…";
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      $("#loginError").textContent = data.error || "密码不正确";
      return;
    }
    state.authed = true;
    state.sessionReady = true;
    state.csrfToken = data.csrf || "";
    localStorage.setItem("wol.authed", "1");
    showApp();
    updateWakeButton();
    try {
      await loadAll();
      resumeFastPollingForActiveCooldown();
    } catch (error) {
      showToast(error.message, "error");
    }
    startPolling();
    showToast("欢迎回来");
  } catch (error) {
    $("#loginError").textContent = "无法连接服务器";
  } finally {
    button.disabled = false;
    button.textContent = "进入面板";
  }
}

async function handleLogout() {
  try {
    await api("/api/logout", { method: "POST" });
  } catch (error) {
    // 会话可能已失效，直接回登录页
  }
  state.authed = false;
  showLogin();
  showToast("已退出登录");
}

function askDeleteDevice(id) {
  const device = state.devices.find((item) => item.id === id);
  if (!device) return;
  confirmAction("删除设备", `确定删除「${device.name}」？该设备的定时计划也会一并删除。`, async () => {
    try {
      await api(`/api/devices/${id}`, { method: "DELETE" });
      if (state.selectedId === id) state.selectedId = null;
      await loadAll();
      showToast("设备已删除");
    } catch (error) {
      showToast(error.message, "error");
    }
  });
}

function askDeleteSchedule(id) {
  const schedule = state.schedules.find((item) => item.id === id);
  if (!schedule) return;
  confirmAction("删除定时计划", `确定删除「${schedule.device_name}」的这条计划？`, async () => {
    try {
      await api(`/api/schedules/${id}`, { method: "DELETE" });
      await loadSchedules();
      showToast("计划已删除");
    } catch (error) {
      showToast(error.message, "error");
    }
  });
}

function setupInstall() {
  if (isStandalone()) {
    $("#installBtn").classList.add("hidden");
    $("#footerInstall").classList.add("hidden");
    return;
  }
  if (isIOS()) {
    $("#installBtn").classList.remove("hidden");
    $("#footerInstall").classList.remove("hidden");
  }
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
    return;
  }
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

function bindEvents() {
  $$(".tab").forEach((button) => {
    button.addEventListener("click", () => setTab(button.dataset.tab));
  });

  $("#wakeButton").addEventListener("click", wakeSelected);
  $("#addDeviceBtn").addEventListener("click", () => openDeviceModal());
  $("#addScheduleBtn").addEventListener("click", () => openScheduleModal());
  $$('[data-action="add-device"]').forEach((button) => {
    button.addEventListener("click", () => openDeviceModal());
  });
  $$('[data-action="add-schedule"]').forEach((button) => {
    button.addEventListener("click", () => openScheduleModal());
  });

  $("#loginForm").addEventListener("submit", handleLogin);
  $("#logoutBtn").addEventListener("click", handleLogout);

  $("#deviceForm").addEventListener("submit", handleDeviceSubmit);
  $("#scheduleForm").addEventListener("submit", handleScheduleSubmit);
  $("#scheduleCron").addEventListener("input", updateCronPreview);
  $$("[data-cron-preset]").forEach((button) => {
    button.addEventListener("click", () => {
      $("#scheduleCron").value = button.dataset.cronPreset;
      updateCronPreview();
    });
  });

  $("#installBtn").addEventListener("click", async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $("#installBtn").classList.add("hidden");
      if (choice.outcome === "accepted") showToast("已添加到桌面");
    } else {
      openModal("installHelpModal");
    }
  });

  $$("[data-close]").forEach((element) => {
    element.addEventListener("click", () => {
      const modal = element.closest(".modal");
      if (modal) closeModal(modal.id);
    });
  });

  $("#confirmOk").addEventListener("click", async () => {
    const callback = confirmCallback;
    confirmCallback = null;
    closeModal("confirmModal");
    if (callback) await callback();
  });

  $("#deviceList").addEventListener("click", (event) => {
    const card = event.target.closest(".device-card");
    if (!card) return;
    const id = Number(card.dataset.id);
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "edit") {
      openDeviceModal(id);
      return;
    }
    if (action === "delete") {
      askDeleteDevice(id);
      return;
    }
    selectDevice(id);
  });

  $("#deviceList").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const card = event.target.closest(".device-card");
    if (!card || event.target.closest("button")) return;
    event.preventDefault();
    selectDevice(Number(card.dataset.id));
  });

  $("#scheduleList").addEventListener("click", (event) => {
    const card = event.target.closest(".schedule-card");
    if (!card) return;
    const id = Number(card.dataset.id);
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "edit") openScheduleModal(id);
    if (action === "delete") askDeleteSchedule(id);
  });

  $("#scheduleList").addEventListener("change", async (event) => {
    if (!event.target.matches('input[data-action="toggle"]')) return;
    const card = event.target.closest(".schedule-card");
    const id = Number(card.dataset.id);
    const enabled = event.target.checked;
    event.target.disabled = true;
    try {
      const data = await api(`/api/schedules/${id}`, { method: "PUT", body: { enabled } });
      state.schedules = state.schedules.map((schedule) => schedule.id === id ? data.schedule : schedule);
      renderSchedules();
      updateAutoSummary();
      cacheState();
      showToast(enabled ? "已启用计划" : "已停用计划");
    } catch (error) {
      event.target.checked = !enabled;
      event.target.disabled = false;
      showToast(error.message, "error");
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    $$(".modal.open").forEach((modal) => closeModal(modal.id));
  });

  window.addEventListener("online", async () => {
    state.online = true;
    updateOfflineState();
    showToast("网络已恢复");
    if (!state.authed) return;
    try {
      const session = await api("/api/session");
      if (!session.authed) {
        showLogin();
        return;
      }
      state.sessionReady = true;
      state.csrfToken = session.csrf || "";
      updateWakeButton();
      await loadAll();
      resumeFastPollingForActiveCooldown();
      startPolling();
    } catch (error) {
      showToast(error.message, "error");
    }
  });

  window.addEventListener("offline", () => {
    state.online = false;
    updateOfflineState();
    showToast("网络不可用", "error");
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.authed && state.sessionReady && state.online && !isFastStatusPolling()) {
      refreshStatus();
    }
  });
}

async function validateSession() {
  const session = await api("/api/session");
  if (!session.authed) {
    showLogin();
    return false;
  }
  state.authed = true;
  state.sessionReady = true;
  state.csrfToken = session.csrf || "";
  localStorage.setItem("wol.authed", "1");
  showApp();
  updateWakeButton();
  return true;
}

async function init() {
  loadWakeCooldowns();
  setInterval(() => {
    if (Object.keys(state.wakeCooldowns).length) updateWakeButton();
  }, 1000);
  bindEvents();
  setupInstall();
  setTab(localStorage.getItem("wol.tab") === "auto" ? "auto" : "manual");
  registerServiceWorker();

  const cachedAuthed = localStorage.getItem("wol.authed") === "1";
  const restored = cachedAuthed && restoreCache();
  if (restored) {
    state.authed = true;
    showApp();
    updateOfflineState();
  } else {
    showBoot();
  }

  try {
    if (!(await validateSession())) return;
    try {
      await loadAll();
      resumeFastPollingForActiveCooldown();
    } catch (error) {
      showToast(error.message, "error");
      if (!navigator.onLine && !restored) restoreCache();
    }
    startPolling();
  } catch (error) {
    if (cachedAuthed) {
      state.authed = true;
      state.sessionReady = false;
      if (!restored) restoreCache();
      showApp();
      updateOfflineState();
      showToast(
        navigator.onLine ? "暂时无法连接服务器，显示的是缓存界面" : "当前网络不可用，显示的是离线界面",
        "error"
      );
    } else {
      showLogin(error.message);
    }
  }
}

document.addEventListener("DOMContentLoaded", init);
