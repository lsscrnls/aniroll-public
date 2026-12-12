"""AniRoll for Discord, Windows: the small helper between the browser extension (discord/extension) and Discord.

The same as the Go helper (discord/helper) on Linux and macOS, as a Python script: Windows' Smart App Control
blocks an unsigned program, but not the signed Python from python.org that runs this. install.ps1 puts both
in place and tells the browsers about aniroll-discord.bat, which starts this. Only the standard library.
Started by a browser (native messaging) it reads what AniRoll is doing and passes it to the Discord app.
"""
import hashlib
import io
import json
import os
import platform
import queue
import re
import shutil
import struct
import sys
import sysconfig
import threading
import time
import urllib.request
import zipfile

VERSION = '1.1.6'
CLIENT_ID = '1558496660953501827'
# Discord takes five updates in twenty seconds; one every five keeps clear of that, and in between
# only the newest one counts
MIN_GAP = 5.0


# ===== What goes to Discord (as discord/helper/activity.go; the cases in discord/helper/testdata are shared) =====

class Unusable(Exception):
    pass


def _get(obj, key, kind):
    """A field of the given kind, its zero value when missing or null; any other kind makes the whole activity unusable"""
    v = obj.get(key)
    if v is None:
        return kind()
    if kind is int:
        if isinstance(v, bool) or not isinstance(v, int) or not -(1 << 63) <= v < (1 << 63):
            raise Unusable(key)
    elif kind is dict:
        if not isinstance(v, dict):
            raise Unusable(key)
    elif kind is list:
        if not isinstance(v, list):
            raise Unusable(key)
    elif not isinstance(v, kind):
        raise Unusable(key)
    return v


def _reject_constant(name):
    raise ValueError(name)


def sanitize(raw):
    """The activity (JSON text) rebuilt from the known fields, or None (no status) for anything unusable.
    The helper is the one part that runs with the user's rights, so it trusts no message blindly."""
    if not raw or raw == 'null' or len(raw.encode('utf-8')) > 8 << 10:
        return None
    try:
        a = json.loads(raw, parse_constant=_reject_constant)
        if not isinstance(a, dict):
            return None
        kind = _get(a, 'type', int)
        details, state = _get(a, 'details', str), _get(a, 'state', str)
        name = _get(a, 'name', str)
        display = _get(a, 'status_display_type', int)
        ts = _get(a, 'timestamps', dict)
        start, end = _get(ts, 'start', int), _get(ts, 'end', int)
        assets = _get(a, 'assets', dict)
        pics = {k: _get(assets, k, str) for k in ('large_image', 'large_text', 'small_image', 'small_text')}
        buttons = []
        for b in _get(a, 'buttons', list):
            if b is None:
                b = {}
            if not isinstance(b, dict):
                return None
            buttons.append((_get(b, 'label', str), _get(b, 'url', str)))
    except (ValueError, Unusable):
        return None

    out = {'type': kind if kind in (0, 3) else 3}  # Playing or Watching
    if text(details):
        out['details'] = text(details)
    else:
        return None
    if text(state):
        out['state'] = text(state)
    # The heading Discord shows instead of the app's name ("AniRoll: Frieren")
    if text(name).startswith('AniRoll'):
        out['name'] = text(name)
    if ts and start:
        # Milliseconds within a day of now, the end after the start
        now = int(time.time() * 1000)
        ok = lambda ms: now - 86_400_000 < ms < now + 86_400_000
        if ok(start) and (end == 0 or (ok(end) and end > start)):
            out['timestamps'] = {'start': start, **({'end': end} if end else {})}
    if assets:
        clean = {
            'large_image': image(pics['large_image']), 'large_text': text(pics['large_text']),
            'small_image': image(pics['small_image']), 'small_text': text(pics['small_text']),
        }
        clean = {k: v for k, v in clean.items() if v}
        if clean:
            out['assets'] = clean
    kept = []
    for label, url in buttons:
        if len(kept) == 2:
            break
        label = label.strip()[:32]
        if label and url.startswith('https://') and len(url.encode('utf-8')) <= 512:
            kept.append({'label': label, 'url': url})
    if kept:
        out['buttons'] = kept
    # What the member list shows after "Watching": 0 the app's name, 1 the state, 2 the details
    if display in (1, 2):
        out['status_display_type'] = display
    return json.dumps(out, ensure_ascii=False, separators=(',', ':'))


