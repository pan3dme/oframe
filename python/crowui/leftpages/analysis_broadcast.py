# -*- coding: utf-8 -*-
"""群发指令技能：给定位器 分时间隔逐条下发 DTU 指令（中继默认排除）

- 设备数据来自 WxApi 设备缓存：getDeviceTaleAll 拿到设备后已缓存一份并分类
  （定位器 = 无阿里云三元组；中继 = 有 ProductKey+DeviceName）
- 中继目标用自身三元组直发；定位器经"下发通道"中继转发（msg.deviceId 指定目标）
- 指令内容每行一条，全部依次发给每个目标；下发通道可选"全量下发"
  （每条指令经所有中继各转发一份）
- 收到云端回调即发下一条、间隔(秒)作为条间最小间隔（默认 1 秒）
- 指令生成对标单台发送页 cmd_page：快捷指令只填文本框不自动发送、time 注入、
  tm>60 自动调整为 60、非 JSON 文本按 {text: ...} 包装
"""

import json
import time

from PyQt6.QtCore import Qt, QTimer
from PyQt6.QtWidgets import (QDialog, QVBoxLayout, QHBoxLayout, QLabel,
                             QFrame, QComboBox, QPushButton, QPlainTextEdit,
                             QLineEdit, QListWidget, QListWidgetItem,
                             QProgressBar, QGridLayout, QWidget)

from crowui import theme

_UPGPS_CYCLE = [0, 1, 10, 59]          # 上报GPS循环取值（对标 cmd_page）
_READINFO_CYCLE = ['0', '1', '2']      # 获取信息循环取值

_SCOPE_ALL, _SCOPE_LOC, _SCOPE_REL = 'all', 'locator', 'relay'
_CH_ALL = '__ALL_RELAYS__'   # 下发通道：全量下发（所有中继各转发一份）


def _device_sort_key(s):
    """设备名自然排序：v3-8 排在 v3-15 前（同 analysis_page 的规则）"""
    import re
    return tuple((1, int(p)) if p.isdigit() else (0, p)
                 for p in re.split(r'(\d+)', str(s)))


