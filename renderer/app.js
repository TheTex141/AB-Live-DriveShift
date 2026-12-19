'use strict';
const $ = s => document.querySelector(s);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter(k => k !== null && k !== undefined)); return n; };
const FOLDER = 'application/vnd.google-apps.folder';
const KIND = { document: 'DOC', spreadsheet: 'SHEET', presentation: 'SLIDE', form: 'FORM', drawing: 'DRAW', shortcut: 'LINK', site: 'SITE', map: 'MAP', script: 'SCRIPT' };
const size = b => { if (b === null) return 'unlimited'; b = Math.max(0, b); const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1000 && i < 4) { b /= 1000; i++; } return `${b >= 100 || !i ? Math.round(b) : b.toFixed(1)} ${u[i]}`; };
const num = n => n.toLocaleString('en-GB');
const plural = (n, w) => `${num(n)} ${w}${n === 1 ? '' : 's'}`;
const other = s => (s === 'a' ? 'b' : 'a');
const panes = { a: null, b: null };
const fresh = () => ({ info: null, path: [{ id: 'root', name: 'My Drive' }], items: [], sel: new Set(), load: 0, busy: false, err: '' });
let hasClient = false, running = false, connecting = null, issues = [];

function log(level, msg) {
  const box = $('#log'), atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
  box.append(el('div', { className: level }, el('time', { textContent: new Date().toLocaleTimeString('en-GB') }), msg));
  while (box.children.length > 500) box.firstChild.remove();
  if (atEnd) box.scrollTop = box.scrollHeight;
}
const tryit = async fn => { try { return await fn(); } catch (e) { log('err', e.message); } };
const here = p => p.path[p.path.length - 1];
const canDrop = side => panes[side].info && panes[side].path[0].id !== 'shared';

