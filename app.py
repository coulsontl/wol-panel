"""Wake-on-LAN 控制面板后端。"""

import hmac
import ipaddress
import logging
import math
import os
import random
import re
import secrets
import socket
import sqlite3
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from croniter import croniter
from flask import Flask, jsonify, request, send_from_directory, session

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
DATA_DIR = os.environ.get("DATA_DIR", os.path.join(BASE_DIR, "data"))
DB_PATH = os.path.join(DATA_DIR, "wol.db")
APP_PASSWORD = os.environ.get("APP_PASSWORD", "")
SECRET_KEY = os.environ.get("SECRET_KEY", "")
TZ_NAME = os.environ.get("TZ", "Asia/Shanghai")
TZ = ZoneInfo(TZ_NAME)
DEFAULT_BROADCAST = os.environ.get("DEFAULT_BROADCAST", "192.168.1.255")
TRUSTED_HOSTS = [
    host.strip()
    for host in os.environ.get(
        "TRUSTED_HOSTS",
        "127.0.0.1,127.0.0.1:8099,localhost,localhost:8099",
    ).split(",")
    if host.strip()
]
STATUS_TTL_SECONDS = 8
STATUS_CHECK_TIMEOUT = 1.2
FRESH_STATUS_CHECK_TIMEOUT = 0.8
WAKE_COOLDOWN_SECONDS = 30
VERSION = "1.0.0"

os.makedirs(DATA_DIR, exist_ok=True)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("wol-panel")

if not APP_PASSWORD:
    raise RuntimeError("APP_PASSWORD 未设置")
if len(APP_PASSWORD) < 16:
    raise RuntimeError("APP_PASSWORD 至少需要 16 个字符")
if not SECRET_KEY:
    raise RuntimeError("SECRET_KEY 未设置")

app = Flask(__name__, static_folder=STATIC_DIR, static_url_path="")
app.config.update(
    SECRET_KEY=SECRET_KEY,
    SESSION_COOKIE_NAME="__Host-wol_session",
    SESSION_COOKIE_PATH="/",
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=True,
    PERMANENT_SESSION_LIFETIME=timedelta(days=7),
    MAX_CONTENT_LENGTH=64 * 1024,
    PREFERRED_URL_SCHEME="https",
    TRUSTED_HOSTS=TRUSTED_HOSTS,
)

DB_LOCK = threading.Lock()
WAKE_LOCK = threading.Lock()
STATUS_CACHE = {}
STATUS_CACHE_LOCK = threading.Lock()
SESSION_EPOCH = ""

LOGIN_WINDOW_SECONDS = 15 * 60
LOGIN_MAX_FAILURES_PER_IP = 5
LOGIN_GLOBAL_DELAY_THRESHOLD = 20

MAC_RE = re.compile(r"^[0-9A-Fa-f]{2}([:\-]?[0-9A-Fa-f]{2}){5}$")
PUBLIC_API_PATHS = {"/api/health", "/api/login", "/api/session"}


def iso_now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def json_payload():
    payload = request.get_json(silent=True)
    return payload if isinstance(payload, dict) else {}


