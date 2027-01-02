# -*- coding: utf-8 -*-
"""设备版本号技能纯函数单测（不启窗口、不连云端）。"""
import os
import sqlite3
import tempfile
import unittest

from crowui.leftpages import analysis_version as av
from crowui.ots_sync import DeviceLogSyncer


class ParseVersionRecordTest(unittest.TestCase):
    def test_new_locator_info(self):
        rec = av.parse_version_record('8|v3-12|info|15T|433HZ|16dbm|V2.32|6|')
        self.assertIsNotNone(rec)
        self.assertEqual(rec['version'], 'V2.32')
        self.assertEqual(rec['count'], 6)
        self.assertEqual(rec['groups'], 15)
        self.assertEqual(rec['power'], 16)
        self.assertEqual(rec['freq'], 433)

    def test_old_locator_format(self):
        rec = av.parse_version_record('8|v3-12|15T|16dbm|V2.0|11')
        self.assertIsNotNone(rec)
        self.assertEqual(rec['version'], 'V2.0')
        self.assertEqual(rec['groups'], 15)
        self.assertEqual(rec['count'], 11)

    def test_relay_info(self):
        rec = av.parse_version_record('8|v3-107|INFO|0T|433HZ|20dbm|V1.18|1|')
        self.assertIsNotNone(rec)
        self.assertEqual(rec['version'], 'V1.18')
        self.assertEqual(rec['groups'], 0)
        self.assertEqual(rec['count'], 1)

    def test_no_count(self):
        rec = av.parse_version_record('8|v3-6|INFO|15T|433HZ|16dbm|V2.13')
        self.assertIsNotNone(rec)
        self.assertEqual(rec['version'], 'V2.13')
        self.assertIsNone(rec['count'])

    def test_non_version_frames(self):
        for s in ('8|v3-6|RSSI|-62dBm,5|41|',
                  '8|v3-6|DRIFT|0s/h|4|',
                  '8|v3-1|TXTO|1500,409|410|',
                  '2|v3-1|1798863120|99|49|',
                  '', None):
            self.assertIsNone(av.parse_version_record(s), s)


class CacheAndCloudTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        path = os.path.join(self.tmp.name, 'test.db')
        conn = sqlite3.connect(path)
        conn.execute('''CREATE TABLE devicelog (
            deviceId TEXT NOT NULL, auto_id INTEGER NOT NULL,
            lorastr TEXT, rssi INTEGER, snr INTEGER,
            time TEXT, type INTEGER, upDateDevice TEXT, extra TEXT,
            PRIMARY KEY (deviceId, auto_id))''')
        rows = [
            ('v3-1', 10, '8|v3-1|INFO|15T|433HZ|16dbm|V2.13|43|',
             '2026/12/1 22:51:19', 8),
            ('v3-1', 11, '8|v3-1|RSSI|-62dBm,5|44|', '2026/12/1 22:52:00', 8),
            ('v3-1', 12, '2|v3-1|1798863120|99|49|', '2026/12/1 22:53:00', 2),
            ('v3-1', 13, '8|v3-1|INFO|15T|433HZ|16dbm|V2.32|45|',
             '2026/12/2 10:00:00', 8),
            ('v3-2', 20, '8|v3-2|RSSI|-70dBm,3|2|', '2026/12/2 10:00:00', 8),
            ('v3-2', 21, '8|v3-2|INFO|15T|433HZ|16dbm|V2.0|11|',
             '2026/12/2 09:00:00', 8),
        ]
        for did, aid, ls, tm, typ in rows:
            conn.execute('INSERT INTO devicelog (deviceId, auto_id, lorastr, '
                         'time, type) VALUES (?,?,?,?,?)',
                         (did, aid, ls, tm, typ))
        conn.commit()
        conn.close()
        self.syncer = DeviceLogSyncer.__new__(DeviceLogSyncer)
        self.syncer.db_path = path

    def test_scan_cached_versions_picks_latest_parseable(self):
        out = av.scan_cached_versions(self.syncer, ['v3-1', 'v3-2', 'v3-9'])
        self.assertEqual(set(out), {'v3-1', 'v3-2'})
        self.assertEqual(out['v3-1']['version'], 'V2.32')
        self.assertEqual(out['v3-1']['count'], 45)
        self.assertEqual(out['v3-1']['auto_id'], 13)
        self.assertEqual(out['v3-1']['time'], '2026/12/2 10:00:00')
        # v3-2 最新一条是 RSSI，回退到可解析的旧 INFO
        self.assertEqual(out['v3-2']['version'], 'V2.0')
        self.assertEqual(out['v3-2']['auto_id'], 21)

    def test_local_max_auto_ids(self):
        out = av.local_max_auto_ids(self.syncer, ['v3-1', 'v3-2', 'v3-9'])
        self.assertEqual(out, {'v3-1': 13, 'v3-2': 21, 'v3-9': 0})