// ---------- panes ----------
function drawPane(side) {
  const p = panes[side], box = $(`.pane[data-side=${side}]`), old = box.querySelector('.fl'), top = old ? old.scrollTop : 0;
  box.replaceChildren();
  if (!p.info) {
    const wait = connecting === side;
    box.append(el('div', { className: 'blank' },
      el('h2', { textContent: side === 'a' ? 'Old account' : 'New account' }),
      el('p', { textContent: wait ? 'Finish signing in in your browser, then come back here.' : p.err || (side === 'a' ? 'Connect the Google account your files are in now.' : 'Connect the Google account you want them in.') }),
      wait ? el('button', { className: 'btn', textContent: 'Cancel', onclick: () => ds.cancelConnect() })
        : el('button', { className: 'btn primary', textContent: 'Connect account', disabled: !!connecting, onclick: () => hasClient ? connect(side) : setup(side) })));
    return buttons();
  }
  const i = p.info, shared = p.path[0].id === 'shared';
  box.append(el('div', { className: 'phead' }, el('span', { className: 'dot on' }),
    el('div', { className: 'who' }, el('div', { className: 'em', textContent: i.email, title: i.email }),
      el('div', { className: 'sp', textContent: i.limit === null ? `${size(i.used)} used` : `${size(i.limit - i.used)} free of ${size(i.limit)}` })),
    el('button', { className: 'btn xs', textContent: 'Disconnect', disabled: running, onclick: () => tryit(async () => { await ds.disconnect(side); panes[side] = fresh(); drawPane(side); }) })));
  const view = el('select', { className: 'view', ariaLabel: 'Which files to show', onchange: e => { p.path = [e.target.value === 'shared' ? { id: 'shared', name: 'Shared with me' } : { id: 'root', name: 'My Drive' }]; load(side); } },
    el('option', { value: 'root', textContent: 'My Drive' }), el('option', { value: 'shared', textContent: 'Shared with me' }));
  view.value = p.path[0].id;
  const crumbs = el('div', { className: 'crumbs' });
  p.path.forEach((c, n) => { if (n) crumbs.append('/'); crumbs.append(el('button', { textContent: c.name, title: c.name, onclick: () => { p.path.length = n + 1; load(side); } })); });
  box.append(el('div', { className: 'tools' }, view, crumbs,
    shared ? null : el('button', { className: 'btn xs', textContent: 'New folder', onclick: () => newFolder(side) }),
    el('button', { className: 'btn xs', textContent: 'Refresh', onclick: () => load(side) })));
  if (p.busy || p.err || !p.items.length) {
    box.append(el('div', { className: 'blank fl' }, el('p', { textContent: p.busy ? 'Loading…' : p.err || (shared ? 'Nothing has been shared with this account.' : 'This folder is empty. Drag files here from the other side.') })));
    return buttons();
  }
  const list = el('div', { className: 'fl' });
  const all = el('input', { type: 'checkbox', ariaLabel: 'Select everything here', checked: p.sel.size === p.items.length, indeterminate: p.sel.size > 0 && p.sel.size < p.items.length,
    onchange: e => { p.sel = new Set(e.target.checked ? p.items.map(f => f.id) : []); drawPane(side); } });
  list.append(el('div', { className: 'fr all' }, all, el('span'), el('span', { textContent: p.sel.size ? `${num(p.sel.size)} of ${num(p.items.length)} selected` : plural(p.items.length, 'item') }), el('span', { className: 'm', textContent: 'Size' }), el('span', { className: 'm', textContent: 'Changed' })));
  for (const f of p.items) list.append(row(side, f));
  box.append(list); list.scrollTop = top;
  buttons();
}
function row(side, f) {
  const p = panes[side], dir = f.mimeType === FOLDER, g = !dir && f.mimeType.startsWith('application/vnd.google-apps.');
  const ext = (f.name.match(/\.([a-z0-9]{1,5})$/i) || [])[1];
  const open = () => { p.path.push({ id: f.id, name: f.name }); load(side); };
  const toggle = () => { p.sel.has(f.id) ? p.sel.delete(f.id) : p.sel.add(f.id); drawPane(side); };
  const r = el('div', { className: 'fr' + (p.sel.has(f.id) ? ' sel' : ''), draggable: !running, ondblclick: dir ? open : null },
    el('input', { type: 'checkbox', checked: p.sel.has(f.id), ariaLabel: `Select ${f.name}`, onchange: toggle }),
    el('span', { className: 'k' + (dir ? ' dir' : g ? ' g' : ''), textContent: dir ? 'DIR' : g ? KIND[f.mimeType.split('.').pop()] || 'GOOG' : (ext || 'FILE').toUpperCase() }),
    dir ? el('button', { className: 'nm', textContent: f.name, title: f.name, onclick: open }) : el('span', { className: 'nm', textContent: f.name, title: f.name, onclick: toggle }),
    el('span', { className: 'm', textContent: f.size ? size(+f.size) : '' }),
    el('span', { className: 'm', textContent: f.modifiedTime ? new Date(f.modifiedTime).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '' }));
  r.ondragstart = e => {
    if (!p.sel.has(f.id)) { p.sel = new Set([f.id]); for (const x of r.parentNode.querySelectorAll('.fr:not(.all)')) { x.classList.toggle('sel', x === r); x.querySelector('input').checked = x === r; } buttons(); }
    e.dataTransfer.setData('text/x-driveshift', side); e.dataTransfer.effectAllowed = 'copy'; dragging = side;
  };
  r.ondragend = () => { dragging = null; clearDrop(); };
  if (dir) r.folder = f;
  return r;
}
let dragging = null;
const clearDrop = () => document.querySelectorAll('.drop').forEach(x => x.classList.remove('drop'));
for (const side of ['a', 'b']) {
  const box = $(`.pane[data-side=${side}]`);
  const folderAt = e => { const r = e.target.closest && e.target.closest('.fr'); return r && r.folder ? r : null; };
  box.ondragover = e => { if (dragging !== other(side) || !canDrop(side) || running) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; clearDrop(); (folderAt(e) || box).classList.add('drop'); };
  box.ondragleave = e => { if (!box.contains(e.relatedTarget)) clearDrop(); };
  box.ondrop = e => { if (dragging !== other(side) || !canDrop(side) || running) return; e.preventDefault(); const r = folderAt(e); clearDrop(); transfer(other(side), r ? r.folder : here(panes[side])); };
}
function buttons() {
  for (const [id, from] of [['#toB', 'a'], ['#toA', 'b']]) $(id).disabled = running || !panes[from].sel.size || !canDrop(other(from));
  $('#setupBtn').disabled = running;
}
async function load(side) {
  const p = panes[side], n = ++p.load;
  p.busy = true; p.err = ''; p.items = []; p.sel = new Set(); drawPane(side);
  try { const l = await ds.list(side, here(p).id); if (n !== p.load) return; p.items = l; }
  catch (e) { if (n !== p.load) return; p.err = e.message; }
  p.busy = false; drawPane(side);
}
async function refresh(side) { const p = panes[side]; if (!p.info) return; await tryit(async () => { p.info = await ds.about(side); }); await load(side); }
async function connect(side) {
  connecting = side; panes[side].err = ''; drawPane('a'); drawPane('b');
  try { panes[side] = { ...fresh(), info: await ds.connect(side) }; log('ok', `Connected ${panes[side].info.email}`); }
  catch (e) { panes[side].err = e.message; }
  connecting = null; drawPane('a'); drawPane('b');
  if (panes[side].info) load(side);
}