@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db():
    with db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                mac TEXT NOT NULL,
                ip TEXT NOT NULL DEFAULT '',
                broadcast TEXT NOT NULL,
                wol_port INTEGER NOT NULL DEFAULT 9,
                check_port INTEGER,
                kind TEXT NOT NULL DEFAULT 'desktop',
                last_wake_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS schedules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER NOT NULL,
                cron TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                last_run_at TEXT,
                last_run_key TEXT,
                created_at TEXT NOT NULL,
                FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS login_attempts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ip TEXT NOT NULL,
                attempted_at REAL NOT NULL,
                success INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_login_attempts_ip_time
                ON login_attempts(ip, attempted_at);
            """
        )


def load_session_epoch():
    """加载服务端会话代际；登出时轮换，使旧 cookie 立即失效。"""
    global SESSION_EPOCH
    with db() as conn:
        row = conn.execute("SELECT value FROM meta WHERE key='session_epoch'").fetchone()
        if row:
            SESSION_EPOCH = row["value"]
        else:
            SESSION_EPOCH = secrets.token_hex(16)
            conn.execute(
                "INSERT INTO meta(key, value) VALUES('session_epoch', ?)",
                (SESSION_EPOCH,),
            )


def session_is_valid():
    return bool(session.get("authed")) and session.get("epoch") == SESSION_EPOCH


def normalize_mac(value):
    text = str(value or "").strip()
    if not MAC_RE.fullmatch(text):
        raise ValueError("MAC 地址格式不正确")
    raw = re.sub(r"[^0-9A-Fa-f]", "", text).upper()
    return ":".join(raw[index : index + 2] for index in range(0, 12, 2))


def validate_ipv4(value, label, allow_empty=False):
    text = str(value or "").strip()
    if not text and allow_empty:
        return ""
    try:
        address = ipaddress.ip_address(text)
    except ValueError:
        raise ValueError(f"{label}格式不正确")
    if address.version != 4:
        raise ValueError(f"{label}必须是 IPv4 地址")
    return text


def validate_lan_ipv4(value, label, allow_empty=False):
    text = validate_ipv4(value, label, allow_empty=allow_empty)
    if not text:
        return text
    if text == "255.255.255.255":
        return text
    address = ipaddress.ip_address(text)
    if not (address.is_private or address.is_loopback or address.is_link_local):
        raise ValueError(f"{label}必须是内网地址")
    return text


def parse_port(value, label, required=False, default=None):
    if value in (None, ""):
        if required:
            raise ValueError(f"{label}不能为空")
        return default
    try:
        port = int(value)
    except (TypeError, ValueError):
        raise ValueError(f"{label}必须是数字")
    if not 1 <= port <= 65535:
        raise ValueError(f"{label}必须在 1-65535 之间")
    return port


def validate_cron(expression):
    text = " ".join(str(expression or "").split())
    if len(text.split()) != 5:
        raise ValueError("Cron 表达式必须是 5 段：分 时 日 月 周")
    if not croniter.is_valid(text):
        raise ValueError("Cron 表达式无效")
    return text


def read_device_payload(payload):
    name = str(payload.get("name", "")).strip()
    if not name or len(name) > 40:
        raise ValueError("设备名称不能为空，且不超过 40 个字符")
    ip = validate_lan_ipv4(payload.get("ip", ""), "IP 地址", allow_empty=True)
    check_port = parse_port(payload.get("check_port"), "状态检测端口", default=None)
    if check_port and not ip:
        raise ValueError("设置状态检测端口时需要填写设备 IP")
    kind = payload.get("kind", "desktop")
    if kind not in {"desktop", "server", "laptop"}:
        kind = "desktop"
    return {
        "name": name,
        "mac": normalize_mac(payload.get("mac")),
        "ip": ip,
        "broadcast": validate_lan_ipv4(payload.get("broadcast") or DEFAULT_BROADCAST, "广播地址"),
        "wol_port": parse_port(payload.get("wol_port"), "WOL 端口", default=9),
        "check_port": check_port,
        "kind": kind,
    }


def device_to_dict(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "mac": row["mac"],
        "ip": row["ip"],
        "broadcast": row["broadcast"],
        "wol_port": row["wol_port"],
        "check_port": row["check_port"],
        "kind": row["kind"],
        "last_wake_at": row["last_wake_at"],
        "created_at": row["created_at"],
    }


def schedule_to_dict(row, now=None):
    now = now or datetime.now(TZ)
    next_run = None
    try:
        next_run = croniter(row["cron"], now).get_next(datetime).isoformat()
    except Exception:
        log.warning("无法计算下一次执行时间: %s", row["cron"])
    return {
        "id": row["id"],
        "device_id": row["device_id"],
        "device_name": row["device_name"],
        "cron": row["cron"],
        "enabled": bool(row["enabled"]),
        "last_run_at": row["last_run_at"],
        "next_run": next_run,
    }


def send_magic_packet(mac, broadcast, port, ip=""):
    raw_mac = bytes.fromhex(mac.replace(":", ""))
    packet = b"\xff" * 6 + raw_mac * 16
    targets = [(broadcast, port)]
    if ip:
        targets.append((ip, port))
    sent = []
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.settimeout(2)
        for _ in range(3):
            for host, target_port in targets:
                try:
                    sock.sendto(packet, (host, target_port))
                    sent.append(f"{host}:{target_port}")
                except OSError as exc:
                    log.warning("发送魔法包失败 %s:%s: %s", host, target_port, exc)
            time.sleep(0.05)
    if not sent:
        raise RuntimeError("魔法包发送失败，请检查广播地址与网络")
    return sorted(set(sent))


def check_device_status(device, timeout=STATUS_CHECK_TIMEOUT):
    ip = (device["ip"] or "").strip()
    if not ip:
        return "unknown"
    check_port = device["check_port"]
    if check_port:
        try:
            with socket.create_connection((ip, int(check_port)), timeout=timeout):
                return "online"
        except OSError:
            return "offline"
    try:
        completed = subprocess.run(
            ["ping", "-c", "1", "-W", "1", ip],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=2,
        )
        return "online" if completed.returncode == 0 else "offline"
    except (OSError, subprocess.SubprocessError):
        return "offline"


def get_statuses(fresh_device_id=None):
    with db() as conn:
        devices = conn.execute("SELECT id, ip, check_port FROM devices").fetchall()
    now = time.monotonic()
    statuses = {}
    stale = []
    with STATUS_CACHE_LOCK:
        for device in devices:
            cached = STATUS_CACHE.get(device["id"])
            is_fresh_target = fresh_device_id is not None and device["id"] == fresh_device_id
            if not is_fresh_target and cached and now - cached[0] < STATUS_TTL_SECONDS:
                statuses[device["id"]] = cached[1]
            else:
                stale.append(device)
    if stale:
        def check_one(device):
            timeout = FRESH_STATUS_CHECK_TIMEOUT if device["id"] == fresh_device_id else STATUS_CHECK_TIMEOUT
            return check_device_status(device, timeout=timeout)

        with ThreadPoolExecutor(max_workers=min(8, len(stale))) as pool:
            fresh = list(pool.map(check_one, stale))
        with STATUS_CACHE_LOCK:
            for device, status in zip(stale, fresh):
                STATUS_CACHE[device["id"]] = (time.monotonic(), status)
                statuses[device["id"]] = status
    return {str(device_id): status for device_id, status in statuses.items()}


def scheduler_loop():
    log.info("定时唤醒调度器已启动")
    while True:
        try:
            now = datetime.now(TZ)
            minute_key = now.strftime("%Y-%m-%d %H:%M")
            with db() as conn:
                rows = conn.execute(
                    """
                    SELECT s.*, d.name AS device_name, d.mac, d.ip, d.broadcast, d.wol_port
                    FROM schedules s
                    JOIN devices d ON d.id = s.device_id
                    WHERE s.enabled = 1
                    """
                ).fetchall()
            for row in rows:
                try:
                    if not croniter.match(row["cron"], now):
                        continue
                    if row["last_run_key"] == minute_key:
                        continue
                    sent = send_magic_packet(row["mac"], row["broadcast"], row["wol_port"], row["ip"])
                    with db() as conn:
                        conn.execute(
                            "UPDATE schedules SET last_run_at=?, last_run_key=? WHERE id=?",
                            (now.isoformat(timespec="seconds"), minute_key, row["id"]),
                        )
                        conn.execute(
                            "UPDATE devices SET last_wake_at=?, updated_at=? WHERE id=?",
                            (iso_now(), iso_now(), row["device_id"]),
                        )
                    with STATUS_CACHE_LOCK:
                        STATUS_CACHE.pop(row["device_id"], None)
                    log.info("定时唤醒 %s (%s) -> %s", row["device_name"], row["cron"], sent)
                except Exception:
                    log.exception("定时唤醒执行失败 schedule=%s", row["id"])
        except Exception:
            log.exception("调度器循环异常")
        time.sleep(10)


def client_ip():
    return request.headers.get("X-Real-IP") or request.remote_addr or "unknown"


def login_guard(ip):
    now = time.time()
    cutoff = now - LOGIN_WINDOW_SECONDS
    try:
        with db() as conn:
            conn.execute(
                "DELETE FROM login_attempts WHERE attempted_at < ?",
                (now - 86400,),
            )
            row = conn.execute(
                """
                SELECT COUNT(*) AS failures, MIN(attempted_at) AS first_failure
                FROM login_attempts
                WHERE ip=? AND success=0 AND attempted_at>=?
                """,
                (ip, cutoff),
            ).fetchone()
            global_row = conn.execute(
                "SELECT COUNT(*) AS failures FROM login_attempts WHERE success=0 AND attempted_at>=?",
                (cutoff,),
            ).fetchone()
    except sqlite3.Error:
        log.exception("登录限流数据库读取失败")
        return True, 0
    failures = row["failures"] or 0
    if failures >= LOGIN_MAX_FAILURES_PER_IP:
        first_failure = row["first_failure"] or now
        retry_after = max(1, int(LOGIN_WINDOW_SECONDS - (now - first_failure)))
        return False, retry_after
    global_failures = global_row["failures"] or 0
    if global_failures >= LOGIN_GLOBAL_DELAY_THRESHOLD:
        time.sleep(min(1.5, 0.25 + global_failures * 0.01))
    return True, 0


def record_login_attempt(ip, success):
    try:
        with DB_LOCK, db() as conn:
            conn.execute(
                "INSERT INTO login_attempts(ip, attempted_at, success) VALUES(?,?,?)",
                (ip, time.time(), 1 if success else 0),
            )
            if success:
                conn.execute("DELETE FROM login_attempts WHERE ip=? AND success=0", (ip,))
    except sqlite3.Error:
        log.exception("登录尝试记录失败")


@app.before_request
def protect_api():
    if not request.path.startswith("/api/"):
        return None
    if request.path not in PUBLIC_API_PATHS:
        if not session_is_valid():
            return jsonify(ok=False, error="未登录"), 401
        if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
            token = request.headers.get("X-CSRF-Token", "")
            expected = session.get("csrf", "")
            if not expected or not hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8")):
                return jsonify(ok=False, error="CSRF 校验失败，请刷新页面"), 403
    return None


@app.after_request
def security_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    response.headers.setdefault(
        "Content-Security-Policy",
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
        "script-src 'self'; manifest-src 'self'; connect-src 'self'; base-uri 'self'; "
        "form-action 'self'; frame-ancestors 'none'; object-src 'none'; upgrade-insecure-requests",
    )
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    elif request.path in ("/", "/index.html", "/sw.js", "/manifest.webmanifest"):
        response.headers["Cache-Control"] = "no-cache"
    return response


@app.get("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.get("/manifest.webmanifest")
def manifest():
    response = send_from_directory(STATIC_DIR, "manifest.webmanifest")
    response.mimetype = "application/manifest+json"
    response.headers["Cache-Control"] = "no-cache"
    return response


@app.get("/sw.js")
def service_worker():
    response = send_from_directory(STATIC_DIR, "sw.js")
    response.mimetype = "application/javascript"
    response.headers["Cache-Control"] = "no-cache"
    response.headers["Service-Worker-Allowed"] = "/"
    return response


@app.get("/favicon.ico")
def favicon():
    response = send_from_directory(os.path.join(STATIC_DIR, "icons"), "favicon.ico")
    response.mimetype = "image/x-icon"
    return response


@app.get("/favicon.png")
@app.get("/apple-touch-icon.png")
@app.get("/apple-touch-icon-precomposed.png")
def apple_touch_icon():
    return send_from_directory(os.path.join(STATIC_DIR, "icons"), "apple-touch-icon-180.png")


@app.get("/download/wol-panel.apk")
def download_apk():
    response = send_from_directory(os.path.join(STATIC_DIR, "download"), "wol-panel.apk")
    response.mimetype = "application/vnd.android.package-archive"
    response.headers["Content-Disposition"] = "attachment; filename=wol-panel.apk"
    return response


@app.get("/api/health")
def health():
    return jsonify(ok=True, app="wol-panel", version=VERSION, time=iso_now())


@app.get("/api/session")
def session_state():
    authed = session_is_valid()
    return jsonify(ok=True, authed=authed, csrf=session.get("csrf", "") if authed else "")


@app.post("/api/login")
def login():
    ip = client_ip()
    allowed, retry_after = login_guard(ip)
    if not allowed:
        response = jsonify(ok=False, error=f"尝试次数过多，请 {retry_after} 秒后再试")
        response.headers["Retry-After"] = str(retry_after)
        log.warning("登录被限流 ip=%s retry_after=%s", ip, retry_after)
        return response, 429
    payload = json_payload()
    password = str(payload.get("password", ""))
    if not hmac.compare_digest(password.encode("utf-8"), APP_PASSWORD.encode("utf-8")):
        record_login_attempt(ip, False)
        time.sleep(0.6 + random.random() * 0.4)
        log.warning("登录失败 ip=%s", ip)
        return jsonify(ok=False, error="密码不正确"), 401
    session.clear()
    session.permanent = True
    session["authed"] = True
    session["epoch"] = SESSION_EPOCH
    csrf_token = secrets.token_urlsafe(32)
    session["csrf"] = csrf_token
    record_login_attempt(ip, True)
    log.info("登录成功 ip=%s", ip)
    return jsonify(ok=True, csrf=csrf_token)


@app.post("/api/logout")
def logout():
    global SESSION_EPOCH
    new_epoch = secrets.token_hex(16)
    with DB_LOCK, db() as conn:
        conn.execute(
            "UPDATE meta SET value=? WHERE key='session_epoch'",
            (new_epoch,),
        )
    SESSION_EPOCH = new_epoch
    session.clear()
    return jsonify(ok=True)


@app.get("/api/devices")
def list_devices():
    with db() as conn:
        rows = conn.execute("SELECT * FROM devices ORDER BY id").fetchall()
    return jsonify(ok=True, devices=[device_to_dict(row) for row in rows])


@app.post("/api/devices")
def create_device():
    try:
        data = read_device_payload(json_payload())
    except ValueError as exc:
        return jsonify(ok=False, error=str(exc)), 400
    timestamp = iso_now()
    with DB_LOCK, db() as conn:
        cursor = conn.execute(
            """
            INSERT INTO devices
                (name, mac, ip, broadcast, wol_port, check_port, kind, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                data["name"],
                data["mac"],
                data["ip"],
                data["broadcast"],
                data["wol_port"],
                data["check_port"],
                data["kind"],
                timestamp,
                timestamp,
            ),
        )
        row = conn.execute("SELECT * FROM devices WHERE id=?", (cursor.lastrowid,)).fetchone()
    return jsonify(ok=True, device=device_to_dict(row)), 201


