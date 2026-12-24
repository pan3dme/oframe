// 两个入口共用同一个中继批量协议。收件中继的 deviceId 由发送端逐台填入。
function buildLocatorBatch(cmd, value, minutes) {
  if (minutes !== 30 && minutes !== 60) throw new Error('批量有效期只能为 30 或 60 分钟')
  return { cmd: 'batch', value: cmd + ',' + value, time: minutes }
}

module.exports = { buildLocatorBatch }