// ---------- dialogs ----------
let modalBack = null;
function modal(...kids) { if ($('#modal').hidden) modalBack = document.activeElement; $('#mbox').replaceChildren(...kids.filter(k => k)); $('#modal').hidden = false; const f = $('#mbox').querySelector('input,.btn.primary,.btn'); if (f) f.focus(); }
function closeModal() { $('#modal').hidden = true; if (modalBack && modalBack.isConnected) modalBack.focus(); }
document.addEventListener('keydown', e => {
  if ($('#modal').hidden) return;
  if (e.key === 'Escape') closeModal();
  if (e.key === 'Tab') { const f = [...$('#mbox').querySelectorAll('button:not(:disabled),input')]; const i = f.indexOf(document.activeElement);
    if (e.shiftKey ? i <= 0 : i === f.length - 1) { e.preventDefault(); f[e.shiftKey ? f.length - 1 : 0].focus(); } }
});
const link = (t, url) => el('button', { className: 'lk', textContent: t, onclick: () => ds.open(url) });
function setup(then) {
  const c = 'https://console.cloud.google.com/', err = el('p', { className: 'errt' });
  const li = (...k) => el('li', {}, ...k);
  modal(el('h3', { textContent: 'Google setup' }),
    el('p', { textContent: 'Google needs DriveShift to have its own free key. You do this once, in either account, and it takes about five minutes.' }),
    el('ol', {},
      li(link('Create a project', c + 'projectcreate'), '. Call it DriveShift, and keep it selected at the top of the page for the next steps.'),
      li(link('Open the Google Drive API page', c + 'apis/library/drive.googleapis.com'), ' and press Enable.'),
      li(link('Open Google Auth Platform', c + 'auth/overview'), ' and press Get started. Enter an app name and your email, and choose External.'),
      li(link('Open Audience', c + 'auth/audience'), ' and add both of your Google addresses under Test users.'),
      li(link('Open Clients', c + 'auth/clients'), ', press Create client, choose Desktop app, then Download JSON.')),
    el('p', { className: 'hint', textContent: 'When you connect, Google will say it hasn\'t verified the app. That\'s expected, because it\'s your own key. Press Continue and tick the Drive box. Google asks you to connect again after 7 days.' }),
    err,
    el('div', { className: 'mbtns' }, el('button', { className: 'btn', textContent: 'Close', onclick: closeModal }),
      el('button', { className: 'btn primary', textContent: 'Choose the JSON file', onclick: async () => {
        err.textContent = '';
        try { if (!await ds.pickClient()) return; hasClient = true; closeModal(); log('ok', 'Google key saved'); await restore(); if (then && !panes[then].info) connect(then); }
        catch (e) { err.textContent = e.message; }
      } })));
}
function newFolder(side) {
  const p = panes[side], inp = el('input', { ariaLabel: 'Folder name', placeholder: 'Folder name' }), err = el('p', { className: 'errt' });
  const ok = async () => { try { await ds.mkdir(side, here(p).id, inp.value); closeModal(); load(side); } catch (e) { err.textContent = e.message; } };
  inp.onkeydown = e => { if (e.key === 'Enter') ok(); };
  modal(el('h3', { textContent: 'New folder' }), inp, err, el('div', { className: 'mbtns' }, el('button', { className: 'btn', textContent: 'Cancel', onclick: closeModal }), el('button', { className: 'btn primary', textContent: 'Create folder', onclick: ok })));
}

