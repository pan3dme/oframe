# -*- coding: utf-8 -*-
"""指令响应查询技能：按时间段查询各设备是否上报过某类 type=8 帧

- type=8 子类型对标 STM32_ONLY_SEND V2.25 固件：INFO/DRIFT/RSSI/MAPCT(旧 COORD)/
  UID/SRCH/txrx/errstat/extendtime/DAYTM/TXTO/RST/ack/test
  （标识符在 lorastr 第3段，旧格式归 info/rst）
- 时间范围用起止两个时间选择器（分钟粒度显示，配合快捷"最近1/24小时"）
- 数据源 = 本地 devicelog001.db（ots_sync.type8_records，纯本地查询）：
  多中继重复上云去重、剔脏时间/脏设备ID
- 结果 = 组内每台设备一行：有无该类响应 / 条数 / 最近上报时间 / 内容摘要，
  配合"群发指令"技能使用：群发后核对哪些设备真的执行了
"""

import re

from PyQt6.QtCore import QDateTime, Qt
from PyQt6.QtGui import QColor
from PyQt6.QtWidgets import (QDialog, QVBoxLayout, QHBoxLayout, QLabel,
                             QFrame, QComboBox, QPushButton, QDateTimeEdit,
                             QTableWidget, QTableWidgetItem,
                             QHeaderView, QAbstractItemView)

from crowui import theme
from crowui.ots_sync import (DeviceLogSyncer, GROUP_SETTING_KEY,
                             load_ui_setting, save_ui_setting)


def _device_sort_key(s):
    """设备名自然排序：v3-8 排在 v3-15 前（同 analysis_page 的规则）"""
    return tuple((1, int(p)) if p.isdigit() else (0, p)
                 for p in re.split(r'(\d+)', str(s)))


def _type8_summary(rec):
    """type=8 帧的关键字段摘要（对标固件各帧格式）"""
    segs = str(rec['lorastr']).split('|')
    kind = rec['kind']

    def seg(i):
        return segs[i].strip() if len(segs) > i else ''

    if kind == 'txrx':
        pair = seg(4) if ',' in seg(4) else seg(3)
        win, _, ok = pair.partition(',')
        return f'窗口={win or "?"} 成功={ok or "?"}'
    if kind == 'errstat':
        pair = seg(4) if ',' in seg(4) else seg(3)
        crc, _, fail = pair.partition(',')
        return f'CRC错={crc or "?"} 发送失败={fail or "?"}'
    if kind == 'daytm':
        return f'当天搜星={seg(3) or "?"}'
    if kind == 'extendtime':
        v = seg(3)
        return f'延长={v}分钟' if v else '?'
    if kind == 'txto':
        tmo, _, uplink = seg(3).partition(',')
        return f'超时={tmo or "?"}ms 上行#{uplink or "?"}'
    if kind == 'ack':
        cmd, val = seg(2), seg(3)
        return f'{cmd}={val}' if cmd else '?'
    if kind in ('rssi', 'drift', 'coord', 'uid', 'srch'):
        return seg(3) or '?'
    if kind == 'rst':
        for s in segs[2:]:               # rst:IWDG 在 segs[2]（旧/新格式同）
            s = s.strip()
            if s.lower().startswith('rst:'):
                return s
        return '?'
    if kind == 'test':
        return f'功率={seg(3) or "?"}'
    # info：V2.25 8|dev|INFO|30T|433HZ|16dbm|V2.25|cnt|
    # / 旧 8|dev|15T|16dbm|V1.4|cnt|
    groups = freq = power = version = ''
    for s in segs[2:]:
        s = s.strip()
        if not groups and re.match(r'^\d{1,3}T$', s):
            groups = s
        elif not freq and re.match(r'^\d{3}HZ$', s, re.I):
            freq = s
        elif not power and s.lower().endswith('dbm'):
            power = s
        elif not version and re.match(r'^[Vv]\d', s):
            version = s
    return ' '.join(p for p in (groups, freq, power, version) if p) or '?'