def text(s):
    """Discord takes 2 to 128 characters per line"""
    s = s.strip()[:128]
    if len(s) == 1:
        s += ' '
    return s


def image(s):
    """Pictures only from the web, never a file or data URL"""
    return s if s.startswith('https://') and len(s.encode('utf-8')) <= 256 else ''


# ===== Discord's local IPC: frames of opcode (uint32 LE), length (uint32 LE) and JSON =====
# 0 handshake, 1 frame, 2 close, 3 ping, 4 pong

def _dial():
    if os.name == 'nt':
        for i in range(10):
            try:
                return open(r'\\.\pipe\discord-ipc-%d' % i, 'r+b', buffering=0)
            except OSError:
                pass
    else:
        # Not used on Linux and macOS (the Go helper is), but handy to try this one there
        import socket
        base = os.environ.get('XDG_RUNTIME_DIR') or os.environ.get('TMPDIR') or '/tmp'
        for i in range(10):
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                s.connect(os.path.join(base, 'discord-ipc-%d' % i))
                return s.makefile('rwb', buffering=0)
            except OSError:
                s.close()
    raise OSError('discord is not running')


class Discord:
    def __init__(self, client_id):
        self.conn = _dial()
        self.nonce = 0
        try:
            self.write(0, {'v': 1, 'client_id': client_id})
            ready = self.read()  # READY, or an error (unknown app id, …)
        except Exception:
            self._shut()
            raise
        if ready.get('evt') != 'READY':
            self._shut()
            raise OSError('discord said %r: %s' % (ready.get('evt'), (ready.get('data') or {}).get('message')))

    def set_activity(self, activity):
        self.nonce += 1
        args = {'pid': os.getpid()}
        if activity is not None:
            args['activity'] = json.loads(activity)
        self.write(1, {'cmd': 'SET_ACTIVITY', 'args': args, 'nonce': str(self.nonce)})
        res = self.read()
        # A refused activity (a field too long, …) leaves the connection fine; it is just not shown
        if res.get('evt') == 'ERROR':
            print('discord refused the activity:', (res.get('data') or {}).get('message'), file=sys.stderr)

    def close(self):
        try:
            self.write(2, {})
        except OSError:
            pass
        self._shut()

    def _shut(self):
        try:
            self.conn.close()
        except OSError:
            pass

    def write(self, op, value):
        body = json.dumps(value, separators=(',', ':')).encode('utf-8')
        self.conn.write(struct.pack('<II', op, len(body)) + body)

    def read(self):
        """The next frame that is not a ping (answered). A Discord that hangs for ten seconds counts as gone:
        the read runs on its own thread, since a Windows pipe opened like this has no timeout."""
        result = {}

        def run():
            try:
                result['value'] = self._read()
            except Exception as e:  # noqa: BLE001 — handed over to the caller
                result['error'] = e

        t = threading.Thread(target=run, daemon=True)
        t.start()
        t.join(10)
        if t.is_alive():
            threading.Thread(target=self._shut, daemon=True).start()
            raise OSError('discord does not answer')
        if 'error' in result:
            raise result['error']
        return result['value']

    def _read(self):
        while True:
            op, n = struct.unpack('<II', self._exactly(8))
            if n > 1 << 20:
                raise OSError('frame too large')
            body = self._exactly(n)
            if op == 2:
                raise OSError('discord closed the connection')
            if op == 3:
                self.write(4, json.loads(body))
                continue
            if op == 1:
                return json.loads(body)

    def _exactly(self, n):
        buf = b''
        while len(buf) < n:
            chunk = self.conn.read(n - len(buf))
            if not chunk:
                raise OSError('discord closed the connection')
            buf += chunk
        return buf


# ===== Native messaging: 4-byte length (little endian), then JSON =====