// ---------- transfer ----------
async function transfer(from, dest) {
  if (running) return;
  const p = panes[from], items = p.items.filter(f => p.sel.has(f.id));
  if (!items.length) return;
  let live = true;
  const st = el('p', { textContent: 'Counting files…' });
  scanLine = s => { if (live) st.textContent = `Counting files… ${num(s.files)} so far`; };
  modal(el('h3', { textContent: 'Checking' }), st, el('div', { className: 'mbtns' }, el('button', { className: 'btn', textContent: 'Cancel', onclick: closeModal })));
  const mine = st;
  let r;
  try { r = await ds.scan({ from, items, dest: dest.id }); }
  catch (e) { live = false; if (mine.isConnected) st.textContent = e.message; return; }
  live = false;
  if ($('#modal').hidden || !mine.isConnected) return; // cancelled while counting
  const s = r.sum, dl = el('dl', { className: 'sumt' });
  const add = (k, v) => dl.append(el('dt', { textContent: k }), el('dd', { textContent: v }));
  add('From', r.from); add('To', `${r.to}, in ${dest.name}`);
  add('Copying', `${plural(s.files, 'file')} in ${plural(s.folders, 'folder')}, ${size(s.bytes)}`);
  add('Free space', size(r.free));
  const over = r.free !== null && s.bytes > r.free;
  modal(el('h3', { textContent: 'Ready to copy' }), dl,
    over ? el('div', { className: 'warnbox', textContent: `This needs ${size(s.bytes - r.free)} more space than the new account has. It will stop when the Drive is full.` }) : null,
    s.google ? el('p', { textContent: `${plural(s.google, 'Google file')} will get a new link, so anything pointing at the old link needs updating. Sharing and comments don't come across.` }) : el('p', { textContent: 'Sharing settings don\'t come across.' }),
    el('p', { className: 'hint', textContent: `Your originals stay where they are. While it copies, ${r.to} gets temporary view access to the items you picked. It's removed at the end.` }),
    el('div', { className: 'mbtns' }, el('button', { className: 'btn', textContent: 'Cancel', onclick: closeModal }),
      el('button', { className: 'btn take', textContent: 'Start copying', onclick: async () => {
        closeModal(); running = true; issues = []; $('#issues').hidden = $('#report').hidden = true; $('#stop').hidden = false; target = other(from); rate = [];
        drawPane('a'); drawPane('b'); log('info', `Copying ${plural(s.files, 'file')} to ${r.to}`);
        try { await ds.go(); } catch (e) { running = false; log('err', e.message); drawPane('a'); drawPane('b'); }
      } })));
}
let scanLine = null, target = 'b', rate = [];
ds.on('scan', s => scanLine && scanLine(s));
ds.on('log', d => log(d.level, d.msg));
const STATE = { running: 'Copying', waiting: 'Waiting for Google', stopping: 'Stopping', stopped: 'Stopped', error: 'Stopped early', done: 'Finished' };
ds.on('progress', s => {
  $('#prog').hidden = false;
  const n = s.done + s.converted + s.skipped + s.failed, now = Date.now();
  rate.push([now, n]); while (rate.length > 2 && now - rate[0][0] > 60e3) rate.shift();
  $('#pState').textContent = STATE[s.state];
  const parts = [`${num(n)} of ${num(s.total)} files`, `${size(s.bytes)} of ${size(s.totalBytes)}`];
  if (s.skipped) parts.push(`${num(s.skipped)} already there`);
  if (s.failed) parts.push(`${num(s.failed)} failed`);
  const dt = (now - rate[0][0]) / 60e3, per = dt > .1 ? (n - rate[0][1]) / dt : 0;
  if (s.state === 'running' && per >= 1) parts.push(`${num(Math.round(per))} files/min`);
  $('#pNums').textContent = parts.join('  ·  ');
  $('#pBar').style.width = (s.state === 'done' ? 100 : 100 * (s.total ? (n / s.total + (s.totalBytes ? s.bytes / s.totalBytes : n / s.total)) / 2 : 0)) + '%';
  $('#pNow').textContent = s.note || s.active.join('  ·  ');
  $('#resume').hidden = s.state !== 'waiting';
  $('#stop').disabled = s.state === 'stopping';
});
ds.on('finished', r => {
  running = false; issues = r.issues; $('#stop').hidden = true; $('#resume').hidden = true; $('#report').hidden = false;
  $('#issues').hidden = !issues.length; $('#issues').textContent = plural(issues.length, 'file') + ' to check';
  const s = r.summary;
  log(s.state === 'done' && !s.failed ? 'ok' : 'warn', `${STATE[s.state]}: ${num(s.done + s.converted)} copied, ${num(s.skipped)} already there, ${num(s.failed)} failed`);
  drawPane('a'); refresh(target);
});
$('#issues').onclick = () => modal(el('h3', { textContent: 'Files to check' }),
  el('p', { textContent: 'To retry failed files, run the same transfer again. Anything already copied is skipped.' }),
  el('div', { className: 'iss' }, ...issues.slice(0, 300).map(i => el('div', {}, el('b', { textContent: i.path }), i.detail)), issues.length > 300 ? el('div', { textContent: `${num(issues.length - 300)} more in the report` }) : null),
  el('div', { className: 'mbtns' }, el('button', { className: 'btn', textContent: 'Save report', onclick: () => tryit(ds.report) }), el('button', { className: 'btn primary', textContent: 'Close', onclick: closeModal })));
