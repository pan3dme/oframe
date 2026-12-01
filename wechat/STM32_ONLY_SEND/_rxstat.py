# -*- coding: utf-8 -*-
"""ONLY_SEND: rxstat 扩展 CRC 错误数 + 上报发送失败数。跑完即删"""
U = lambda s: s.encode('utf-8').replace(b'\n', b'\r\n')
P = r'd:\oframesrc\wechat\STM32_ONLY_SEND\Core\Src\main.c'
c = open(P, 'rb').read().split(b'\r\n')

# 1) 新计数器（rxOkCount 声明后）
done = False
for i, L in enumerate(c):
    if L.startswith(b'static uint32_t rxOkCount'):
        c[i+1:i+1] = [U('static uint32_t rxCrcErrCount = 0; /* 窗口内 CRC 错误帧累计（rxstat） */'),
                      U('static uint32_t txFailCount = 0;    /* 带窗上行发送超时/失败累计（rxstat） */')]
        done = True
        break
assert done, 'counter anchor'

# 2) loraTx 失败分支计数
done = False
for i, L in enumerate(c):
    if L.rstrip() == b'  if (txFail && withRx) {':
        c[i+1:i+1] = [U('    txFailCount++;          /* 统计：上行发送失败，供 rxstat 查询 */')]
        done = True
        break
assert done, 'txfail anchor'

# 3) RXERR（CRC 错）分支计数
done = False
for i, L in enumerate(c):
    if L.rstrip() == b'    if (rf_get_recv_flag() == RADIO_FLAG_RXERR) {':
        c[i+1:i+1] = [U('      rxCrcErrCount++;       /* 统计：窗口内 CRC 错误帧，供 rxstat 查询 */')]
        done = True
        break
assert done, 'crcerr anchor'

# 4) readinfo==8 帧格式扩展：加 CRC错误数/发送失败数 段
old8 = [b'#if TX_COUNT_ENABLE',
        b'    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|RXW|%lu/%lu|%lu|",',
        b'             MSG_TYPE_READINFO, deviceName,',
        b'             (unsigned long)rxWinCount, (unsigned long)rxOkCount,',
        b'             (unsigned long)tx_count);',
        b'#else',
        b'    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|RXW|%lu/%lu|",',
        b'             MSG_TYPE_READINFO, deviceName,',
        b'             (unsigned long)rxWinCount, (unsigned long)rxOkCount);',
        b'#endif']
i0 = None
for i, L in enumerate(c):
    if b'"%d|%s|RXW|%lu/%lu|%lu|"' in L:
        i0 = i - 1
        break
assert i0 is not None, 'rxw frame anchor'
assert [x.strip() for x in c[i0:i0+10]] == [x.strip() for x in old8], 'rxw block mismatch'
c[i0:i0+10] = U('''#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|RXW|%lu/%lu|%lu/%lu|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxWinCount, (unsigned long)rxOkCount,
             (unsigned long)rxCrcErrCount, (unsigned long)txFailCount,
             (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|RXW|%lu/%lu|%lu/%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxWinCount, (unsigned long)rxOkCount,
             (unsigned long)rxCrcErrCount, (unsigned long)txFailCount);
#endif''').split(b'\r\n')

# 5) rxstat 指令打印补全
done = False
for i, L in enumerate(c):
    if b'[CMD] rxstat' in L:
        c[i] = b'            printf("[CMD] rxstat: open=%lu ok=%lu crcErr=%lu txFail=%lu\\r\\n",'
        c[i+1] = b'                   (unsigned long)rxWinCount, (unsigned long)rxOkCount,'
        c[i+2:i+2] = [b'                   (unsigned long)rxCrcErrCount, (unsigned long)txFailCount);']
        done = True
        break
assert done, 'rxstat printf anchor'

# 6) readinfo value 注释更新（含 8 的描述）
for i, L in enumerate(c):
    if b'8=RX window stats' in L:
        c[i] = U(' * 8=RX 窗口收发统计（RXW 开窗/收到 + CRC错误/发送失败计数，rxstat cmd);')
        break

open(P, 'wb').write(b'\r\n'.join(c))
print('OK: rxstat extended')
