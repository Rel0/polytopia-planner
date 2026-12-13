# Local dev server for testing on a phone in the same Wi-Fi.
# Like `python3 -m http.server`, but tells browsers not to cache, so every reload shows the latest files.
# Usage: python3 serve.py [port]
# Also starts the device sync service (server/sync/server.py, data in a temp folder) and passes /api/sync/ on to it.
import http.client, http.server, os, socket, subprocess, sys, tempfile

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
os.chdir(os.path.dirname(os.path.abspath(__file__)))


# PP_SYNC_PORT=… uses a sync service that is already running (two dev servers = two "devices" sharing one service)
SYNC_PORT = int(os.environ.get('PP_SYNC_PORT') or PORT + 1000)
sync = None if os.environ.get('PP_SYNC_PORT') else subprocess.Popen(
    [sys.executable, os.path.join('server', 'sync', 'server.py')],
    env=dict(os.environ, PORT=str(SYNC_PORT), STATE_DIRECTORY=os.path.join(tempfile.gettempdir(), f'pp-sync-dev-{PORT}')))


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def proxy(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n) if n else None
        c = http.client.HTTPConnection('127.0.0.1', SYNC_PORT, timeout=40)
        c.request(self.command, self.path, body, {'Content-Type': self.headers.get('Content-Type', 'application/octet-stream')})
        r = c.getresponse(); data = r.read()
        self.send_response(r.status)
        for k in ('Content-Type', 'X-Rev'):
            if r.getheader(k): self.send_header(k, r.getheader(k))
        self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith('/api/sync/'): return self.proxy()
        return super().do_GET()

    def do_PUT(self):
        if self.path.startswith('/api/sync/'): return self.proxy()
        self.send_error(405)

    def do_DELETE(self):
        if self.path.startswith('/api/sync/'): return self.proxy()
        self.send_error(405)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, must-revalidate')
        self.send_header('Expires', '0')
        super().end_headers()


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('10.255.255.255', 1))
        return s.getsockname()[0]
    except OSError:
        return '127.0.0.1'
    finally:
        s.close()


print(f'Polytopia Planner: http://{lan_ip()}:{PORT}  (Ctrl+C to stop)')
try:
    http.server.ThreadingHTTPServer(('', PORT), NoCacheHandler).serve_forever()
finally:
    if sync: sync.terminate()
