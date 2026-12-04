"""验证 start.sh 用的凭证加载方式在非交互 shell 下能读到（不回显明文）。"""
import os
import subprocess

# 模拟 start.sh 的非交互 bash source ~/.aliyun_env
result = subprocess.run(
    ['bash', '-c', 'source ~/.aliyun_env && printf "%s|%s" "${#ALIYUN_ACCESS_KEY_ID}" "${#ALIYUN_ACCESS_KEY_SECRET}"'],
    capture_output=True, text=True, timeout=10)
print('non-interactive source:', result.stdout, '| stderr:', result.stderr[:100])

# 反向验证：source ~/.bashrc 在非交互 shell 下读不到（这就是之前失败的原因）
result2 = subprocess.run(
    ['bash', '-c', 'source ~/.bashrc && printf "%s|%s" "${#ALIYUN_ACCESS_KEY_ID}" "${#ALIYUN_ACCESS_KEY_SECRET}"'],
    capture_output=True, text=True, timeout=10)
print('source ~/.bashrc    :', result2.stdout, '| stderr:', result2.stderr[:100])

# .aliyun_env 权限
st = os.stat(os.path.expanduser('~/.aliyun_env'))
print('file mode: %o' % (st.st_mode & 0o777))
