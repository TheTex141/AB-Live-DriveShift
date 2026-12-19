'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const call = ch => async (...a) => { const r = await ipcRenderer.invoke(ch, ...a); if (r.err) throw new Error(r.err); return r.ok; };
const api = {};
for (const k of ['start', 'setClient', 'pickClient', 'connect', 'cancelConnect', 'disconnect', 'about', 'list', 'mkdir', 'scan', 'go', 'stop', 'resume', 'report', 'open', 'version', 'checkUpdate', 'updateState', 'installUpdate']) api[k] = call(k);
api.on = (ch, fn) => { if (['log', 'progress', 'finished', 'scan', 'update'].includes(ch)) ipcRenderer.on(ch, (e, d) => fn(d)); };
contextBridge.exposeInMainWorld('ds', api);
