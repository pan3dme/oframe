# -*- coding: utf-8 -*-
"""牛羊设备本地数据引擎：从 PI 缓存汇总实时状态，供 AI 助手查询。

数据源（均在 res/local_cache/ 与项目根）：
    device_list.json        设备名录与中文 rename（权威全集）
    centen_rx_*.json        最近 LoRa 接收行（含 epoch / rssi / snr）
    centen_relay.log        [LORA RX] 实时日志行（补充最近上报）
    battery_swap_cache.json 设备电量记录

时间基准：设备上报的 epoch 比真实 Unix 时间快 8 小时（设备端把北京时间
当 epoch 用），统一减 EPOCH_OFFSET=28800 归一到真实时间再算在线/离线。
"""

import glob
import json
import os
import re
import time
from datetime import datetime

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_CACHE = os.path.join(_ROOT, 'res', 'local_cache')
EPOCH_OFFSET = 28800        # 设备 epoch 与真实 Unix 时间差（8 小时）
ONLINE_WINDOW_S = 1800      # 30 分钟内有上报视为在线


def _read_json(path, default=None):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return default


def _fmt_age(sec):
    if sec is None:
        return '从未上报'
    sec = int(sec)
    if sec < 60:
        return '刚刚(%ds前)' % max(0, sec)
    if sec < 3600:
        return '%d 分钟前' % (sec // 60)
    if sec < 86400:
        return '%d 小时前' % (sec // 3600)
    return '%d 天前' % (sec // 86400)


def _fmt_time(epoch_real):
    try:
        return datetime.fromtimestamp(epoch_real).strftime('%m-%d %H:%M')
    except Exception:
        return ''


def snapshot(online_window=ONLINE_WINDOW_S):
    """汇总当前牛羊/定位器/中继状态，返回结构化 dict。"""
    now = time.time()
    dl = _read_json(os.path.join(_CACHE, 'device_list.json'), {}) or {}
    locators = list(dl.get('locators') or [])
    relays = list(dl.get('relays') or [])
    names = {}
    for d in dl.get('devices') or []:
        dev_id = d.get('deviceId')
        if dev_id:
            names[dev_id] = (d.get('rename') or '').strip() or dev_id

    # 最近上报：{dev: (real_epoch, rssi, snr, type)}
    latest = {}

    def put(dev, ep, rssi=None, snr=None, typ=None):
        if not dev or not ep:
            return
        real = float(ep) - EPOCH_OFFSET
        if real > now + 3600 or real < now - 30 * 86400:
            return  # 明显异常时间丢弃
        old = latest.get(dev)
        if old is None or real > old[0]:
            latest[dev] = (real, rssi, snr, typ)

    for path in glob.glob(os.path.join(_CACHE, 'centen_rx_*.json')):
        d = _read_json(path, {}) or {}
        for r in d.get('rows') or []:
            txt = r.get('text') or ''
            ep = r.get('epoch') or 0
            # type=2 定位器帧：2|dev|epoch|...；type=4 中继心跳帧：4|epoch|dev|
            m = re.search(r'\[LORA RX\]\s+([0-9]+)\|([^|]+)\|([^|]+)\|', txt)
            m2 = re.search(r'\bt=([0-9]{9,})', txt)
            ep_use = int(m2.group(1)) if m2 else ep
            mm = re.search(r'rssi=(-?\d+)\s+snr=(-?\d+)', txt)
            rssi = int(mm.group(1)) if mm else None
            snr = int(mm.group(2)) if mm else None
            typ = m.group(1) if m else None
            if m and typ == '4':
                dev = m.group(3)
            elif m:
                dev = m.group(2)
            else:
                dev = 'v3-113'
            put(dev, ep_use, rssi, snr, typ)

    # 从实时日志补充（日志前缀是真实墙钟，最可靠）
    log_path = os.path.join(_CACHE, 'centen_relay.log')
    try:
        with open(log_path, encoding='utf-8', errors='ignore') as f:
            lines = f.readlines()[-400:]
        for line in lines:
            m = re.search(r'^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]\s+\[LORA RX\]\s+([^|]+)\|([^|]+)\|(.*)', line)
            if not m:
                continue
            wall, typ, seg2, rest = m.group(1), m.group(2), m.group(3), m.group(4)
            dev = (rest.split('|', 1)[0] if typ == '4' else seg2).strip()
            try:
                ep_real = datetime.strptime(wall, '%Y-%m-%d %H:%M:%S').timestamp()
            except Exception:
                continue
            mm = re.search(r'rssi=(-?\d+)\s+snr=(-?\d+)', rest)
            rssi = int(mm.group(1)) if mm else None
            snr = int(mm.group(2)) if mm else None
            old = latest.get(dev)
            if old is None or ep_real > old[0]:
                latest[dev] = (ep_real, rssi, snr, typ)
    except Exception:
        pass

    battery = (_read_json(os.path.join(_ROOT, 'battery_swap_cache.json'), {}) or {}).get('devices', {})

    def build(dev_id, kind):
        info = latest.get(dev_id)
        name = names.get(dev_id, dev_id)
        age = (now - info[0]) if info else None
        online = age is not None and age <= online_window
        bat = None
        b = battery.get(dev_id)
        if isinstance(b, dict):
            for k in ('lowest', 'highest', 'last'):
                v = b.get(k)
                if isinstance(v, dict) and v.get('battery') is not None:
                    bat = round(float(v['battery']) * 100)
                    break
        return {
            'id': dev_id, 'name': name, 'kind': kind,
            'online': online, 'age_s': age, 'age': _fmt_age(age),
            'last': _fmt_time(info[0]) if info else '',
            'rssi': info[1] if info else None,
            'snr': info[2] if info else None,
            'battery': bat,
        }

    devs = [build(d, 'locator') for d in locators]
    rdevs = [build(d, 'relay') for d in relays]
    online_devs = [d for d in devs if d['online']]
    offline_devs = [d for d in devs if not d['online']]
    low_bat = [d for d in devs if d['battery'] is not None and d['battery'] <= 30]

    return {
        'now': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'online_window_min': online_window // 60,
        'locator_total': len(devs),
        'locator_online': len(online_devs),
        'locator_offline': len(offline_devs),
        'relay_total': len(rdevs),
        'relay_online': sum(1 for d in rdevs if d['online']),
        'locators': devs,
        'relays': rdevs,
        'offline': offline_devs,
        'online': online_devs,
        'low_battery': low_bat,
    }


def _label(d):
    if d['name'] != d['id']:
        return '%s(%s)' % (d['name'], d['id'])
    return d['id']


def build_context(snap):
    """把状态快照压成给大模型的紧凑中文上下文，防止模型编造设备数字。"""
    lines = [
        '【设备实时状态快照 %s】' % snap['now'],
        '定位器共 %d 个：在线 %d，离线 %d（%d 分钟内有上报判在线）；中继共 %d 个。'
        % (snap['locator_total'], snap['locator_online'], snap['locator_offline'],
           snap['online_window_min'], snap['relay_total']),
    ]
    lines.append('在线定位器：' + ('、'.join(_label(d) for d in snap['online']) or '无'))
    lines.append('离线定位器：' + ('、'.join(_label(d) for d in snap['offline']) or '无'))
    detail = []
    for d in snap['locators']:
        extra = []
        if d['rssi'] is not None:
            extra.append('rssi=%d' % d['rssi'])
        if d['battery'] is not None:
            extra.append('电量%d%%' % d['battery'])
        detail.append('%s:%s%s%s' % (
            _label(d), '在线' if d['online'] else '离线', d['age'],
            ('(' + ','.join(extra) + ')') if extra else ''))
    lines.append('逐台明细：' + '；'.join(detail))
    if snap['low_battery']:
        lines.append('低电量(<=30%)：' + '、'.join(_label(d) for d in snap['low_battery']))
    lines.append('回答设备/牛羊/在线离线/电量/信号问题时，必须严格依据上面数据，不要编造设备名或数量。')
    return '\n'.join(lines)


def answer_local(question, snap):
    """本地精确回答常见结构化查询；命中返回 str，否则返回 None 交给大模型。"""
    q = (question or '').strip()
    if not q:
        return None
    ql = q.lower()

    # 1) 离线数量 / 哪些离线
    if any(k in q for k in ('离线', '掉线', '不在线', '没上线', '失联')):
        n = snap['locator_offline']
        if any(k in q for k in ('哪些', '哪几', '名单', '列表', '谁', '分别', '列出')):
            if n == 0:
                return '当前 %d 个定位器全部在线，没有离线的。' % snap['locator_total']
            items = ['%s（%s）' % (_label(d), d['age']) for d in snap['offline']]
            return '当前有 %d 个定位器离线，共 %d 个：\n%s' % (n, snap['locator_total'], '\n'.join(items))
        return '当前共 %d 个定位器，离线 %d 个，在线 %d 个（%d 分钟内有上报算在线）。' % (
            snap['locator_total'], n, snap['locator_online'], snap['online_window_min'])

    # 2) 在线数量 / 哪些在线
    if any(k in q for k in ('在线', '上线', '活跃', '工作')) and any(k in q for k in ('多少', '几个', '几台', '数量', '哪些', '哪几', '名单', '列表', '总共', '状态')):
        if any(k in q for k in ('哪些', '哪几', '名单', '列表')):
            return '当前在线定位器 %d 个：\n%s' % (
                snap['locator_online'], '\n'.join('%s（%s）' % (_label(d), d['age']) for d in snap['online']) or '无')
        return '当前共 %d 个定位器，在线 %d 个，离线 %d 个。' % (
            snap['locator_total'], snap['locator_online'], snap['locator_offline'])

    # 3) 总数 / 有多少牛羊、定位器、设备
    if any(k in q for k in ('多少', '几个', '几台', '数量', '总共', '一共', '总数', '有多少')) and any(k in q for k in ('设备', '定位器', '牛羊', '牛', '羊', '终端', '中继')):
        if '中继' in q and '定位' not in q and '牛羊' not in q:
            return '当前中继共 %d 个，在线 %d 个。' % (snap['relay_total'], snap['relay_online'])
        return '当前有 %d 个牛羊定位器（在线 %d，离线 %d），另有 %d 个中继（在线 %d）。' % (
            snap['locator_total'], snap['locator_online'], snap['locator_offline'],
            snap['relay_total'], snap['relay_online'])

    # 4) 电量
    if '电量' in q or '电池' in q or '低电' in q:
        if any(k in q for k in ('低', '不足', '没电', '充电')):
            if not snap['low_battery']:
                return '没有电量低于 30% 的定位器。'
            return '低电量定位器 %d 个：\n%s' % (
                len(snap['low_battery']),
                '\n'.join('%s：%d%%' % (_label(d), d['battery']) for d in snap['low_battery']))
        known = [d for d in snap['locators'] if d['battery'] is not None]
        if not known:
            return '本地电量缓存暂无数据。'
        known.sort(key=lambda d: d['battery'])
        return '已记录电量的定位器 %d 个，最低的几个：\n%s' % (
            len(known), '\n'.join('%s：%d%%' % (_label(d), d['battery']) for d in known[:8]))

    # 5) 单设备查询：问题里出现某个设备 id 或中文名（优先于总状态）
    #    按 id 长度降序，避免 v3-1 抢先匹配 v3-13
    all_devs = sorted(snap['locators'] + snap['relays'],
                      key=lambda d: len(d['id']), reverse=True)
    for d in all_devs:
        hit = (d['id'].lower() in ql) or (d['name'] and len(d['name']) >= 2 and d['name'] in q)
        if hit:
            parts = ['%s（%s）当前%s，最近上报：%s' % (
                d['name'], d['id'], '在线' if d['online'] else '离线', d['age'])]
            if d['last']:
                parts.append('时间 ' + d['last'])
            if d['rssi'] is not None:
                parts.append('信号 rssi=%d snr=%d' % (d['rssi'], d['snr']))
            if d['battery'] is not None:
                parts.append('电量约 %d%%' % d['battery'])
            return '，'.join(parts) + '。'

    # 6) 总状态 / 概况 / 报表
    if any(k in q for k in ('状态', '概况', '情况', '报表', '汇总', '报告', '怎么样', '汇报')):
        return ('设备状态汇总（%s）：\n'
                '定位器共 %d 个，在线 %d，离线 %d；中继 %d 个，在线 %d。\n'
                '在线：%s\n'
                '离线：%s%s') % (
            snap['now'], snap['locator_total'], snap['locator_online'],
            snap['locator_offline'], snap['relay_total'], snap['relay_online'],
            '、'.join(_label(d) for d in snap['online']) or '无',
            '、'.join(_label(d) for d in snap['offline']) or '无',
            ('\n低电量：' + '、'.join(_label(d) for d in snap['low_battery'])) if snap['low_battery'] else '')
    return None