_out = threading.Lock()


def send(value):
    body = json.dumps(value, separators=(',', ':')).encode('utf-8')
    with _out:
        sys.stdout.buffer.write(struct.pack('<I', len(body)) + body)
        sys.stdout.buffer.flush()


def read_messages(inbox, stdin):
    """Puts each message from the browser into inbox, then None once the browser closes the connection"""
    try:
        while True:
            head = stdin.read(4)
            if len(head) < 4:
                return
            (n,) = struct.unpack('<I', head)
            if n > 1 << 20:
                return
            body = stdin.read(n)
            if len(body) < n:
                return
            try:
                m = json.loads(body)
            except ValueError:
                continue
            if isinstance(m, dict):
                inbox.put(m)
    finally:
        inbox.put(None)


def run_host(stdin=None, connect=Discord):
    """The newest activity goes to Discord, at most one update per MIN_GAP; Discord is tried again
    every few seconds while it is closed. Leaving closes the connection, which clears the status."""
    inbox = queue.Queue()
    threading.Thread(target=read_messages, args=(inbox, stdin or sys.stdin.buffer), daemon=True).start()
    dc = None
    want = None  # None: no status
    dirty = False
    last_sent = 0.0
    last_try = 0.0
    up = False

    def report():
        # auto_update and staged for Settings → Discord: whether it keeps itself up to date, and a newer
        # version already put in place that the next start runs
        send({'type': 'status', 'discord': dc is not None, 'version': VERSION,
              'auto_update': bool(load_settings().get('auto_update')), 'staged': staged[0]})

    shown = ''

    while True:
        try:
            m = inbox.get(timeout=1)
        except queue.Empty:
            m = {}
        if m is None:
            if dc is not None:
                dc.close()
            return
        if m.get('type') == 'hello':
            report()
        elif m.get('type') == 'activity':
            a = m.get('activity')
            want = sanitize(None if a is None else json.dumps(a, ensure_ascii=False, separators=(',', ':')))
            dirty = True

        now = time.monotonic()
        if dc is None and now - last_try > 5:
            last_try = now
            try:
                dc = connect(CLIENT_ID)
                dirty = True
            except Exception:  # noqa: BLE001 — Discord not running (yet)
                dc = None
        if (dc is not None) != up or staged[0] != shown:
            up = dc is not None
            shown = staged[0]
            report()
        if dc is not None and dirty and (last_sent == 0 or now - last_sent >= MIN_GAP):
            try:
                dc.set_activity(want)
            except Exception:  # noqa: BLE001 — gone: tried again in a few seconds
                dc.close()
                dc = None
                continue
            dirty = False
            last_sent = now


# ===== Updating itself (as discord/helper/update.go) =====
# When turned on, each start by a browser asks aniroll.app for the newest helper.py and, when it is newer,
# puts it in place; the next start runs it. update.json only counts with a valid signature from
# discord/build.sh (the key stays on the build computer). A newer Python goes next to the running one and runs from
# the start after (update_python).

UPDATE_BASE = 'https://aniroll.app/downloads/discord'
UPDATE_KEY = 'KQq/4EjU2jq2ZFoMGDUq/906uoMOCJEMQnBJsfesTC0='
HERE = os.path.dirname(os.path.abspath(__file__))
SETTINGS = os.path.join(HERE, 'settings.json')
staged = ['']  # the version self_update put in place, run from the next start

# Ed25519 (RFC 8032, verifying only): the standard library has none
_P = 2 ** 255 - 19
_Q = 2 ** 252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, _P - 2, _P) % _P
_SQRT_M1 = pow(2, (_P - 1) // 4, _P)


def _add(a, b):
    x, y = (a[1] - a[0]) * (b[1] - b[0]) % _P, (a[1] + a[0]) * (b[1] + b[0]) % _P
    c, d = 2 * a[3] * b[3] * _D % _P, 2 * a[2] * b[2] % _P
    e, f, g, h = y - x, d - c, d + c, y + x
    return e * f, g * h, f * g, e * h


def _mul(s, pt):
    acc = (0, 1, 1, 0)
    while s:
        if s & 1:
            acc = _add(acc, pt)
        pt = _add(pt, pt)
        s >>= 1
    return acc


def _x(y, sign):
    if y >= _P:
        return None
    x2 = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P) % _P
    if x2 == 0:
        return None if sign else 0
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P:
        x = x * _SQRT_M1 % _P
    if (x * x - x2) % _P:
        return None
    return _P - x if (x & 1) != sign else x


