#!/usr/bin/env python3
# Polytopia Planner – sync between a player's own devices. Standard library only.
# The app encrypts everything on the device (the key is only in the QR code / link, never sent here). This service
# only keeps the latest encrypted blobs of a "room" and tells waiting devices when there is something new.
#   PUT /api/sync/<room>/state   body = encrypted game state (bytes)  → {"rev": n}
#   GET /api/sync/<room>/state?since=n   → 200 body (+ X-Rev) as soon as rev > n (waits up to WAIT s) | 204 | 404 (no room)
#   PUT /api/sync/<room>/img     body = encrypted screenshot (bytes)  → {"ok": true}
#   GET /api/sync/<room>/img     → 200 body | 404
#   DELETE /api/sync/<room>      → removes the room (stop syncing)
# A room is deleted KEEP seconds (2 days) after its last change. No IP address, no cookie, no request log.
import json, os, re, time, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

STATE = os.environ.get('STATE_DIRECTORY', '/var/lib/polytopia-sync')
PORT = int(os.environ.get('PORT', '8092'))
BIND = os.environ.get('BIND', '127.0.0.1')
KEEP = int(os.environ.get('KEEP_SECONDS', str(2 * 24 * 3600)))
WAIT = 25                               # long poll
MAX_STATE = 1 * 1024 * 1024
MAX_IMG = 6 * 1024 * 1024
MAX_TOTAL = 2 * 1024 ** 3               # stop taking new data at 2 GB
MAX_WAITERS = 2000
ROOM = re.compile(r'^/api/sync/([a-f0-9]{32})(?:/(state|img))?$')

cond = threading.Condition()
revs = {}                               # room → rev (also in <room>.rev)
waiters = 0

def path(room, kind): return os.path.join(STATE, f'{room}.{kind}')

def rev_of(room):
    if room in revs: return revs[room]
    try:
        with open(path(room, 'rev')) as f: revs[room] = int(f.read().strip() or 0)
    except (FileNotFoundError, ValueError): revs[room] = 0 if not os.path.exists(path(room, 'state')) else 1
    return revs[room]

def total_size():
    return sum(e.stat().st_size for e in os.scandir(STATE) if e.is_file())

def write(p, data):
    tmp = p + '.tmp'
    with open(tmp, 'wb') as f: f.write(data)
    os.replace(tmp, p)

def cleanup():
    while True:
        now = time.time()
        try:
            for e in os.scandir(STATE):
                if not e.is_file() or not e.name.endswith('.state'): continue
                if now - e.stat().st_mtime > KEEP:
                    room = e.name[:-6]
                    with cond:
                        for k in ('state', 'img', 'rev'):
                            try: os.remove(path(room, k))
                            except FileNotFoundError: pass
                        revs.pop(room, None)
            for e in os.scandir(STATE):    # a screenshot whose state is gone (upload never finished)
                if e.is_file() and e.name.endswith('.img') and not os.path.exists(path(e.name[:-4], 'state')) and now - e.stat().st_mtime > 3600:
                    os.remove(e.path)
        except Exception:
            pass
        time.sleep(600)

class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass     # no request log
    def send(self, code, body=b'', ctype='application/json', extra=None):
        self.send_response(code)
        self.send_header('Content-Type', ctype); self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        for k, v in (extra or {}).items(): self.send_header(k, v)
        self.end_headers()
        if body: self.wfile.write(body)
    def js(self, code, obj): self.send(code, json.dumps(obj).encode())
    def route(self):
        u = urlparse(self.path); m = ROOM.match(u.path)
        return (m.group(1), m.group(2), parse_qs(u.query)) if m else (None, None, None)
    def body(self, limit):
        n = int(self.headers.get('Content-Length') or 0)
        if n <= 0 or n > limit: return None
        return self.rfile.read(n)

    def do_PUT(self):
        room, kind, _ = self.route()
        if not room or not kind: return self.js(404, {'error': 'not found'})
        data = self.body(MAX_STATE if kind == 'state' else MAX_IMG)
        if data is None: return self.js(413, {'error': 'size'})
        if not os.path.exists(path(room, 'state')) and total_size() > MAX_TOTAL: return self.js(507, {'error': 'full'})
        if kind == 'img':
            write(path(room, 'img'), data); return self.js(200, {'ok': True})
        with cond:
            rev = rev_of(room) + 1
            write(path(room, 'state'), data); write(path(room, 'rev'), str(rev).encode())
            revs[room] = rev
            if os.path.exists(path(room, 'img')): os.utime(path(room, 'img'))   # the screenshot lives as long as the state
            cond.notify_all()
        return self.js(200, {'rev': rev})

    def do_GET(self):
        global waiters
        room, kind, q = self.route()
        if not room or not kind: return self.js(404, {'error': 'not found'})
        if kind == 'img':
            try:
                with open(path(room, 'img'), 'rb') as f: data = f.read()
            except FileNotFoundError: return self.js(404, {'error': 'no image'})
            return self.send(200, data, 'application/octet-stream')
        try: since = int((q.get('since') or ['0'])[0])
        except ValueError: since = 0
        wait = (q.get('wait') or ['1'])[0] != '0'
        end = time.time() + WAIT
        with cond:
            if not os.path.exists(path(room, 'state')): return self.js(404, {'error': 'no room'})
            if wait and rev_of(room) <= since and waiters < MAX_WAITERS:
                waiters += 1
                try:
                    while rev_of(room) <= since and time.time() < end and os.path.exists(path(room, 'state')):
                        cond.wait(end - time.time())
                finally: waiters -= 1
            if not os.path.exists(path(room, 'state')): return self.js(404, {'error': 'no room'})
            rev = rev_of(room)
            if rev <= since: return self.send(204, extra={'X-Rev': str(rev)})
            with open(path(room, 'state'), 'rb') as f: data = f.read()
        self.send(200, data, 'application/octet-stream', {'X-Rev': str(rev)})

    def do_DELETE(self):
        room, kind, _ = self.route()
        if not room or kind: return self.js(404, {'error': 'not found'})
        with cond:
            for k in ('state', 'img', 'rev'):
                try: os.remove(path(room, k))
                except FileNotFoundError: pass
            revs.pop(room, None); cond.notify_all()
        self.js(200, {'deleted': True})

if __name__ == '__main__':
    os.makedirs(STATE, exist_ok=True)
    threading.Thread(target=cleanup, daemon=True).start()
    ThreadingHTTPServer((BIND, PORT), H).serve_forever()