@app.put("/api/devices/<int:device_id>")
def update_device(device_id):
    try:
        data = read_device_payload(json_payload())
    except ValueError as exc:
        return jsonify(ok=False, error=str(exc)), 400
    with DB_LOCK, db() as conn:
        if not conn.execute("SELECT id FROM devices WHERE id=?", (device_id,)).fetchone():
            return jsonify(ok=False, error="设备不存在"), 404
        conn.execute(
            """
            UPDATE devices
            SET name=?, mac=?, ip=?, broadcast=?, wol_port=?, check_port=?, kind=?, updated_at=?
            WHERE id=?
            """,
            (
                data["name"],
                data["mac"],
                data["ip"],
                data["broadcast"],
                data["wol_port"],
                data["check_port"],
                data["kind"],
                iso_now(),
                device_id,
            ),
        )
        row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
    with STATUS_CACHE_LOCK:
        STATUS_CACHE.pop(device_id, None)
    return jsonify(ok=True, device=device_to_dict(row))


@app.delete("/api/devices/<int:device_id>")
def delete_device(device_id):
    with DB_LOCK, db() as conn:
        cursor = conn.execute("DELETE FROM devices WHERE id=?", (device_id,))
        if cursor.rowcount == 0:
            return jsonify(ok=False, error="设备不存在"), 404
    with STATUS_CACHE_LOCK:
        STATUS_CACHE.pop(device_id, None)
    return jsonify(ok=True)


