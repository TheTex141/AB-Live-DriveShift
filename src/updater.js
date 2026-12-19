// In-app updater using GitHub Releases. Works without a paid Apple signature:
// the app downloads the new build itself (so macOS doesn't quarantine it), swaps it in and relaunches.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const REPO = 'TheTex141/AB-Live-DriveShift';

function parseVer(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  return m ? { nums: [+m[1], +m[2], +m[3]], pre: m[4] || '' } : null;
}
// true if b is newer than a
function isNewer(a, b) {
  const A = parseVer(a), B = parseVer(b);
  if (!A || !B) return false;
  for (let i = 0; i < 3; i++) if (A.nums[i] !== B.nums[i]) return B.nums[i] > A.nums[i];
  if (A.pre && !B.pre) return true;     // 1.0.0-beta → 1.0.0
  return false;
}

function flavour(platform = process.platform, env = process.env) {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return env.PORTABLE_EXECUTABLE_FILE ? 'win-portable' : 'win';
  return 'other';
}

function pickAsset(assets, fl) {
  const pats = { mac: /mac-universal\.dmg$/i, win: /win-x64\.exe$/i, 'win-portable': /win-portable\.exe$/i };
  const re = pats[fl];
  return re ? (assets || []).find(a => re.test(a.name)) || null : null;
}

async function checkLatest(fetchFn, current) {
  const res = await fetchFn(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AB-LIVE-DriveShift' }, cache: 'no-store'
  });
  if (!res.ok) throw new Error(`GitHub returned ${res.status} while checking for updates`);
  const rel = await res.json();
  const fl = flavour();
  const asset = pickAsset(rel.assets, fl);
  return {
    current, latest: String(rel.tag_name || '').replace(/^v/i, ''),
    newer: isNewer(current, rel.tag_name),
    notes: rel.body || '', url: rel.html_url, published: rel.published_at,
    asset: asset ? { name: asset.name, url: asset.browser_download_url, size: asset.size, sha256: (String(asset.digest || '').match(/^sha256:([0-9a-f]{64})$/i) || [])[1] || null } : null,
    flavour: fl
  };
}

async function download(fetchFn, url, dest, onProgress) {
  const res = await fetchFn(url, { redirect: 'follow', cache: 'no-store' });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  const reader = res.body.getReader();
  let got = 0, last = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise(r => out.once('drain', r));
      const now = Date.now();
      if (onProgress && (now - last > 150)) { last = now; onProgress({ got, total }); }
    }
  } finally {
    await new Promise(r => out.end(r));
  }
  if (total && got !== total) throw new Error('Download was incomplete — try again');
  onProgress && onProgress({ got, total: total || got });
  return dest;
}

function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

function verify(file, asset) {                       // right size, and the same SHA-256 GitHub published
  if (!fs.existsSync(file) || fs.statSync(file).size !== asset.size) return false;
  if (!asset.sha256) return true;
  const h = require('crypto').createHash('sha256'), fd = fs.openSync(file, 'r'), b = Buffer.alloc(4 << 20); let n;
  try { while ((n = fs.readSync(fd, b, 0, b.length, null)) > 0) h.update(b.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex') === asset.sha256.toLowerCase();
}
// null when this copy can replace itself, otherwise the reason it can't
function blocked(app, fl) {
  const writable = (d) => { try { fs.accessSync(d, fs.constants.W_OK); return true; } catch { return false; } };
  if (fl === 'mac') { const b = path.resolve(app.getPath('exe'), '..', '..', '..'); return b.endsWith('.app') && !/AppTranslocation|^\/Volumes\//.test(b) && writable(path.dirname(b)) ? null : 'Move AB LIVE DriveShift to your Applications folder so it can update itself.'; }
  if (fl === 'win-portable') return writable(path.dirname(process.env.PORTABLE_EXECUTABLE_FILE)) ? null : 'Move the portable app to a folder it can write to so it can update itself.';
  return fl === 'win' ? null : 'This copy can\u2019t update itself.';
}

// Returns { mode: 'restart' } if the app should quit now, or { mode: 'manual', file } if the user must finish it.
function install(file, app, fl, relaunch = true) {
  if (fl === 'mac') {
    const bundle = path.resolve(app.getPath('exe'), '..', '..', '..');
    const parent = path.dirname(bundle);
    let writable = !/AppTranslocation|\/Volumes\//.test(bundle) && bundle.endsWith('.app');
    try { fs.accessSync(parent, fs.constants.W_OK); } catch { writable = false; }
    if (!writable) return { mode: 'manual', file, reason: 'DriveShift is not running from a folder it can update (move it to Applications first).' };
    const script = path.join(os.tmpdir(), `driveshift-update-${Date.now()}.sh`);
    fs.writeFileSync(script, `#!/bin/bash
PID=${process.pid}
APP=${shq(bundle)}
DMG=${shq(file)}
LOG="$TMPDIR/driveshift-update.log"
exec >"$LOG" 2>&1
for i in $(seq 1 120); do kill -0 $PID 2>/dev/null || break; sleep 0.5; done
MNT=$(mktemp -d /tmp/driveshift.XXXXXX)
if ! hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$MNT" "$DMG"; then open "$DMG"; exit 1; fi
SRC=$(ls -d "$MNT"/*.app | head -1)
# copy the new version alongside first, so the working app is only swapped out once the new one is complete
rm -rf "$APP.old" "$APP.new"
if ditto "$SRC" "$APP.new" && mv "$APP" "$APP.old"; then
  if mv "$APP.new" "$APP"; then
    rm -rf "$APP.old"
    # follow the app's own name if it has changed since this copy was installed
    NEWNAME="$(dirname "$APP")/$(basename "$SRC")"
    if [ ! -e "$NEWNAME" ] && mv "$APP" "$NEWNAME"; then APP="$NEWNAME"; fi
  else mv "$APP.old" "$APP"; fi
fi
rm -rf "$APP.new"
xattr -cr "$APP" 2>/dev/null
hdiutil detach "$MNT" -quiet || hdiutil detach "$MNT" -force -quiet
rm -f "$DMG"
${relaunch ? 'open "$APP"' : ':'}
rm -f "$0"
`, { mode: 0o755 });
    spawn('/bin/bash', [script], { detached: true, stdio: 'ignore' }).unref();
    return { mode: 'restart' };
  }
  if (fl === 'win') {
    // electron-builder NSIS: /S = silent, --force-run = relaunch when done
    spawn(file, relaunch ? ['/S', '--force-run'] : ['/S'], { detached: true, stdio: 'ignore' }).unref();
    return { mode: 'restart' };
  }
  if (fl === 'win-portable') {
    const target = process.env.PORTABLE_EXECUTABLE_FILE;
    const script = path.join(os.tmpdir(), `driveshift-update-${Date.now()}.cmd`);
    fs.writeFileSync(script, [
      '@echo off',
      ':wait',
      `copy /y "${file}" "${target}" >nul 2>&1 || (timeout /t 1 /nobreak >nul & goto wait)`,
      `del "${file}" >nul 2>&1`,
      relaunch ? `start "" "${target}"` : 'rem',
      'del "%~f0"'
    ].join('\r\n'));
    spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return { mode: 'restart' };
  }
  return { mode: 'manual', file };
}

module.exports = { REPO, isNewer, parseVer, flavour, pickAsset, checkLatest, download, verify, blocked, install };
