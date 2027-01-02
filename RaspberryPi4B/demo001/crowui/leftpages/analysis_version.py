# -*- coding: utf-8 -*-
"""设备版本号技能：缓存优先读最新固件版本，缺失时下发 info 指令并等待回帧

- 缓存：本机 devicelog001.db 里每台设备最新一条可解析的 type=8 INFO 帧
  （8|dev|info|15T|433HZ|16dbm|V2.32|6| → 版本 + COUNT）
- 缓存没有版本（或勾选强制刷新）：经中继下发 info 指令
  （定位器 value=4 返回 INFO 概况帧；中继自身 value=1 返回 INFO 项）
  中继会缓存指令，设备下次上报窗口到达时自动下发并回帧
- 等待：轮询云端最新日志（getlastlog_page）按 auto_id 水位找新版本帧，
  进度条 = 已有版本设备数 / 目标设备数；等待期间定时重发指令覆盖中继离线
"""

import re
import threading
import time

from PyQt6.QtCore import Qt, QTimer
from PyQt6.QtGui import QColor
from PyQt6.QtWidgets import (QDialog, QVBoxLayout, QHBoxLayout, QLabel,
                             QFrame, QComboBox, QPushButton, QLineEdit,
                             QCheckBox, QProgressBar, QTableWidget,
                             QTableWidgetItem, QHeaderView, QAbstractItemView)

from crowui import theme
from crowui.ots_sync import (DeviceLogSyncer, GROUP_SETTING_KEY,
                             load_ui_setting, save_ui_setting)

_WAIT_DEFAULT_MIN = 15      # 等待上限默认（分钟）
_POLL_SEC = 10              # 轮询云端新记录间隔（秒）
_RESEND_SEC = 180           # 等待中重发指令间隔（秒）
_MAX_SENDS = 3              # 单台设备最多下发次数（含首次）


def _device_sort_key(s):
    """设备名自然排序：v3-8 排在 v3-15 前（同 analysis_page 的规则）"""
    return tuple((1, int(p)) if p.isdigit() else (0, p)
                 for p in re.split(r'(\d+)', str(s)))


def _to_int(value, default=0):
    try:
        return int(float(str(value).strip()))
    except (TypeError, ValueError):
        return default


def parse_version_record(lorastr):
    """type=8 INFO 帧 → {'version','groups','power','freq','count'}。
    只认含组台数 T 与功率 dbm 的 INFO 帧（复用 DeviceLogSyncer 的口径）：
      新格式 8|v3-12|info|15T|433HZ|16dbm|V2.32|6|
      旧格式 8|v3-12|15T|16dbm|V2.0|11
      中继   8|v3-107|INFO|0T|433HZ|20dbm|V1.18|1|
    版本段之后第一个纯数字段为 COUNT（tx_count）。不是版本帧返回 None。"""
    s = str(lorastr or '')
    params = DeviceLogSyncer._parse_rf_params(s)
    if not params or not params.get('version'):
        return None
    info = dict(params)
    info['count'] = None
    segs = [x.strip() for x in s.split('|')]
    v_idx = None
    for i, seg in enumerate(segs):
        if re.match(r'^[Vv]\d+(?:\.\d+)*$', seg):
            v_idx = i
            break
    if v_idx is not None:
        for seg in segs[v_idx + 1:]:
            if re.match(r'^\d+$', seg):
                info['count'] = int(seg)
                break
    return info


def scan_cached_versions(syncer, device_ids):
    """本地 SQLite 每台设备最新一条可解析版本帧 → {deviceId: rec}"""
    out = {}
    ids = [str(d) for d in device_ids]
    if not ids:
        return out
    conn = syncer._connect()
    try:
        for did in ids:
            rows = conn.execute(
                'SELECT auto_id, lorastr, time FROM devicelog '
                "WHERE deviceId=? AND type=8 AND lorastr LIKE '%dbm%' "
                'ORDER BY auto_id DESC LIMIT 30', (did,)).fetchall()
            for auto_id, lorastr, tm in rows:
                rec = parse_version_record(lorastr)
                if rec is None:
                    continue
                rec.update({'deviceId': did, 'lorastr': str(lorastr),
                            'time': str(tm or ''),
                            'auto_id': _to_int(auto_id)})
                out[did] = rec
                break
    finally:
        conn.close()
    return out