def wake_cooldown_remaining(last_wake_at):
    if not last_wake_at:
        return 0
    try:
        last = datetime.fromisoformat(last_wake_at)
    except ValueError:
        return 0
    if last.tzinfo is None:
        last = last.replace(tzinfo=timezone.utc)
    elapsed = (datetime.now(timezone.utc) - last).total_seconds()
    return max(0, min(WAKE_COOLDOWN_SECONDS, math.ceil(WAKE_COOLDOWN_SECONDS - elapsed)))


@app.post("/api/devices/<int:device_id>/wake")
def wake_device(device_id):
    with WAKE_LOCK:
        with db() as conn:
            row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
        if not row:
            return jsonify(ok=False, error="设备不存在"), 404
        remaining = wake_cooldown_remaining(row["last_wake_at"])
        if remaining > 0:
            response = jsonify(ok=False, error=f"发送过于频繁，请 {remaining} 秒后再试")
            response.headers["Retry-After"] = str(remaining)
            log.warning("手动唤醒被冷却拦截 device=%s remaining=%s ip=%s", device_id, remaining, client_ip())
            return response, 429
        try:
            sent = send_magic_packet(row["mac"], row["broadcast"], row["wol_port"], row["ip"])
        except RuntimeError as exc:
            return jsonify(ok=False, error=str(exc)), 502
        timestamp = iso_now()
        with DB_LOCK, db() as conn:
            conn.execute(
                "UPDATE devices SET last_wake_at=?, updated_at=? WHERE id=?",
                (timestamp, timestamp, device_id),
            )
        with STATUS_CACHE_LOCK:
            STATUS_CACHE.pop(device_id, None)
    log.info("手动唤醒 device=%s ip=%s", device_id, client_ip())
    return jsonify(ok=True, sent_to=sent, at=timestamp)