class BroadcastDialog(QDialog):
    """群发指令独立窗口"""

    def __init__(self, api, notify=None, parent=None):
        super().__init__(parent)
        self.api = api
        self.notify = notify or (lambda msg: print('[群发指令]', msg))
        self.setWindowTitle('分析技能 · 群发指令')
        self.setMinimumSize(640, 620)
        # 发送状态
        self._rows = []          # [{'deviceId','relay','item','sent'}]
        self._tasks = []         # 发送任务队列：每台设备 × 每行指令一条任务
        self._idx = 0
        self._ok = 0
        self._fail = 0
        self._running = False
        self._last_send_ts = 0.0    # 上一条任务发起时刻（条间最小间隔）
        # 快捷指令状态机（对标 cmd_page）
        self._upgps_idx = 0
        self._readinfo_idx = -1
        self._sendmode_val = 0
        self._searchtime_val = 1
        self._relayreboot_val = 0
        self._setup_ui()
        self._load_devices()

    # ==================== UI ====================

    def _setup_ui(self):
        lay = QVBoxLayout(self)
        lay.setContentsMargins(18, 16, 18, 14)
        lay.setSpacing(8)

        title = QLabel('📢 群发指令')
        title.setStyleSheet('font-size:15px; font-weight:600; color:#333;')
        lay.addWidget(title)
        tip = QLabel('给多台设备分时间隔下发 DTU 指令：**默认只群发定位器，'
                     '中继不参与发送**（中继只是转发通道）；需要给中继发指令时，'
                     '在发送范围里显式选"全部设备（含中继）"或"仅中继"。'
                     '指令内容可填**多行（每行一条）**：点"开始群发"即把每一行'
                     '依次发给每台设备，收到云端回调立即发下一条，间隔(秒)为'
                     '条间最小间隔。下发通道选"全量下发"时，每条指令会经全部'
                     '中继各转发一份（覆盖不同区域）。设备数据来自设备列表缓存'
                     '（设备页/DTU指令页拉取后已自动缓存并分类）。')
        tip.setStyleSheet('color:#888; font-size:11px;')
        tip.setWordWrap(True)
        lay.addWidget(tip)

        line = QFrame()
        line.setFrameShape(QFrame.Shape.HLine)
        line.setStyleSheet('color:#eee;')
        lay.addWidget(line)

        # ---- 设备数据 + 刷新 ----
        row0 = QHBoxLayout()
        row0.setSpacing(8)
        self.info_label = QLabel('设备数据加载中…')
        self.info_label.setStyleSheet('color:#555; font-size:12px;')
        row0.addWidget(self.info_label, stretch=1)
        dev_refresh = QPushButton('↻ 刷新设备')
        dev_refresh.setFixedHeight(28)
        dev_refresh.setCursor(Qt.CursorShape.PointingHandCursor)
        dev_refresh.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        dev_refresh.clicked.connect(self._load_devices)
        row0.addWidget(dev_refresh)
        close_btn = QPushButton('✕ 关闭')
        close_btn.setFixedHeight(28)
        close_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        close_btn.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        close_btn.clicked.connect(self.close)
        row0.addWidget(close_btn)
        lay.addLayout(row0)

        # ---- 范围 / 下发通道 ----
        row1 = QHBoxLayout()
        row1.setSpacing(8)
        row1.addWidget(QLabel('发送范围:'))
        self.scope_combo = QComboBox()
        for label, v in (('仅定位器（默认，排除中继）', _SCOPE_LOC),
                         ('全部设备（含中继）', _SCOPE_ALL),
                         ('仅中继', _SCOPE_REL)):
            self.scope_combo.addItem(label, v)
        self.scope_combo.setFixedHeight(28)
        self.scope_combo.currentIndexChanged.connect(self._rebuild_targets)
        row1.addWidget(self.scope_combo)
        row1.addSpacing(6)
        row1.addWidget(QLabel('下发通道:'))
        self.relay_combo = QComboBox()
        self.relay_combo.setFixedHeight(28)
        self.relay_combo.setMinimumWidth(150)
        row1.addWidget(self.relay_combo, stretch=1)
        lay.addLayout(row1)

        # ---- 指令内容 / time / 间隔 ----
        row2 = QHBoxLayout()
        row2.setSpacing(8)
        col_cmd = QVBoxLayout()
        col_cmd.setSpacing(4)
        col_cmd.addWidget(QLabel('指令内容:'))
        self.cmd_edit = QPlainTextEdit()
        self.cmd_edit.setPlaceholderText('输入指令JSON或文本...')
        self.cmd_edit.setFixedHeight(72)
        col_cmd.addWidget(self.cmd_edit)
        row2.addLayout(col_cmd, stretch=1)
        col_opt = QVBoxLayout()
        col_opt.setSpacing(4)
        col_opt.addWidget(QLabel('time参数:'))
        self.time_edit = QLineEdit('0')
        self.time_edit.setFixedHeight(28)
        col_opt.addWidget(self.time_edit)
        col_opt.addSpacing(6)
        col_opt.addWidget(QLabel('最小间隔(秒):'))
        self.interval_edit = QLineEdit('1')
        self.interval_edit.setFixedHeight(28)
        col_opt.addWidget(self.interval_edit)
        row2.addLayout(col_opt)
        lay.addLayout(row2)

        # ---- 快捷指令（对标 cmd_page，只填文本框不发送）----
        quick_row = QHBoxLayout()
        quick_row.setSpacing(6)
        quick_row.addWidget(QLabel('快捷指令:'))
        lay.addLayout(quick_row)
        grid_holder = QWidget()
        grid = QGridLayout(grid_holder)
        grid.setContentsMargins(0, 0, 0, 0)
        grid.setSpacing(6)
        self.quick_btns = {}
        defs = [
            ('📍 上报GPS', 'upgps', self._quick_upgps),
            (f'📶 上报模式({self._sendmode_val})', 'sendmode',
             self._quick_sendmode),
            ('📍 位置跟踪', 'b', self._quick_b),
            ('ℹ️ 获取信息', 'readinfo', self._quick_readinfo),
            (f'🔁 设备重启({self._relayreboot_val})', 'relayreboot',
             self._quick_relay_reboot),
            ('📡 发射功率', 'txpower', self._quick_txpower),
            ('🧪 GPS测试', 'test_gps', self._quick_test_gps),
            (f'🔍 搜星时间({self._searchtime_val})', 'searchtime',
             self._quick_searchtime),
            ('🔢 设备数量', 'devicecount', self._quick_devicecount),
            ('📈 接收成功率', 'rxstat', self._quick_rxstat),
        ]
        self._quick_defs = defs
        for i, (label, key, fn) in enumerate(defs):
            b = QPushButton(label)
            b.setFixedHeight(26)
            b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.setStyleSheet(
                'QPushButton { background:#f5f5f5; color:#666666;'
                'border:1px solid #e0e0e0; border-radius:5px;'
                'font-size:11px; padding:0 8px; }'
                'QPushButton:hover { border-color:#07C160; color:#07C160; }')
            b.clicked.connect(fn)
            self.quick_btns[key] = b
            grid.addWidget(b, i // 5, i % 5)
        for col in range(5):
            grid.setColumnStretch(col, 1)
        lay.addWidget(grid_holder)

        # ---- 目标列表 ----
        self.target_list = QListWidget()
        self.target_list.setFixedHeight(160)
        self.target_list.setStyleSheet(
            'QListWidget { background:#FAFAFA; border:1px solid #eee;'
            'border-radius:6px; font-size:12px; }')
        lay.addWidget(self.target_list, stretch=1)

        self.progress = QProgressBar()
        self.progress.setRange(0, 1)
        self.progress.setValue(0)
        self.progress.setFormat('%v / %m')
        self.progress.setFixedHeight(16)
        self.progress.setStyleSheet(
            'QProgressBar { border:1px solid #e0e0e0; border-radius:8px;'
            'background:#f5f5f5; text-align:center; font-size:10px; color:#666; }'
            'QProgressBar::chunk { background:#07C160; border-radius:7px; }')
        lay.addWidget(self.progress)

        self.stat_label = QLabel('待发送 0 条 · 成功 0 · 失败 0')
        self.stat_label.setStyleSheet('color:#555; font-size:12px;')
        lay.addWidget(self.stat_label)

        # ---- 发送 / 停止 ----
        btn_row = QHBoxLayout()
        btn_row.addStretch()
        self.send_btn = QPushButton('开始群发')
        self.send_btn.setFixedHeight(34)
        self.send_btn.setMinimumWidth(120)
        self.send_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.send_btn.setStyleSheet(theme.COMPACT_GREEN_BUTTON_QSS)
        self.send_btn.clicked.connect(self._start)
        btn_row.addWidget(self.send_btn)
        self.stop_btn = QPushButton('停止')
        self.stop_btn.setFixedHeight(34)
        self.stop_btn.setMinimumWidth(80)
        self.stop_btn.setEnabled(False)
        self.stop_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.stop_btn.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        self.stop_btn.clicked.connect(self._stop)
        btn_row.addWidget(self.stop_btn)
        btn_row.addStretch()
        lay.addLayout(btn_row)

    # ==================== 设备数据 ====================

    def _load_devices(self):
        def work():
            devices = self.api.getDeviceList()   # 成功后已写入缓存
            return {'devices': devices,
                    'saved_at': self.api.cached_saved_at()}

        def on_ok(data):
            self._devices = list(data['devices'])
            self._saved_at = data['saved_at']
            self._fill_relay_combo()
            self._rebuild_targets()

        def on_err(m):
            self.notify(f'获取设备列表失败: {m}')
            self.info_label.setText(f'设备数据获取失败：{m}')

        self.api.run_async(work, on_ok, on_err)

    def _fill_relay_combo(self):
        relays = [d for d in self._devices if self.api.is_relay_row(d)]
        cur = self.relay_combo.currentData()
        self.relay_combo.blockSignals(True)
        self.relay_combo.clear()
        self.relay_combo.addItem('自动（取第一台中继）', None)
        self.relay_combo.addItem(f'全量下发（所有 {len(relays)} 台中继）',
                                 _CH_ALL)
        for d in relays:
            name = d.get('rename') or ''
            label = d['deviceId'] + (f' ({name})' if name else '')
            self.relay_combo.addItem(label, d)
        if cur is not None:
            idx = self.relay_combo.findData(cur)
            if idx >= 0:
                self.relay_combo.setCurrentIndex(idx)
        self.relay_combo.blockSignals(False)
        self.relay_combo.setVisible(bool(relays))

    def _rebuild_targets(self):
        """按范围重建目标列表（发送中禁止改动）"""
        if self._running:
            return
        devices = getattr(self, '_devices', [])
        scope = self.scope_combo.currentData()
        rows = [d for d in devices
                if scope == _SCOPE_ALL
                or (scope == _SCOPE_REL) == self.api.is_relay_row(d)]
        n_rel = sum(1 for d in devices if self.api.is_relay_row(d))
        saved = f' · 缓存于 {self._saved_at}' if self._saved_at else ''
        warn = f' ⚠ 本次含 {n_rel} 台中继' if scope != _SCOPE_LOC else ''
        self.info_label.setText(
            f'设备数据：{len(devices)} 台（定位器 {len(devices) - n_rel} · '
            f'中继 {n_rel}）{saved}{warn}')
        self.target_list.clear()
        self._rows = []
        for d in sorted(rows, key=lambda x: _device_sort_key(
                str(x.get('deviceId', '')))):
            did = str(d.get('deviceId', ''))
            name = str(d.get('rename', '') or '')
            text = did + (f' ({name})' if name else '')
            item = QListWidgetItem(f'· {text}  待发送')
            self.target_list.addItem(item)
            self._rows.append({'deviceId': did, 'row': d,
                               'item': item, 'sent': None})
        self.progress.setRange(0, max(1, len(self._rows)))
        self.progress.setValue(0)
        self._tasks = []        # 目标变了，旧任务队列作废
        self._idx = 0
        self._ok = 0
        self._fail = 0
        self._update_stat()

    # ==================== 快捷指令（对标 cmd_page） ====================

    def _fill_cmd(self, cmd_dict, key=None):
        payload = dict(cmd_dict)
        payload['time'] = self._time_value()
        self.cmd_edit.setPlainText(json.dumps(payload, ensure_ascii=False))
        for k, b in self.quick_btns.items():
            b.setStyleSheet(
                'QPushButton { background:#e3f2fd; color:#1989fa;'
                'border:1px solid #1989fa; border-radius:5px;'
                'font-size:11px; padding:0 8px; font-weight:600; }'
                if k == key else
                'QPushButton { background:#f5f5f5; color:#666666;'
                'border:1px solid #e0e0e0; border-radius:5px;'
                'font-size:11px; padding:0 8px; }'
                'QPushButton:hover { border-color:#07C160; color:#07C160; }')

    def _time_value(self):
        try:
            return int(self.time_edit.text().strip() or 0)
        except ValueError:
            return 0

    def _quick_upgps(self):
        val = _UPGPS_CYCLE[self._upgps_idx % len(_UPGPS_CYCLE)]
        self._upgps_idx += 1
        self._fill_cmd({'cmd': 'upgps', 'value': val}, 'upgps')

    def _quick_sendmode(self):
        self._sendmode_val = 1 if self._sendmode_val == 0 else 0
        self.quick_btns['sendmode'].setText(
            f'📶 上报模式({self._sendmode_val})')
        self._fill_cmd({'cmd': 'sendmode', 'value': self._sendmode_val},
                       'sendmode')

    def _quick_b(self):
        self._fill_cmd({'cmd': 'B', 'value': '30,5'}, 'b')

    def _quick_readinfo(self):
        self._readinfo_idx += 1
        val = _READINFO_CYCLE[self._readinfo_idx % len(_READINFO_CYCLE)]
        self._fill_cmd({'cmd': 'readinfo', 'value': val}, 'readinfo')

    def _quick_relay_reboot(self):
        val = self._relayreboot_val
        self._relayreboot_val = 1 if val == 0 else 0
        self.quick_btns['relayreboot'].setText(
            f'🔁 设备重启({self._relayreboot_val})')
        self._fill_cmd({'cmd': 'relayreboot', 'value': val}, 'relayreboot')

    def _quick_txpower(self):
        self._fill_cmd({'cmd': 'txpower', 'value': 16}, 'txpower')

    def _quick_test_gps(self):
        self._fill_cmd({'cmd': 'test_gps', 'value': 1}, 'test_gps')

    def _quick_searchtime(self):
        val = self._searchtime_val
        self._searchtime_val = 1 if val >= 10 else val + 1
        self.quick_btns['searchtime'].setText(
            f'🔍 搜星时间({self._searchtime_val})')
        self._fill_cmd({'cmd': 'searchtime', 'value': val}, 'searchtime')

    def _quick_devicecount(self):
        self._fill_cmd({'cmd': 'devicecount', 'value': '15'}, 'devicecount')

    def _quick_rxstat(self):
        self._fill_cmd({'cmd': 'rxstat', 'value': '0'}, 'rxstat')

    # ==================== 发送引擎 ====================

    def _update_stat(self):
        total = len(self._tasks)
        done = min(self._idx, total)
        self.stat_label.setText(
            f'待发送 {total - done} 条 · 成功 {self._ok} · 失败 {self._fail}')
        self.progress.setRange(0, max(1, total))
        self.progress.setValue(done)

    def _mark_item(self, row, text):
        did = row['deviceId']
        name = str(row['row'].get('rename', '') or '')
        label = did + (f' ({name})' if name else '')
        row['item'].setText(f'{text} {label}')

    def _fix_tm(self, cmd_text):
        """单条指令的 tm 超限调整（对标单台发送）"""
        try:
            obj = json.loads(cmd_text)
            if isinstance(obj, dict) and obj.get('tm') is not None:
                if float(obj['tm']) > 60:
                    obj['tm'] = 60
                    return json.dumps(obj, ensure_ascii=False)
        except (ValueError, TypeError):
            pass
        return cmd_text

    def _start(self):
        if self._running:
            return
        cmd_text = self.cmd_edit.toPlainText().strip()
        if not cmd_text:
            self.notify('请先填写指令内容（可点快捷指令生成）')
            return
        try:
            interval = max(0.0, float(self.interval_edit.text() or 1))
        except ValueError:
            interval = 1.0
        # 每行一条指令，全部依次发给每个目标（空行/# 注释行过滤）
        lines = [l.strip() for l in cmd_text.splitlines()]
        lines = [l for l in lines if l and not l.startswith('#')]
        if not lines:
            self.notify('指令内容为空（每行一条指令）')
            return
        lines = [self._fix_tm(c) for c in lines]
        # 下发通道：自动=第一台中继 / 指定一台 / 全量下发=所有中继各转发一份
        relays_all = [d for d in self._devices
                      if self.api.is_relay_row(d)]
        sel = self.relay_combo.currentData()
        if sel == _CH_ALL:
            channels = relays_all
        elif sel is not None:
            channels = [sel]
        else:
            channels = relays_all[:1]       # 自动（取第一台中继）
        if not channels:
            self.notify('没有可用中继做下发通道（当前设备列表无中继）')
            return
        targets = []
        for r in self._rows:
            if self.api.is_relay_row(r['row']):
                # 中继自身有密钥，直发一条即可
                targets.append({'deviceId': r['deviceId'], 'relay': r['row']})
            else:
                # 定位器：每条指令经每一台选定中继各转发一份
                targets.extend({'deviceId': r['deviceId'], 'relay': ch}
                               for ch in channels)
        if not targets:
            self.notify('没有可发送的设备（检查设备缓存与发送范围）')
            return
        # 任务队列：设备外层、指令内层（每台设备先发完自己的全部行）
        self._tasks = [{'deviceId': t['deviceId'], 'relay': t['relay'],
                        'cmd': c, 'seq': seq, 'total': len(lines)}
                       for t in targets
                       for seq, c in enumerate(lines, 1)]
        self._interval_ms = int(interval * 1000)
        self._idx = 0
        self._ok = 0
        self._fail = 0
        self._running = True
        self.send_btn.setEnabled(False)
        self.stop_btn.setEnabled(True)
        self.scope_combo.setEnabled(False)
        self.relay_combo.setEnabled(False)
        self._update_stat()
        n_targets = len(self._tasks) // len(lines)   # 设备×通道 的发送目标数
        ch_note = f'，通道 {len(channels)} 台中继' if len(channels) > 1 else ''
        self.notify(f'开始群发：{n_targets} 个目标（设备×通道） × '
                    f'{len(lines)} 条指令 = {len(self._tasks)} 条，'
                    f'最小间隔 {interval:g} 秒{ch_note}')
        self._send_next()

    def _send_next(self):
        if not self._running:
            return
        if self._idx >= len(self._tasks):
            self._finish(True)
            return
        t = self._tasks[self._idx]
        row = next(r for r in self._rows if r['deviceId'] == t['deviceId'])
        dev_total = sum(1 for x in self._tasks
                        if x['deviceId'] == t['deviceId'])
        dev_done = sum(1 for x in self._tasks[:self._idx + 1]
                       if x['deviceId'] == t['deviceId'])
        self._mark_item(row, f'⏳ {dev_done + 1}/{dev_total}'
                        if dev_total > 1 else '⏳')
        cmd_text = t['cmd']
        relay = t['relay']
        self._last_send_ts = time.time()

        def work():
            try:
                payload = json.loads(cmd_text)
            except (ValueError, TypeError):
                payload = None
            if not isinstance(payload, dict):
                payload = {'text': cmd_text}
            payload['deviceId'] = t['deviceId']
            if 'time' not in payload:
                payload['time'] = self._time_value()
            self.api.sendtodtucmd(relay['DeviceName'], relay['ProductKey'],
                                  payload)
            return relay

        self.api.run_async(
            work,
            on_ok=lambda r: self._one_done(True,
                                           f'经 {r.get("deviceId", "")} 下发'),
            on_err=lambda m: self._one_done(False, m))

    def _one_done(self, ok, msg):
        if not self._running:
            return
        t = self._tasks[self._idx]
        row = next(r for r in self._rows if r['deviceId'] == t['deviceId'])
        row['sent'] = ok
        icon = '✓' if ok else '✗'
        dev_total = sum(1 for x in self._tasks
                        if x['deviceId'] == t['deviceId'])
        if dev_total > 1:
            dev_done = sum(1 for x in self._tasks[:self._idx + 1]
                           if x['deviceId'] == t['deviceId'])
            self._mark_item(row, f'{icon} {dev_done}/{dev_total}')
        else:
            self._mark_item(row, icon)
        self._ok += ok
        self._fail += 0 if ok else 1
        seq_note = f" ({t['seq']}/{t['total']})" if t['total'] > 1 else ''
        self.notify(f'{icon} {t["deviceId"]}{seq_note} {msg}')
        self._idx += 1
        self._update_stat()
        # 回调到了即发下一条；"最小间隔"只补足回调过快时的剩余时间
        elapsed_ms = int((time.time() - self._last_send_ts) * 1000)
        QTimer.singleShot(max(0, self._interval_ms - elapsed_ms),
                          self._send_next)

    def _finish(self, completed):
        self._running = False
        self.send_btn.setEnabled(True)
        self.stop_btn.setEnabled(False)
        self.scope_combo.setEnabled(True)
        self.relay_combo.setEnabled(True)
        self.notify('群发完成：成功 %d · 失败 %d' % (self._ok, self._fail)
                    if completed else '群发已停止')

    def _stop(self):
        self._running = False
        self._finish(False)

    def closeEvent(self, ev):
        self._running = False
        super().closeEvent(ev)