def local_max_auto_ids(syncer, device_ids):
    """本地库每台设备最大 auto_id（云端新记录的基线水位）"""
    out = {}
    conn = syncer._connect()
    try:
        for did in device_ids:
            row = conn.execute(
                'SELECT MAX(auto_id) FROM devicelog WHERE deviceId=?',
                (str(did),)).fetchone()
            out[str(did)] = _to_int(row[0]) if row and row[0] is not None else 0
    finally:
        conn.close()
    return out


def extract_new_versions(rows, baselines):
    """云端最新日志行里找出 auto_id 超过基线的新版本帧 → {did: rec}"""
    out = {}
    for row in rows or []:
        did = str(row.get('deviceId', '') or '')
        if did not in baselines:
            continue
        auto_id = _to_int(row.get('auto_id'))
        if auto_id <= _to_int(baselines.get(did, 0)):
            continue
        lorastr = str(row.get('lorastr', '') or '')
        typ = str(row.get('type', '') if row.get('type') is not None else '').strip()
        if typ != '8' and not lorastr.startswith('8|'):
            continue
        rec = parse_version_record(lorastr)
        if rec is None:
            continue
        rec.update({'deviceId': did, 'lorastr': lorastr,
                    'time': str(row.get('time', '') or ''),
                    'auto_id': auto_id})
        prev = out.get(did)
        if prev is None or auto_id > prev['auto_id']:
            out[did] = rec
    return out


def version_command(device_id, is_relay, wait_min):
    """下发指令 dict：定位器 info=4（INFO 概况帧），中继 info=1（中继 INFO 项）。
    time 为分钟时效：中继待转发缓存到期时间与窗口等待上限一致。"""
    return {'cmd': 'info',
            'value': '1' if is_relay else '4',
            'deviceId': str(device_id),
            'time': max(1, int(wait_min))}


def _fmt_time(tm):
    s = str(tm or '').strip()
    if not s or s.startswith('1970'):
        return '—'
    return s