class ExtractNewVersionsTest(unittest.TestCase):
    def test_only_new_type8_info_after_baseline(self):
        rows = [
            # 基线之前（旧的）忽略
            {'deviceId': 'v3-1', 'auto_id': 100, 'type': 8, 'time': 't0',
             'lorastr': '8|v3-1|INFO|15T|433HZ|16dbm|V2.32|1|'},
            # 基线之后但非版本帧
            {'deviceId': 'v3-1', 'auto_id': 101, 'type': 8, 'time': 't1',
             'lorastr': '8|v3-1|RSSI|-60dBm,6|2|'},
            # 基线之后的新 INFO（type 可能是字符串）
            {'deviceId': 'v3-1', 'auto_id': 102, 'type': '8', 'time': 't2',
             'lorastr': '8|v3-1|INFO|15T|433HZ|16dbm|V2.33|2|'},
            # 不在等待列表的设备忽略
            {'deviceId': 'v3-9', 'auto_id': 999, 'type': 8, 'time': 't3',
             'lorastr': '8|v3-9|INFO|15T|433HZ|16dbm|V2.33|3|'},
        ]
        out = av.extract_new_versions(rows, {'v3-1': 100})
        self.assertEqual(set(out), {'v3-1'})
        self.assertEqual(out['v3-1']['version'], 'V2.33')
        self.assertEqual(out['v3-1']['count'], 2)
        self.assertEqual(out['v3-1']['time'], 't2')
        self.assertEqual(out['v3-1']['auto_id'], 102)

    def test_picks_newest_when_multiple(self):
        rows = [
            {'deviceId': 'v3-1', 'auto_id': 105, 'type': 8, 'time': 't2',
             'lorastr': '8|v3-1|INFO|15T|433HZ|16dbm|V2.34|9|'},
            {'deviceId': 'v3-1', 'auto_id': 103, 'type': 8, 'time': 't1',
             'lorastr': '8|v3-1|INFO|15T|433HZ|16dbm|V2.33|8|'},
        ]
        out = av.extract_new_versions(rows, {'v3-1': 100})
        self.assertEqual(out['v3-1']['version'], 'V2.34')
        self.assertEqual(out['v3-1']['auto_id'], 105)


class CommandTest(unittest.TestCase):
    def test_locator_and_relay_command(self):
        c1 = av.version_command('v3-1', False, 15)
        self.assertEqual(c1, {'cmd': 'info', 'value': '4',
                              'deviceId': 'v3-1', 'time': 15})
        c2 = av.version_command('v3-107', True, 20)
        self.assertEqual(c2['value'], '1')
        self.assertEqual(c2['deviceId'], 'v3-107')
        self.assertEqual(c2['time'], 20)
        # 时效下限 1 分钟
        self.assertEqual(av.version_command('v3-1', False, 0)['time'], 1)

    def test_fmt_time(self):
        self.assertEqual(av._fmt_time('1970/1/1 00:00:00'), '—')
        self.assertEqual(av._fmt_time(''), '—')
        self.assertEqual(av._fmt_time('2026/12/2 10:00:00'),
                         '2026/12/2 10:00:00')


if __name__ == '__main__':
    unittest.main()