$('#report').onclick = () => tryit(ds.report);
$('#stop').onclick = () => ds.stop();
$('#resume').onclick = () => ds.resume();
$('#toB').onclick = () => transfer('a', here(panes.b));
$('#toA').onclick = () => transfer('b', here(panes.a));
$('#setupBtn').onclick = () => setup();

async function restore() {
  const r = await ds.start(); hasClient = r.client;
  for (const s of ['a', 'b']) { panes[s] = fresh(); panes[s].info = r[s]; panes[s].err = r.errors[s] || ''; drawPaneSafe(s); if (r[s]) load(s); }
}
const drawPaneSafe = s => { if (panes.a && panes.b) { drawPane('a'); drawPane('b'); } };
panes.a = fresh(); panes.b = fresh(); drawPane('a'); drawPane('b');
restore().then(() => { if (!hasClient) log('info', 'Connect an account to start. The first time, DriveShift walks you through a one-off Google setup.'); });

// ---------- updates ----------
let upd = null;
async function checkUpdates(manual) {
  if (manual) log('info', 'Checking for updates…');
  try {
    upd = await ds.checkUpdate();
    if (!upd.newer) { if (manual) log('ok', `You're on the latest version (${upd.current})`); return; }
    $('#tVer').textContent = upd.latest;
    $('#tMsg').textContent = `You have ${upd.current}.${upd.asset ? ` The download is ${size(upd.asset.size)}.` : ''} Your accounts stay connected, but macOS may ask for your Mac password once to unlock them.`;
    $('#toast').hidden = false;
  } catch (e) { if (manual) log('err', `Couldn't check for updates: ${e.message}`); }
}
ds.on('update', p => { $('#tBar').style.width = (p.total ? 100 * p.got / p.total : 0) + '%'; $('#tMsg').textContent = `${size(p.got)} of ${size(p.total)}`; });
$('#verBtn').onclick = () => checkUpdates(true);
$('#tLater').onclick = () => { $('#toast').hidden = true; };
$('#tNotes').onclick = () => ds.open(upd.url);
$('#tGo').onclick = async () => {
  if (running) { $('#tMsg').textContent = 'Wait for the transfer to finish, or stop it, then update.'; return; }
  $('#tGo').disabled = true; $('#tBarWrap').hidden = false;
  try { const r = await ds.installUpdate(); $('#tMsg').textContent = r.mode === 'restart' ? 'Installing. DriveShift will reopen in a moment.' : 'Move DriveShift to Applications, then finish the update from the window that opened.'; if (r.mode !== 'restart') $('#tGo').disabled = false; }
  catch (e) { $('#tMsg').textContent = e.message; $('#tGo').disabled = false; $('#tBarWrap').hidden = true; }
};
ds.version().then(v => { $('#verBtn').textContent = 'v' + v; $('#verBtn').title = 'Check for updates'; $('#verBtn').setAttribute('aria-label', `Version ${v}. Check for updates`); });
setTimeout(() => checkUpdates(false), 3000);