@app.get("/api/status")
def device_status():
    fresh_device_id = request.args.get("fresh", type=int)
    return jsonify(ok=True, statuses=get_statuses(fresh_device_id), checked_at=iso_now())


@app.get("/api/schedules")
def list_schedules():
    now = datetime.now(TZ)
    with db() as conn:
        rows = conn.execute(
            """
            SELECT s.*, d.name AS device_name
            FROM schedules s
            JOIN devices d ON d.id = s.device_id
            ORDER BY s.id
            """
        ).fetchall()
    return jsonify(ok=True, schedules=[schedule_to_dict(row, now) for row in rows])


@app.post("/api/schedules")
def create_schedule():
    payload = json_payload()
    try:
        device_id = int(payload.get("device_id"))
        cron = validate_cron(payload.get("cron"))
    except (TypeError, ValueError) as exc:
        return jsonify(ok=False, error=str(exc) or "参数不正确"), 400
    enabled = 1 if payload.get("enabled", True) else 0
    with DB_LOCK, db() as conn:
        if not conn.execute("SELECT id FROM devices WHERE id=?", (device_id,)).fetchone():
            return jsonify(ok=False, error="设备不存在"), 400
        cursor = conn.execute(
            "INSERT INTO schedules(device_id, cron, enabled, created_at) VALUES (?, ?, ?, ?)",
            (device_id, cron, enabled, iso_now()),
        )
        row = conn.execute(
            """
            SELECT s.*, d.name AS device_name
            FROM schedules s JOIN devices d ON d.id = s.device_id
            WHERE s.id=?
            """,
            (cursor.lastrowid,),
        ).fetchone()
    return jsonify(ok=True, schedule=schedule_to_dict(row)), 201


