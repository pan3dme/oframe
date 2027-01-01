"""中继运行记录、缓存快照和故障恢复。仅由 demo001 使用，不控制系统服务。"""
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time


# 6 沿用 ESP32。101 以上是 Pi 应用自己的诊断码，不推断硬件复位原因。
REASONS = {'reset': 6, 'freq': 6, 'ren': 6, 'pi_boot': 101, 'unclean': 102,
           'worker_error': 103, 'relay_stall': 104, 'ui_stall': 105}
LABELS = {'normal': '正常启动', 'reset': '指令重启', 'freq': '切换频率', 'ren': '中继改名',
          'pi_boot': 'PI 主机重启', 'unclean': '上次未正常退出', 'worker_error': '中继线程异常',
          'relay_stall': '中继无响应', 'ui_stall': '界面无响应'}


def boot_id():
    try:
        return Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    except OSError:
        return ''


def restart_reason(last, boot, requested=''):
    if boot and last.get('boot') and last['boot'] != boot:
        return 'pi_boot'
    if requested in REASONS:
        return requested
    if last.get('exit') == 'running':
        return 'unclean'
    if last.get('exit') == 'worker_error':
        return 'worker_error'
    return 'normal'


def atomic_save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile('w', dir=path.parent, encoding='utf8',
                                     prefix='.' + path.name, delete=False) as f:
        tmp = f.name
        try:
            json.dump(value, f, ensure_ascii=False, separators=(',', ':'))
            f.flush()
            os.fsync(f.fileno())
        except Exception:
            f.close()
            os.unlink(tmp)
            raise
    try:
        os.replace(tmp, path)
        if hasattr(os, 'O_DIRECTORY'):
            fd = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    finally:
        Path(tmp).unlink(missing_ok=True)


class SnapshotWriter(threading.Thread):
    """每个文件只排最新快照。写失败保留待写版本，正常退出时立即重试。"""
    def __init__(self, log):
        super().__init__(daemon=True, name='relay-storage')
        self.log = log
        self.lock = threading.Lock()
        self.pending = {}
        self.wake = threading.Event()
        self.closing = False
        self.error = False
        self.start()

    def put(self, path, value):
        with self.lock:
            self.pending[path] = value
            self.wake.set()

    def read(self, path):
        with self.lock:
            if path in self.pending:
                return self.pending[path]
        try:
            data = json.loads(path.read_text(encoding='utf8'))
            if isinstance(data, dict):
                return data
            raise ValueError('格式错误')
        except FileNotFoundError:
            return {}
        except (ValueError, OSError) as exc:
            self.log('[HEALTH] %s 读取失败 %s' % (path.name, exc))
            return {}

    def run(self):
        while True:
            self.wake.wait()
            self.wake.clear()
            with self.lock:
                batch = dict(self.pending)
                final = self.closing
            failed = False
            for path, value in batch.items():
                try:
                    atomic_save(path, value)
                except OSError as exc:
                    if not self.error:
                        self.log('[HEALTH] 落盘失败 %s' % exc)
                    failed = True
                    continue
                with self.lock:
                    if self.pending.get(path) is value:
                        del self.pending[path]
            self.error = failed
            if final:
                return
            if failed:
                for _ in range(20):
                    if self.closing:
                        break
                    time.sleep(0.1)
                self.wake.set()

    def close(self):
        self.closing = True
        self.wake.set()
        self.join(2)
        return not self.is_alive() and not self.pending