class Type8Dialog(QDialog):
    """指令响应查询独立窗口：起止时间 + 类型/设备组 → 各设备有无该类响应"""

    def __init__(self, api, notify=None, parent=None):
        super().__init__(parent)
        self.api = api
        self.notify = notify or (lambda msg: print('[指令响应]', msg))
        self._syncer = DeviceLogSyncer(api)
        self._gen = 0                   # 异步结果过期丢弃
        self.setWindowTitle('分析技能 · 指令响应查询')
        self.setMinimumSize(760, 560)
        self._setup_ui()
        self._fill_groups()
        # 与数据分析主页共用设备组偏好：上次选过的组本次直接恢复
        saved = load_ui_setting(GROUP_SETTING_KEY)
        if saved is not None:
            idx = self.group_combo.findData(saved)
            if idx >= 0:
                self.group_combo.blockSignals(True)
                self.group_combo.setCurrentIndex(idx)
                self.group_combo.blockSignals(False)
        self._analyze()

    # ==================== UI ====================

    def _setup_ui(self):
        lay = QVBoxLayout(self)
        lay.setContentsMargins(18, 16, 18, 14)
        lay.setSpacing(8)

        title = QLabel('🧾 指令响应查询（type=8）')
        title.setStyleSheet('font-size:15px; font-weight:600; color:#333;')
        lay.addWidget(title)
        tip = QLabel('查询时间段内各设备是否上报过某一类 type=8 帧'
                     '（指令响应帧，对标 ONLY_SEND V2.25 固件子类型：'
                     'INFO/DRIFT/RSSI/MAPCT/UID/SRCH/txrx/errstat/DAYTM/'
                     'extendtime/TXTO/RST/ack/test）。'
                     '同一帧被多个中继重复上云的已按内容去重。'
                     '配合"群发指令"技能：群发后核对哪些设备真的执行了。'
                     '纯本地查询。')
        tip.setStyleSheet('color:#888; font-size:11px;')
        tip.setWordWrap(True)
        lay.addWidget(tip)

        line = QFrame()
        line.setFrameShape(QFrame.Shape.HLine)
        line.setStyleSheet('color:#eee;')
        lay.addWidget(line)

        # ---- 设备组 / 类型 / 刷新 / 关闭 ----
        row = QHBoxLayout()
        row.setSpacing(8)
        row.addWidget(QLabel('设备组:'))
        self.group_combo = QComboBox()
        self.group_combo.setFixedHeight(28)
        self.group_combo.currentIndexChanged.connect(self._analyze)
        self.group_combo.currentIndexChanged.connect(self._on_group_changed)
        row.addWidget(self.group_combo)
        row.addSpacing(4)
        row.addWidget(QLabel('帧类型:'))
        self.kind_combo = QComboBox()
        self.kind_combo.setFixedHeight(28)
        self.kind_combo.addItem('全部类型', None)
        for key, (name, src) in DeviceLogSyncer.TYPE8_KINDS.items():
            self.kind_combo.addItem(f'{key} {name}', key)
        self.kind_combo.currentIndexChanged.connect(self._analyze)
        row.addWidget(self.kind_combo)
        row.addStretch()
        refresh = QPushButton('↻ 刷新')
        refresh.setFixedHeight(28)
        refresh.setCursor(Qt.CursorShape.PointingHandCursor)
        refresh.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        refresh.clicked.connect(self._refresh_groups)
        row.addWidget(refresh)
        close = QPushButton('✕ 关闭')
        close.setFixedHeight(28)
        close.setCursor(Qt.CursorShape.PointingHandCursor)
        close.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        close.clicked.connect(self.close)
        row.addWidget(close)
        lay.addLayout(row)

        # ---- 起止时间选择器 + 快捷区间 ----
        now = QDateTime.currentDateTime()
        trow = QHBoxLayout()
        trow.setSpacing(8)
        trow.addWidget(QLabel('开始:'))
        self.start_edit = self._make_time_edit(now.addSecs(-24 * 3600))
        trow.addWidget(self.start_edit)
        trow.addWidget(QLabel('结束:'))
        self.end_edit = self._make_time_edit(now)
        trow.addWidget(self.end_edit)
        for label, hours in (('最近1小时', 1), ('最近24小时', 24),
                             ('最近7天', 24 * 7)):
            b = QPushButton(label)
            b.setFixedHeight(28)
            b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
            b.clicked.connect(lambda _, h=hours: self._set_range(h))
            trow.addWidget(b)
        trow.addStretch()
        lay.addLayout(trow)
        self.start_edit.dateTimeChanged.connect(self._analyze)
        self.end_edit.dateTimeChanged.connect(self._analyze)

        # ---- 摘要 ----
        card = QFrame()
        card.setAttribute(Qt.WidgetAttribute.WA_StyledBackground, True)
        card.setStyleSheet('background:#F7FBF8; border:1px solid #dcefe2;'
                           'border-radius:8px;')
        cv = QVBoxLayout(card)
        cv.setContentsMargins(14, 10, 14, 10)
        cv.setSpacing(4)
        self.status_label = QLabel('-')
        self.status_label.setStyleSheet('font-size:13px; font-weight:600;'
                                        'color:#222; border:none;')
        self.status_label.setWordWrap(True)
        cv.addWidget(self.status_label)
        self.detail_label = QLabel('')
        self.detail_label.setWordWrap(True)
        self.detail_label.setStyleSheet('color:#555; font-size:11px;'
                                        'border:none;')
        cv.addWidget(self.detail_label)
        lay.addWidget(card)

        # ---- 明细表 ----
        self.table = QTableWidget(0, 6)
        self.table.setHorizontalHeaderLabels(
            ['#', '设备', '结果', '条数', '最近上报', '内容摘要'])
        self.table.verticalHeader().setVisible(False)
        self.table.setEditTriggers(QAbstractItemView.EditTrigger.NoEditTriggers)
        self.table.setSelectionBehavior(
            QAbstractItemView.SelectionBehavior.SelectRows)
        self.table.setAlternatingRowColors(True)
        hh = self.table.horizontalHeader()
        hh.setSectionResizeMode(QHeaderView.ResizeMode.ResizeToContents)
        hh.setSectionResizeMode(5, QHeaderView.ResizeMode.Stretch)
        lay.addWidget(self.table, stretch=1)

    def _make_time_edit(self, dt=None):
        e = QDateTimeEdit()
        e.setDisplayFormat('yyyy-MM-dd HH:mm')
        e.setCalendarPopup(True)
        e.setFixedHeight(28)
        e.setDateTime(dt or QDateTime.currentDateTime())
        return e

    def _set_range(self, hours):
        now = QDateTime.currentDateTime()
        self.start_edit.blockSignals(True)
        self.end_edit.blockSignals(True)
        self.start_edit.setDateTime(now.addSecs(-hours * 3600))
        self.end_edit.setDateTime(now)
        self.start_edit.blockSignals(False)
        self.end_edit.blockSignals(False)
        self._analyze()

    # ==================== 数据 ====================

    def _fill_groups(self):
        cur = self.group_combo.currentData()
        self.group_combo.blockSignals(True)
        self.group_combo.clear()
        self.group_combo.addItem('全部', None)
        for g in self._syncer.device_groups():
            self.group_combo.addItem(g, g)
        if cur is not None:
            idx = self.group_combo.findData(cur)
            if idx >= 0:
                self.group_combo.setCurrentIndex(idx)
        self.group_combo.blockSignals(False)

    def _on_group_changed(self, *_):
        """用户切换设备组：写入本地偏好（与数据分析主页共用）"""
        save_ui_setting(GROUP_SETTING_KEY, self.group_combo.currentData())

    def _refresh_groups(self):
        self._syncer._valid_ids = None    # 重新自学习合法设备集
        self._fill_groups()
        self._analyze()

    def _analyze(self, *_):
        self._gen += 1
        gen = self._gen
        start = self.start_edit.dateTime().toSecsSinceEpoch()
        end = self.end_edit.dateTime().toSecsSinceEpoch()
        group = self.group_combo.currentData()
        kind = self.kind_combo.currentData()
        syncer = self._syncer

        def work():
            recs = syncer.type8_records(start, end, group=group)
            devs = sorted((str(d) for d in syncer.canonical_devices()
                           if not group or syncer.device_group_of(d) == group),
                          key=_device_sort_key)
            return recs, devs

        def on_ok(data):
            if gen != self._gen:
                return                    # 结果过期：用户又改了条件
            recs, devs = data
            if kind is not None:
                recs = [r for r in recs if r['kind'] == kind]
            self._apply(recs, devs)

        def on_err(m):
            if gen != self._gen:
                return
            self.notify(f'查询失败: {m}')
            self.status_label.setText(f'查询失败：{m}')

        self.api.run_async(work, on_ok, on_err)

    def _rename_map(self):
        """deviceId → 别名（来自设备列表缓存；无缓存时只显示ID）"""
        try:
            return {str(d.get('deviceId', '')): str(d.get('rename', '') or '')
                    for d in self.api.cached_devices()}
        except Exception:
            return {}

    def _apply(self, recs, devs):
        renames = self._rename_map()
        by_dev = {}
        for r in recs:
            by_dev.setdefault(r['device'], []).append(r)

        # ---- 表 ----
        rows = list(devs) + [d for d in by_dev if d not in devs]
        rows.sort(key=_device_sort_key)
        self.table.setRowCount(len(rows))
        no_reply = []
        for i, did in enumerate(rows):
            hits = by_dev.get(did, [])
            name = renames.get(did, '')
            label = did + (f' ({name})' if name else '')
            items = [
                QTableWidgetItem(str(i + 1)),
                QTableWidgetItem(label),
                QTableWidgetItem('✓ 有' if hits else '✗ 无'),
                QTableWidgetItem(str(len(hits)) if hits else '-'),
                QTableWidgetItem(hits[-1]['time'] if hits else '-'),
                QTableWidgetItem(_type8_summary(hits[-1])
                                 if hits else '-'),
            ]
            color = QColor('#07C160') if hits else QColor('#F56C6C')
            items[2].setForeground(color)
            self.table.setItem(i, 0, items[0])
            self.table.setItem(i, 1, items[1])
            self.table.setItem(i, 2, items[2])
            self.table.setItem(i, 3, items[3])
            self.table.setItem(i, 4, items[4])
            self.table.setItem(i, 5, items[5])
            if not hits:
                no_reply.append(label)
        # 最近上报列按时间正序展示（rows 已按条数各自排序，hits[-1] 即最新）

        # ---- 汇总 ----
        kind_text = self.kind_combo.currentText()
        if not rows:
            self.status_label.setText('该设备组暂无合法设备（先同步数据）')
            self.detail_label.setText('')
            return
        ok_n = sum(1 for d in rows if by_dev.get(d))
        total = len(recs)
        self.status_label.setText(
            f'{len(rows)} 台设备中 {ok_n} 台有「{kind_text}」响应，'
            f'共 {total} 条（多中继重复上云已去重）')
        if no_reply:
            show = '、'.join(no_reply[:8])
            more = f' 等 {len(no_reply)} 台' if len(no_reply) > 8 else ''
            self.detail_label.setText(f'未响应：{show}{more}')
        else:
            self.detail_label.setText('✓ 全部设备均有响应')