def _point(b):
    if len(b) != 32:
        return None
    y = int.from_bytes(b, 'little')
    x = _x(y & ((1 << 255) - 1), y >> 255)
    return None if x is None else (x, y & ((1 << 255) - 1), 1, x * (y & ((1 << 255) - 1)) % _P)


_GY = 4 * pow(5, _P - 2, _P) % _P
_G = (_x(_GY, 0), _GY, 1, _x(_GY, 0) * _GY % _P)


def ed25519_ok(public, message, sig):
    if len(public) != 32 or len(sig) != 64:
        return False
    a, r = _point(public), _point(sig[:32])
    s = int.from_bytes(sig[32:], 'little')
    if a is None or r is None or s >= _Q:
        return False
    h = int.from_bytes(hashlib.sha512(sig[:32] + public + message).digest(), 'little') % _Q
    left, right = _mul(s, _G), _add(r, _mul(h, a))
    return (left[0] * right[2] - right[0] * left[2]) % _P == 0 and (left[1] * right[2] - right[1] * left[2]) % _P == 0


def load_settings():
    try:
        with open(SETTINGS, encoding='utf-8') as f:
            s = json.load(f)
        return s if isinstance(s, dict) else {}
    except (OSError, ValueError):
        return {}


def set_auto_update(arg):
    """aniroll-discord.bat auto-update on|off"""
    s = load_settings()
    if arg == '':
        print('Updating by itself is %s. Turn it on or off with: aniroll-discord.bat auto-update on|off'
              % ('on' if s.get('auto_update') else 'off'))
        return 0
    if arg not in ('on', 'off'):
        print('Say "on" or "off".')
        return 1
    s['auto_update'] = arg == 'on'
    with open(SETTINGS, 'w', encoding='utf-8') as f:
        json.dump(s, f)
    print('AniRoll for Discord now updates by itself.' if s['auto_update'] else 'AniRoll for Discord no longer updates by itself.')
    return 0


def newer(a, b):
    """Whether version a is above b ("1.1.10" > "1.1.9")"""
    num = lambda v: [int(p) if p.isdigit() else 0 for p in v.split('.')]
    x, y = num(a), num(b)
    n = max(len(x), len(y))
    return x + [0] * (n - len(x)) > y + [0] * (n - len(y))


def wanted(h, python=None):
    """Whether update.json's Windows entry is worth taking: newer, and this Python is at least the one it needs.
    helper.py keeps to the standard library, so a newer Python in the zips does not hold it back (until 1.1.3 the
    Python had to match exactly, and as each release raised it the helper never updated by itself)"""
    if not isinstance(h, dict) or not newer(str(h.get('version', '')), VERSION):
        return False
    need = str(h.get('python_min') or h.get('python') or '')
    return bool(need) and not newer(need, python or platform.python_version())


def _fetch(url, limit):
    with urllib.request.urlopen(url, timeout=60) as r:
        data = r.read(limit + 1)
    if len(data) > limit:
        raise ValueError(url + ' is too big')
    return data


def self_update():
    """The newest helper.py in place when updating by itself is on; quiet on any failure, the next start tries again"""
    if not load_settings().get('auto_update'):
        return
    try:
        import base64
        body = _fetch(UPDATE_BASE + '/update.json', 64 << 10)
        sig = base64.b64decode(_fetch(UPDATE_BASE + '/update.sig', 1 << 10).strip())
        if not ed25519_ok(base64.b64decode(UPDATE_KEY), body, sig):
            return
        h = json.loads(body).get('helpers', {}).get('windows', {})
        if not isinstance(h, dict):
            return
        if wanted(h):
            code = _fetch(UPDATE_BASE + '/helper.py', 1 << 20)
            if hashlib.sha256(code).hexdigest() == h.get('sha256'):
                _write(os.path.join(HERE, 'helper.py'), code)
                staged[0] = str(h.get('version', ''))[:20]
        update_python(h)
    except Exception:  # noqa: BLE001 — offline, server away: next time
        pass