class RelayHealth:
    def __init__(self, directory, log, requested='', boot=None):
        self.directory = Path(directory)
        self.path = self.directory / 'centen_health.json'
        self.writer = SnapshotWriter(log)
        self.log = log
        self.boot = boot_id() if boot is None else boot
        self.start = time.monotonic()
        self.next_save = self.start + 300
        self.cache_path = None
        self.revision = -1
        self.next_cache = 0
        last = self.writer.read(self.path)
        self.reason = restart_reason(last, self.boot, requested)
        counts = last.get('counts')
        self.counts = {k: v for k, v in counts.items() if type(v) is int and v >= 0} if isinstance(counts, dict) else {}
        self.events = last.get('events') if isinstance(last.get('events'), list) else []
        self.last_ble = last.get('last_ble_s', 0)
        if type(self.last_ble) not in (int, float) or not 0 <= self.last_ble < 1e10:
            self.last_ble = 0
        self.ble_start = None
        self.increment('starts')
        if self.reason in ('unclean', 'worker_error', 'relay_stall', 'ui_stall'):
            self.increment('abnormal')
        self.record(self.reason)
        self.log('[BOOT] %s RECBOOT=%d' % (LABELS[self.reason], REASONS.get(self.reason, 0)))

    def increment(self, key):
        self.counts[key] = self.counts.get(key, 0) + 1

    def record(self, key):
        self.increment(key)
        self.events = (self.events + [[int(time.time()), key]])[-64:]
        self.save()

    def save(self, status='running'):
        self.writer.put(self.path, dict(boot=self.boot, exit=status, reason=self.reason,
                        uptime_s=int(time.monotonic() - self.start), counts=dict(self.counts),
                        last_ble_s=self.last_ble, events=self.events))

    def attach(self, core):
        path = self.directory / ('centen_rx_%s_%d.json' % (core.name, core.freq_hz))
        if self.cache_path == path:
            return
        if self.cache_path:
            self.checkpoint(core, force=True)
        self.cache_path = path
        core.switch_cache = self.attach
        core.rx_cache.clear()
        data = self.writer.read(path)
        rows = data.get('rows')
        if (data.get('name'), data.get('freq')) == (core.name, core.freq_hz) and isinstance(rows, list):
            for raw in rows[-core.cache_limit:]:
                if not (isinstance(raw, dict) and isinstance(raw.get('text'), str)
                        and raw['text'].startswith('[LORA RX] ') and len(raw['text']) <= 4096
                        and type(raw.get('timePending')) is bool
                        and all(type(raw.get(k)) is int and 0 <= raw[k] <= 0xffffffff
                                for k in ('epoch', 'millis'))):
                    continue
                row = dict(raw)
                if row['timePending'] and (not self.boot or data.get('boot') != self.boot):
                    # 跨主机启动不能使用旧的 monotonic 时间推算定位时间。
                    row.update(timePending=False, epoch=0, text=core._cache_set_text_time(row['text'], 0))
                core.rx_cache.append(row)
            self.log('[CACHE] 恢复 %d 条' % len(core.rx_cache))
        self.identity = core.name, core.freq_hz
        self.revision = core.cache_revision
        if core.time_valid:
            core.cache_time_sync(core.now_sec(), core.now_ms())

    def checkpoint(self, core, force=False):
        if self.revision == core.cache_revision:
            return
        now = time.monotonic()
        if not force and now < self.next_cache:
            return
        self.next_cache = now + 0.2
        name, freq = self.identity
        self.writer.put(self.cache_path, dict(name=name, freq=freq, boot=self.boot,
                                              rows=core.cache_snapshot()))
        self.revision = core.cache_revision

    def observe(self, ble):
        now = time.monotonic()
        self.ble_start = ble._connected_at if ble else None
        if ble and ble.completed_sessions:
            while ble.completed_sessions:
                self.last_ble = ble.completed_sessions.popleft()
                self.increment('ble_sessions')
                self.counts['ble_seconds'] = self.counts.get('ble_seconds', 0) + int(self.last_ble)
            self.save()
        if now >= self.next_save:
            self.next_save = now + 300
            self.log('[HEALTH] ' + self.summary())
            self.save()

    def summary(self):
        now = time.monotonic()
        minutes = int((now - self.start) / 60)
        return '运行 %d时%02d分 · 异常 %d · RF恢复 %d · BLE恢复 %d · %s %.0f秒%s' % (
            minutes // 60, minutes % 60, self.counts.get('abnormal', 0),
            self.counts.get('rf_recovered', 0), self.counts.get('ble_recovered', 0),
            '本次连接' if self.ble_start is not None else '上次连接',
            now - self.ble_start if self.ble_start is not None else self.last_ble,
            ' · 存储异常' if self.writer.error else '')

    def close(self, core, status):
        if core and self.cache_path:
            self.checkpoint(core, force=True)
        self.save(status)
        return self.writer.close()


def restart_app(reason):
    env = os.environ.copy()
    env['CENTEN_RESTART'] = reason
    if reason in ('relay_stall', 'ui_stall'):
        env['CENTEN_LAST_STALL'] = str(time.monotonic())
    os.execve(sys.executable, [sys.executable] + sys.argv, env)


class AppWatchdog(threading.Thread):
    """只在中继启用时监测两路脉搏。卡死恢复限每十分钟一次。"""
    def __init__(self, stop, log):
        super().__init__(daemon=True, name='relay-watchdog')
        self.stop = stop
        self.log = log
        self.ui = self.relay = time.monotonic()
        try:
            self.last = float(os.environ.get('CENTEN_LAST_STALL', '-inf'))
        except ValueError:
            self.last = float('-inf')

    def stalled(self, now):
        if self.stop.is_set() or now - self.last < 600:
            return ''
        if now - self.relay >= 90:
            return 'relay_stall'
        if now - self.ui >= 90:
            return 'ui_stall'
        return ''

    def run(self):
        while not self.stop.wait(2):
            now = time.monotonic()
            reason = self.stalled(now)
            if reason:
                self.last = now
                try:
                    restart_app(reason)
                except OSError as exc:
                    self.log('[HEALTH] 应用重启失败 %s' % exc)


class RadioGuard:
    """连续两次接收模式异常才唤醒。再失败则复位芯片，最后重建 GPIO。"""
    def __init__(self, health):
        self.health = health
        self.failures = 0
        self.due = 0

    def check(self, core, now):
        if now < self.due:
            return
        if not core.lora_sw or getattr(core,'window_asleep',False) or core.radio_tx_active or core.one_by_one_active:
            self.failures = 0
            return
        radio = core.radio
        self.due = now + 15
        try:
            if radio.rx_ready() and not getattr(radio, 'rx_error', False):
                if self.failures >= 2:
                    self.health.record('rf_recovered')
                    self.health.log('[RF] 接收模式恢复')
                self.failures = 0
                return
        except Exception as exc:
            self.health.log('[RF] 接收检查失败 %s' % exc)
        self.failures += 1
        self.due = now + 3
        if self.failures == 1:
            return
        try:
            if self.failures == 2:
                self.health.record('rf_wake')
                self.health.log('[RF] 连续异常，重新进入接收')
                radio.wake()
            elif self.failures == 3:
                self.health.record('rf_reset')
                radio.reinit()
            else:
                self.due = now + 60
                self.health.record('rf_reopen')
                radio.close()
                radio.open()
        except Exception as exc:
            self.health.log('[RF] 恢复失败 %s' % exc)