class VersionDialog(QDialog):
    """获取设备最新版本号独立窗口（缓存优先 + 缺版本下发 info 等回帧）"""

    def __init__(self, api, notify=None, parent=None):
        super().__init__(parent)
        self.api = api
        self.notify = notify or (lambda msg: print('[设备版本]', msg))
        self._syncer = DeviceLogSyncer(api)
        self._devices = []
        self._rows = {}
        self._order = []
        self._baselines = {}
        self._pending = set()
        self._gen = 0
        self._running = False
        self._sending = False
        self._poll_busy = False
        self._deadline = 0.0
        self._last_resend = 0.0
        self._started_at = 0.0
        self._wait_min = _WAIT_DEFAULT_MIN
        self._stop_event = threading.Event()
        self._alive = True
        self._timer = QTimer(self)
        self._timer.setInterval(int(_POLL_SEC * 1000))
        self._timer.timeout.connect(self._poll_once)

        self.setWindowTitle('分析技能 · 设备版本号')
        self.setMinimumSize(900, 640)
        self._setup_ui()
        self._refresh_groups()
        saved = load_ui_setting(GROUP_SETTING_KEY)
        if saved is not None:
            idx = self.group_combo.findData(saved)
            if idx >= 0:
                self.group_combo.blockSignals(True)
                self.group_combo.setCurrentIndex(idx)
                self.group_combo.blockSignals(False)
        self._load_cached_devices()
        self._rebuild_targets()
        if not self._devices:
            self._refresh_devices()
        if self._order:
            self._start(send=False)      # 打开先自动读一遍缓存

    # ==================== UI ====================

    def _setup_ui(self):
        lay = QVBoxLayout(self)
        lay.setContentsMargins(18, 16, 18, 14)
        lay.setSpacing(8)

        title = QLabel('🏷️ 设备版本号')
        title.setStyleSheet('font-size:15px; font-weight:600; color:#333;')
        lay.addWidget(title)
        tip = QLabel('优先读本机缓存里的 type=8 INFO 帧（固件版本 + COUNT）；'
                     '缓存没有版本或勾选强制刷新时，经中继下发 info 指令'
                     '（定位器 value=4、中继 value=1），中继会缓存到设备下次上报时'
                     '下发，本窗口轮询云端新回帧并实时更新进度条。')
        tip.setStyleSheet('color:#888; font-size:11px;')
        tip.setWordWrap(True)
        lay.addWidget(tip)

        line = QFrame()
        line.setFrameShape(QFrame.Shape.HLine)
        line.setStyleSheet('color:#eee;')
        lay.addWidget(line)

        row = QHBoxLayout()
        row.setSpacing(8)
        row.addWidget(QLabel('设备组:'))
        self.group_combo = QComboBox()
        self.group_combo.setFixedHeight(28)
        self.group_combo.setMinimumWidth(78)
        self.group_combo.currentIndexChanged.connect(self._on_group_changed)
        row.addWidget(self.group_combo)
        row.addSpacing(4)
        row.addWidget(QLabel('范围:'))
        self.scope_combo = QComboBox()
        self.scope_combo.setFixedHeight(28)
        self.scope_combo.addItem('全部设备（含中继）', 'all')
        self.scope_combo.addItem('仅定位器', 'locator')
        self.scope_combo.currentIndexChanged.connect(self._on_scope_changed)
        row.addWidget(self.scope_combo)
        row.addStretch()
        self.refresh_dev_btn = QPushButton('↻ 刷新设备')
        self.refresh_dev_btn.setFixedHeight(28)
        self.refresh_dev_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.refresh_dev_btn.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        self.refresh_dev_btn.clicked.connect(self._refresh_devices)
        row.addWidget(self.refresh_dev_btn)
        close = QPushButton('✕ 关闭')
        close.setFixedHeight(28)
        close.setCursor(Qt.CursorShape.PointingHandCursor)
        close.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        close.clicked.connect(self.close)
        row.addWidget(close)
        lay.addLayout(row)

        self.info_label = QLabel('')
        self.info_label.setStyleSheet('color:#555; font-size:12px;')
        self.info_label.setWordWrap(True)
        lay.addWidget(self.info_label)

        opt = QHBoxLayout()
        opt.setSpacing(8)
        opt.addWidget(QLabel('等待上限(分):'))
        self.wait_edit = QLineEdit(str(_WAIT_DEFAULT_MIN))
        self.wait_edit.setFixedSize(52, 28)
        opt.addWidget(self.wait_edit)
        self.force_check = QCheckBox('缓存已有版本也强制刷新')
        opt.addWidget(self.force_check)
        opt.addStretch()
        self.read_btn = QPushButton('读取缓存')
        self.read_btn.setFixedHeight(30)
        self.read_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.read_btn.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        self.read_btn.clicked.connect(lambda: self._start(send=False))
        opt.addWidget(self.read_btn)
        self.start_btn = QPushButton('获取最新版本')
        self.start_btn.setFixedHeight(30)
        self.start_btn.setMinimumWidth(110)
        self.start_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.start_btn.setStyleSheet(theme.COMPACT_GREEN_BUTTON_QSS)
        self.start_btn.clicked.connect(lambda: self._start(send=True))
        opt.addWidget(self.start_btn)
        self.stop_btn = QPushButton('停止')
        self.stop_btn.setFixedHeight(30)
        self.stop_btn.setMinimumWidth(64)
        self.stop_btn.setEnabled(False)
        self.stop_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.stop_btn.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        self.stop_btn.clicked.connect(self._stop)
        opt.addWidget(self.stop_btn)
        lay.addLayout(opt)

        card = QFrame()
        card.setAttribute(Qt.WidgetAttribute.WA_StyledBackground, True)
        card.setStyleSheet('background:#F7FBF8; border:1px solid #dcefe2;'
                           'border-radius:8px;')
        cv = QVBoxLayout(card)
        cv.setContentsMargins(14, 10, 14, 10)
        cv.setSpacing(4)
        self.status_label = QLabel('共 0 台目标设备（尚未查询）')
        self.status_label.setStyleSheet('font-size:13px; font-weight:600;'
                                        'color:#222; border:none;')
        self.status_label.setWordWrap(True)
        cv.addWidget(self.status_label)
        self.progress = QProgressBar()
        self.progress.setRange(0, 1)
        self.progress.setValue(0)
        self.progress.setFormat('%v/%m 台已有版本')
        self.progress.setFixedHeight(16)
        self.progress.setStyleSheet(
            'QProgressBar { border:1px solid #e0e0e0; border-radius:8px;'
            'background:#f5f5f5; text-align:center; font-size:10px;'
            'color:#666; }'
            'QProgressBar::chunk { background:#07C160; border-radius:7px; }')
        cv.addWidget(self.progress)
        self.detail_label = QLabel('')
        self.detail_label.setWordWrap(True)
        self.detail_label.setStyleSheet('color:#555; font-size:11px;'
                                        'border:none;')
        cv.addWidget(self.detail_label)
        lay.addWidget(card)

        self.table = QTableWidget(0, 8)
        self.table.setHorizontalHeaderLabels(
            ['#', '设备', '版本', '来源', '状态', '上报时间', 'COUNT', '内容'])
        self.table.verticalHeader().setVisible(False)
        self.table.setEditTriggers(QAbstractItemView.EditTrigger.NoEditTriggers)
        self.table.setSelectionBehavior(
            QAbstractItemView.SelectionBehavior.SelectRows)
        self.table.setAlternatingRowColors(True)
        self.table.setShowGrid(False)
        self.table.setStyleSheet(
            'QTableWidget { background:#FFFFFF; border:1px solid #eee;'
            ' font-size:11px; }'
            'QHeaderView::section { background:#F7F7F7; border:none;'
            ' padding:4px; font-size:11px; color:#666; }')
        hh = self.table.horizontalHeader()
        hh.setSectionResizeMode(QHeaderView.ResizeMode.ResizeToContents)
        hh.setSectionResizeMode(7, QHeaderView.ResizeMode.Stretch)
        lay.addWidget(self.table, stretch=1)

    # ==================== 设备 / 分组 ====================

    def _load_cached_devices(self):
        try:
            self._devices = list(self.api.cached_devices())
        except Exception:
            self._devices = []
        self._update_device_info()

    def _update_device_info(self):
        relays = sum(1 for d in self._devices if self.api.is_relay_row(d))
        locators = len(self._devices) - relays
        saved = ''
        try:
            saved = self.api.cached_saved_at()
        except Exception:
            pass
        txt = (f'设备列表缓存：{len(self._devices)} 台'
               f'（中继 {relays} · 定位器 {locators}）')
        if saved:
            txt += f' · 保存于 {saved}'
        self.info_label.setText(txt)

    def _refresh_devices(self):
        if self._running:
            return
        self.refresh_dev_btn.setEnabled(False)

        def work():
            return self.api.getDeviceList()

        def on_ok(rows):
            self.refresh_dev_btn.setEnabled(True)
            self._devices = list(rows or [])
            self._update_device_info()
            self._rebuild_targets()

        def on_err(m):
            self.refresh_dev_btn.setEnabled(True)
            self.notify(f'刷新设备列表失败: {m}')

        self.api.run_async(work, on_ok, on_err)

    def _refresh_groups(self):
        cur = self.group_combo.currentData()
        groups = set(self._syncer.device_groups())
        for d in self._devices:
            g = self._syncer.device_group_of(str(d.get('deviceId', '')))
            if g:
                groups.add(g)
        self.group_combo.blockSignals(True)
        self.group_combo.clear()
        self.group_combo.addItem('全部', None)
        for g in sorted(groups, key=lambda x: int(x[1:])):
            self.group_combo.addItem(g, g)
        if cur is not None:
            idx = self.group_combo.findData(cur)
            if idx >= 0:
                self.group_combo.setCurrentIndex(idx)
        self.group_combo.blockSignals(False)

    def _on_group_changed(self, *_):
        save_ui_setting(GROUP_SETTING_KEY, self.group_combo.currentData())
        if not self._running:
            self._rebuild_targets()

    def _on_scope_changed(self, *_):
        if not self._running:
            self._rebuild_targets()

    def _candidates(self):
        devs = self._devices or []
        scope = self.scope_combo.currentData()
        group = self.group_combo.currentData()
        src = devs if devs else [{'deviceId': str(d)}
                                 for d in sorted(self._syncer.canonical_devices())]
        rows = []
        seen = set()
        for d in src:
            did = str(d.get('deviceId', '') or '').strip()
            if not did or did in seen:
                continue
            is_rel = self.api.is_relay_row(d)
            if scope == 'locator' and is_rel:
                continue
            if group and self._syncer.device_group_of(did) != group:
                continue
            seen.add(did)
            rows.append({'deviceId': did,
                         'name': str(d.get('rename', '') or ''),
                         'is_relay': is_rel, 'row': d})
        rows.sort(key=lambda r: _device_sort_key(r['deviceId']))
        return rows

    def _rebuild_targets(self):
        if self._running:
            return
        self._rows = {}
        self._order = []
        for c in self._candidates():
            did = c['deviceId']
            self._rows[did] = {
                'deviceId': did, 'name': c['name'],
                'is_relay': c['is_relay'], 'row': c['row'],
                'version': '', 'count': None, 'time': '',
                'lorastr': '', 'source': '', 'status': '待查询',
                'attempts': 0, 'auto_id': 0,
            }
            self._order.append(did)
        self._pending = set()
        self._baselines = {}
        self._render_table()
        self._update_progress()
        n = len(self._order)
        self.status_label.setText(f'共 {n} 台目标设备（尚未查询）')
        self.detail_label.setText('')

    # ==================== 开始：读缓存 → 下发 → 等待 ====================

    def _start(self, send=True):
        if self._running:
            return
        if not self._order:
            self._rebuild_targets()
        if not self._order:
            self.notify('没有目标设备（请先刷新设备列表/检查设备组）')
            return
        try:
            self._wait_min = max(1, min(120, int(
                self.wait_edit.text().strip() or _WAIT_DEFAULT_MIN)))
        except ValueError:
            self._wait_min = _WAIT_DEFAULT_MIN
        self.wait_edit.setText(str(self._wait_min))
        self._gen += 1
        gen = self._gen
        self._stop_event = threading.Event()     # 每次开始用新事件，旧工作线程不会复活
        self._running = True
        self._sending = False
        self._poll_busy = False
        self._pending = set()
        self._started_at = time.time()
        self._set_controls(False)
        self.status_label.setStyleSheet('font-size:13px; font-weight:600;'
                                        'color:#222; border:none;')
        self.status_label.setText('正在读取本机缓存…')
        self.detail_label.setText('')
        for did in self._order:
            r = self._rows[did]
            r.update({'version': '', 'count': None, 'time': '',
                      'lorastr': '', 'source': '', 'status': '读取缓存…',
                      'attempts': 0, 'auto_id': 0})
        self._render_table()
        self._update_progress()
        ids = list(self._order)
        syncer = self._syncer

        def work():
            return (scan_cached_versions(syncer, ids),
                    local_max_auto_ids(syncer, ids))

        def on_ok(data):
            if gen != self._gen or not self._alive:
                return
            self._apply_cache(data[0], data[1], send)

        def on_err(m):
            if gen != self._gen or not self._alive:
                return
            self._finish(f'读取缓存失败：{m}', error=True)

        self.api.run_async(work, on_ok, on_err)

    def _apply_cache(self, cached, baselines, send):
        self._baselines = dict(baselines or {})
        for did in self._order:
            r = self._rows[did]
            rec = (cached or {}).get(did)
            if rec:
                r.update({'version': rec.get('version') or '',
                          'count': rec.get('count'),
                          'time': rec.get('time') or '',
                          'lorastr': rec.get('lorastr') or '',
                          'source': '缓存', 'status': '✓ 缓存',
                          'auto_id': _to_int(rec.get('auto_id'))})
            else:
                r['status'] = '无缓存'
        self._render_table()
        self._update_progress()
        if not send:
            self._finish(self._summary_text('缓存读取完成'))
            return
        force = self.force_check.isChecked()
        pending = [did for did in self._order
                   if force or not self._rows[did].get('version')]
        if not pending:
            self._finish(self._summary_text('全部设备已有缓存版本'))
            return
        for did in pending:
            self._rows[did]['status'] = '准备下发'
        self._render_table()
        self._send_commands(pending)

    def _pick_channel(self, did, is_relay, row_data):
        """给设备选下发通道：中继自身直发；定位器优先最近上报链路上信号最好的中继"""
        if is_relay:
            if self.api.is_relay_row(row_data or {}):
                return row_data, ''
            return None, '中继缺少 ProductKey/DeviceName'
        relays = [d for d in self._devices if self.api.is_relay_row(d)]
        if not relays:
            return None, '无可用中继做下发通道'
        by_id = {str(d.get('deviceId', '')): d for d in relays}
        by_name = {str(d.get('DeviceName', '')): d for d in relays}
        try:
            best = self.api.getDeviceBestRssibyId(did, limit=5)
        except Exception:
            best = []
        for b in best or []:
            rn = str(b.get('upDateDevice', '') or '')
            if rn in by_id:
                return by_id[rn], ''
        for b in best or []:
            rn = str(b.get('upDateDevice', '') or '')
            if rn in by_name:
                return by_name[rn], ''
        return relays[0], ''

    def _send_commands(self, pending):
        gen = self._gen
        self._sending = True
        self.status_label.setText(
            f'正在下发 info 指令（共 {len(pending)} 台）…')
        rows_snapshot = {did: dict(self._rows[did]) for did in pending}
        baselines_snapshot = dict(self._baselines)
        wait_min = self._wait_min
        stop_ev = self._stop_event

        def work():
            results = []
            for i, did in enumerate(pending):
                if stop_ev.is_set():
                    break
                row = rows_snapshot[did]
                base = _to_int(baselines_snapshot.get(did, 0))
                try:
                    latest = self.api.getDeviceLogbyId(did, limit=3)
                    for x in latest or []:
                        base = max(base, _to_int(x.get('auto_id')))
                except Exception:
                    pass
                relay, err = self._pick_channel(
                    did, row.get('is_relay', False), row.get('row'))
                ok = False
                msg = err or ''
                if relay is not None:
                    try:
                        cmd = version_command(did, row.get('is_relay', False),
                                              wait_min)
                        self.api.sendtodtucmd(relay['DeviceName'],
                                              relay['ProductKey'], cmd)
                        ok = True
                        msg = str(relay.get('deviceId', '') or '')
                    except Exception as e:
                        msg = str(e)
                item = {'did': did, 'base': base, 'ok': ok,
                        'msg': msg, 'attempt': 1}
                results.append(item)
                self.api.report(self._on_sent_one, item)
                if i < len(pending) - 1:
                    stop_ev.wait(1.2)
            return results

        self.api.run_async(
            work,
            lambda res: self._on_send_done(res, gen),
            lambda m: self._on_send_err(m, gen))

    def _on_sent_one(self, info):
        if not self._alive:
            return
        r = self._rows.get(info['did'])
        if not r:
            return
        self._baselines[info['did']] = max(
            _to_int(self._baselines.get(info['did'], 0)),
            _to_int(info.get('base')))
        if info.get('ok'):
            r['status'] = f"已下发·等待回帧（经 {info.get('msg') or '中继'}）"
            r['attempts'] = max(r.get('attempts', 0),
                                _to_int(info.get('attempt'), 1))
        else:
            r['status'] = f"下发失败：{info.get('msg') or ''}"
        self._render_table()

    def _on_send_done(self, results, gen):
        if not self._alive or gen != self._gen:
            return
        self._sending = False
        if not self._running:
            return
        ok_ids = [x['did'] for x in results if x.get('ok')]
        fail_n = len(results) - len(ok_ids)
        for x in results:      # 确保基线水位在开始轮询前已全部写入
            self._baselines[x['did']] = max(
                _to_int(self._baselines.get(x['did'], 0)),
                _to_int(x.get('base')))
        for did in ok_ids:
            r = self._rows.get(did)
            if r and not r.get('version'):
                r['status'] = '已下发·等待回帧'
        self._render_table()
        self._pending = set(ok_ids)
        self._last_resend = time.time()
        self._deadline = time.time() + self._wait_min * 60
        if not ok_ids:
            msg = results[0].get('msg', '') if results else ''
            self._finish(f'指令下发失败（{fail_n} 台）：{msg}', error=True)
            return
        self._update_progress()
        self.status_label.setText(
            f'已下发 {len(ok_ids)} 条 info 指令，等待设备下次上报回帧…'
            f'（最长 {self._wait_min} 分钟，可点停止）')
        self.detail_label.setText(
            f"{self._summary_text()} · 中继会缓存指令，设备下次上报窗口到达时"
            f"自动下发并回 INFO 帧；每 {_POLL_SEC} 秒查询一次云端新记录")
        self._timer.start()

    def _on_send_err(self, msg, gen):
        if not self._alive or gen != self._gen:
            return
        self._sending = False
        if self._running:
            self._finish(f'下发异常：{msg}', error=True)

    # ==================== 轮询云端新回帧 ====================

    def _poll_once(self):
        if not self._alive or not self._running:
            self._timer.stop()
            return
        if not self._pending:
            self._finish(self._summary_text('等待结束'))
            return
        if self._poll_busy or self._sending:
            return
        now = time.time()
        if now >= self._deadline:
            self._timeout_pending()
            return
        if now - self._last_resend >= _RESEND_SEC:
            due = [did for did in self._order
                   if did in self._pending
                   and self._rows[did].get('attempts', 0) < _MAX_SENDS]
            if due:
                self._resend(due)
                return
        self._poll_busy = True
        gen = self._gen

        def work():
            return self.api.getlastlog_page(0, 100, prefix='')

        def on_ok(rows):
            self._poll_busy = False
            if not self._alive or gen != self._gen:
                return
            self._on_poll_rows(rows)

        def on_err(m):
            self._poll_busy = False
            if not self._alive or gen != self._gen:
                return
            self.detail_label.setText(
                f'查询云端失败（下个周期重试）：{m}')

        self.api.run_async(work, on_ok, on_err)

    def _on_poll_rows(self, rows):
        bases = {did: self._baselines.get(did, 0) for did in self._pending}
        hits = extract_new_versions(rows, bases)
        got = 0
        for did, rec in hits.items():
            if did not in self._pending:
                continue
            r = self._rows.get(did)
            if not r:
                continue
            r.update({'version': rec.get('version') or '',
                      'count': rec.get('count'),
                      'time': rec.get('time') or '',
                      'lorastr': rec.get('lorastr') or '',
                      'source': '指令',
                      'status': '✓ 已获取（指令回帧）',
                      'auto_id': _to_int(rec.get('auto_id'))})
            self._pending.discard(did)
            got += 1
            extra = (f" COUNT={r['count']}" if r['count'] is not None else '')
            self.notify(f"{did} 版本 {r['version']}{extra}")
        if got:
            self._render_table()
            self._update_progress()
        if self._pending:
            self._update_status_waiting()
        else:
            self._finish(self._summary_text('全部获取完成'))

    def _update_status_waiting(self):
        total = len(self._order)
        left = len(self._pending)
        self.status_label.setText(
            f'已取得 {total - left}/{total} 台版本，仍在等待 {left} 台回帧'
            f'（最长 {self._wait_min} 分钟）')
        elapsed = int(time.time() - self._started_at) if self._started_at else 0
        self.detail_label.setText(f'{self._summary_text()} · 已等 {elapsed}s')

    def _resend(self, due):
        gen = self._gen
        self._sending = True
        self._last_resend = time.time()
        self.detail_label.setText(
            f'等待中，重发 info 指令（{len(due)} 台）…')
        rows_snapshot = {did: dict(self._rows[did]) for did in due}
        wait_min = self._wait_min
        stop_ev = self._stop_event

        def work():
            results = []
            for i, did in enumerate(due):
                if stop_ev.is_set():
                    break
                row = rows_snapshot[did]
                relay, err = self._pick_channel(
                    did, row.get('is_relay', False), row.get('row'))
                ok = False
                msg = err or ''
                if relay is not None:
                    try:
                        cmd = version_command(did, row.get('is_relay', False),
                                              wait_min)
                        self.api.sendtodtucmd(relay['DeviceName'],
                                              relay['ProductKey'], cmd)
                        ok = True
                        msg = str(relay.get('deviceId', '') or '')
                    except Exception as e:
                        msg = str(e)
                results.append({'did': did, 'ok': ok, 'msg': msg})
                if i < len(due) - 1:
                    stop_ev.wait(1.2)
            return results

        def on_ok(results):
            self._sending = False
            if not self._alive or gen != self._gen or not self._running:
                return
            for x in results:
                r = self._rows.get(x['did'])
                if r and x.get('ok'):
                    r['attempts'] = r.get('attempts', 0) + 1
            self._render_table()
            n_ok = sum(1 for x in results if x.get('ok'))
            if n_ok:
                self.detail_label.setText(
                    f'已重发 {n_ok} 条 info 指令，继续等待回帧…')

        def on_err(m):
            self._sending = False
            if not self._alive or gen != self._gen:
                return
            self.detail_label.setText(f'重发失败：{m}')

        self.api.run_async(work, on_ok, on_err)

    def _timeout_pending(self):
        self._timer.stop()
        for did in list(self._pending):
            r = self._rows.get(did)
            if r and not r.get('version'):
                r['status'] = '超时未响应（设备可能离线/未到上报点）'
        self._pending.clear()
        self._render_table()
        self._finish(self._summary_text(f'等待超时（{self._wait_min} 分钟）'))

    def _stop(self):
        if not self._running:
            return
        self._gen += 1
        self._stop_event.set()
        self._timer.stop()
        for did in list(self._pending):
            r = self._rows.get(did)
            if r and not r.get('version'):
                r['status'] = '已停止等待（指令已下发，设备上报后仍会回帧）'
        self._pending.clear()
        self._render_table()
        self._finish(self._summary_text('已停止'))

    # ==================== 渲染 / 汇总 ====================

    def _set_controls(self, enabled):
        for w in (self.group_combo, self.scope_combo, self.refresh_dev_btn,
                  self.wait_edit, self.force_check,
                  self.read_btn, self.start_btn):
            w.setEnabled(enabled)
        self.stop_btn.setEnabled(not enabled)

    def _summary_text(self, prefix=''):
        total = len(self._order)
        has = sum(1 for d in self._order if self._rows[d].get('version'))
        cache_n = sum(1 for d in self._order
                      if self._rows[d].get('version')
                      and self._rows[d].get('source') == '缓存')
        fresh_n = sum(1 for d in self._order
                      if self._rows[d].get('version')
                      and self._rows[d].get('source') == '指令')
        parts = [f'目标 {total} 台', f'有版本 {has} 台',
                 f'缓存 {cache_n}', f'指令回帧 {fresh_n}']
        if self._pending:
            parts.append(f'等待 {len(self._pending)}')
        txt = ' · '.join(parts)
        if prefix:
            return f'{prefix}：{txt}'
        return txt

    def _update_progress(self):
        total = len(self._order)
        has = sum(1 for d in self._order if self._rows[d].get('version'))
        self.progress.setRange(0, max(1, total))
        self.progress.setValue(has)
        self.progress.setFormat(f'{has}/{total} 台已有版本')

    def _finish(self, text, error=False):
        self._running = False
        self._sending = False
        self._poll_busy = False
        self._timer.stop()
        self._set_controls(True)
        self._update_progress()
        self.status_label.setStyleSheet(
            'font-size:13px; font-weight:600; border:none;'
            + (' color:#e53935;' if error else ' color:#222;'))
        self.status_label.setText(text)
        self.detail_label.setText(self._summary_text())
        self.notify(text)

    def _render_table(self):
        try:
            self.table.setRowCount(len(self._order))
        except RuntimeError:
            return
        for i, did in enumerate(self._order):
            r = self._rows[did]
            label = did + (f" ({r['name']})" if r.get('name') else '')
            cnt = '' if r.get('count') is None else str(r['count'])
            items = [
                QTableWidgetItem(str(i + 1)),
                QTableWidgetItem(label),
                QTableWidgetItem(r.get('version') or '—'),
                QTableWidgetItem(r.get('source') or '—'),
                QTableWidgetItem(r.get('status') or ''),
                QTableWidgetItem(_fmt_time(r.get('time'))),
                QTableWidgetItem(cnt),
                QTableWidgetItem(r.get('lorastr') or '—'),
            ]
            for c, it in enumerate(items):
                if c == 7:
                    it.setTextAlignment(Qt.AlignmentFlag.AlignLeft
                                        | Qt.AlignmentFlag.AlignVCenter)
                else:
                    it.setTextAlignment(Qt.AlignmentFlag.AlignCenter)
                it.setForeground(QColor('#333333'))
            if r.get('source') == '指令':
                items[2].setForeground(QColor('#07C160'))
            elif r.get('source') == '缓存':
                items[2].setForeground(QColor('#1989fa'))
            if r.get('version'):
                items[2].setToolTip(
                    f"版本 {r['version']}"
                    + (f" · COUNT {r['count']}"
                       if r.get('count') is not None else '')
                    + f"\n{r.get('lorastr') or ''}")
            st = r.get('status') or ''
            if st.startswith('✓'):
                items[4].setForeground(QColor('#07C160'))
            elif '失败' in st or '超时' in st:
                items[4].setForeground(QColor('#e53935'))
            elif (st.startswith('已下发') or st.startswith('等待')
                  or st.startswith('准备')):
                items[4].setForeground(QColor('#ff9800'))
            for c, it in enumerate(items):
                self.table.setItem(i, c, it)
        self.table.resizeColumnsToContents()
        self.table.horizontalHeader().setSectionResizeMode(
            7, QHeaderView.ResizeMode.Stretch)

    def closeEvent(self, ev):
        self._alive = False
        self._gen += 1
        self._stop_event.set()
        self._timer.stop()
        super().closeEvent(ev)
