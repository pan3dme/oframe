import json
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = '/home/pan/demo001'


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, data=b'', ctype='application/octet-stream'):
        if isinstance(data, str):
            data = data.encode('utf-8', 'replace')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        if data:
            self.wfile.write(data)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == '/ping':
            self._send(200, b'PI_AGENT_OK', 'text/plain')
            return
        if u.path == '/get':
            q = parse_qs(u.query)
            path = (q.get('path') or [''])[0]
            try:
                with open(path, 'rb') as f:
                    self._send(200, f.read())
            except Exception as exc:
                self._send(404, str(exc))
            return
        self._send(404, b'not found', 'text/plain')

    def do_POST(self):
        u = urlparse(self.path)
        n = int(self.headers.get('Content-Length') or '0')
        body = self.rfile.read(n) if n else b''
        if u.path == '/run':
            try:
                obj = json.loads(body.decode('utf-8'))
                cmd = obj.get('cmd', '')
                timeout = float(obj.get('timeout', 60))
                cwd = obj.get('cwd') or ROOT
            except Exception:
                cmd = body.decode('utf-8', 'replace')
                timeout = 60
                cwd = ROOT
            try:
                p = subprocess.run(['/bin/bash', '-c', cmd], cwd=cwd,
                                   capture_output=True, timeout=timeout)
                res = {'rc': p.returncode,
                       'out': p.stdout.decode('utf-8', 'replace'),
                       'err': p.stderr.decode('utf-8', 'replace')}
            except subprocess.TimeoutExpired as exc:
                res = {'rc': -1, 'out': (exc.stdout or b'').decode('utf-8', 'replace'),
                       'err': 'TIMEOUT'}
            except Exception as exc:
                res = {'rc': -2, 'out': '', 'err': str(exc)}
            self._send(200, json.dumps(res), 'application/json')
            return
        if u.path == '/put':
            q = parse_qs(u.query)
            path = (q.get('path') or [''])[0]
            try:
                tmp = path + '.tmp'
                with open(tmp, 'wb') as f:
                    f.write(body)
                os.replace(tmp, path)
                self._send(200, b'OK', 'text/plain')
            except Exception as exc:
                self._send(500, str(exc))
            return
        if u.path == '/exit':
            self._send(200, b'BYE', 'text/plain')
            threading.Timer(0.2, os._exit, [0]).start()
            return
        self._send(404, b'not found', 'text/plain')


if __name__ == '__main__':
    ThreadingHTTPServer(('0.0.0.0', 9101), Handler).serve_forever()