def _write(path, data):
    tmp = path + '.new'
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, path)


# Starts the Python python.txt names (install.ps1's aniroll-discord.bat names python\ itself). Never rewritten:
# cmd reads a .bat while it runs it.
LAUNCHER = b'@set /p PY=<"%~dp0python.txt"\r\n@"%~dp0%PY%\\python.exe" -I -u "%~dp0helper.py" %*\r\n'
EMBED = 'https://www.python.org/ftp/python/{0}/python-{0}-embed-{1}.zip'


def update_python(h):
    """The Python of update.json in python-<version>\\ when it is newer than this one, and the browsers pointed at
    helper.bat, which starts it from the next start on: a running Python cannot replace its own files"""
    v = str(h.get('python', ''))
    arch = sysconfig.get_platform().removeprefix('win-')  # amd64 or arm64; elsewhere nothing matches
    sha = (h.get('python_embed') or {}).get(arch)
    if not re.fullmatch(r'\d+\.\d+\.\d+', v) or not sha or not newer(v, platform.python_version()):
        return
    name = 'python-' + v
    dest = os.path.join(HERE, name)
    if not os.path.isfile(os.path.join(dest, 'python.exe')):
        data = _fetch(EMBED.format(v, arch), 64 << 20)
        if hashlib.sha256(data).hexdigest() != sha:
            return
        tmp = dest + '.new'
        shutil.rmtree(tmp, ignore_errors=True)
        shutil.rmtree(dest, ignore_errors=True)
        zipfile.ZipFile(io.BytesIO(data)).extractall(tmp)
        os.replace(tmp, dest)
    _write(os.path.join(HERE, 'helper.bat'), LAUNCHER)
    _write(os.path.join(HERE, 'python.txt'), name.encode())
    for b in ('chrome', 'firefox'):
        path = os.path.join(HERE, b + '.json')
        with open(path, encoding='utf-8') as f:
            m = json.load(f)
        m['path'] = os.path.join(HERE, 'helper.bat')
        _write(path, json.dumps(m, indent=4).encode())


def tidy():
    """Once the Python of python.txt runs: the older ones away (one still in use by another browser's helper: next
    time), and aniroll-discord.bat, the line for auto-update on/off, on to helper.bat"""
    try:
        with open(os.path.join(HERE, 'python.txt'), encoding='ascii') as f:
            now = f.read().strip()
    except OSError:
        return
    if os.path.basename(os.path.dirname(sys.executable)) != now:
        return
    for d in os.listdir(HERE):
        if (d == 'python' or d.startswith('python-')) and d != now and os.path.isdir(os.path.join(HERE, d)):
            shutil.rmtree(os.path.join(HERE, d), ignore_errors=True)
    # Shorter than the line it replaces: a helper still running from the old .bat ends at its close, not in new text
    bat = os.path.join(HERE, 'aniroll-discord.bat')
    line = b'@call "%~dp0helper.bat" %*\r\n'
    try:
        with open(bat, 'rb') as f:
            if f.read() == line:
                return
        _write(bat, line)
    except OSError:
        pass


if __name__ == '__main__':
    # Chrome & co. pass the extension's origin (chrome-extension://…/), Firefox the path of the host manifest
    # and the extension id. Started any other way there is nothing to do: install.ps1 sets it up.
    if any(a.startswith('chrome-extension://') or a.endswith('.json') for a in sys.argv[1:]):
        threading.Thread(target=lambda: (tidy(), self_update()), daemon=True).start()
        run_host()
    elif sys.argv[1:2] == ['auto-update']:
        sys.exit(set_auto_update(''.join(sys.argv[2:])))
    else:
        print('AniRoll for Discord %s. Set it up with the line from AniRoll → Settings → Discord.' % VERSION)