@app.put("/api/schedules/<int:schedule_id>")
def update_schedule(schedule_id):
    payload = json_payload()
    with DB_LOCK, db() as conn:
        existing = conn.execute("SELECT * FROM schedules WHERE id=?", (schedule_id,)).fetchone()
        if not existing:
            return jsonify(ok=False, error="计划不存在"), 404
        try:
            device_id = int(payload.get("device_id", existing["device_id"]))
            cron = validate_cron(payload.get("cron", existing["cron"]))
        except (TypeError, ValueError) as exc:
            return jsonify(ok=False, error=str(exc) or "参数不正确"), 400
        if not conn.execute("SELECT id FROM devices WHERE id=?", (device_id,)).fetchone():
            return jsonify(ok=False, error="设备不存在"), 400
        enabled = existing["enabled"]
        if "enabled" in payload:
            enabled = 1 if payload["enabled"] else 0
        conn.execute(
            "UPDATE schedules SET device_id=?, cron=?, enabled=? WHERE id=?",
            (device_id, cron, enabled, schedule_id),
        )
        row = conn.execute(
            """
            SELECT s.*, d.name AS device_name
            FROM schedules s JOIN devices d ON d.id = s.device_id
            WHERE s.id=?
            """,
            (schedule_id,),
        ).fetchone()
    return jsonify(ok=True, schedule=schedule_to_dict(row))


@app.delete("/api/schedules/<int:schedule_id>")
def delete_schedule(schedule_id):
    with DB_LOCK, db() as conn:
        cursor = conn.execute("DELETE FROM schedules WHERE id=?", (schedule_id,))
        if cursor.rowcount == 0:
            return jsonify(ok=False, error="计划不存在"), 404
    return jsonify(ok=True)


@app.errorhandler(404)
def not_found(_error):
    if request.path.startswith("/api/"):
        return jsonify(ok=False, error="接口不存在"), 404
    if request.path.startswith("/icons/") or "." in request.path.rsplit("/", 1)[-1]:
        return "Not Found", 404
    return send_from_directory(STATIC_DIR, "index.html")


@app.errorhandler(500)
def internal_error(error):
    log.exception("请求处理失败: %s", error)
    return jsonify(ok=False, error="服务器内部错误"), 500


init_db()
load_session_epoch()
threading.Thread(target=scheduler_loop, daemon=True, name="wol-scheduler").start()
