// Runs on the build machines after packaging: install the last released version, then update it with the installer just built.
//   node test/update.js <path to the install module>
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), { execFileSync } = require('child_process');
const MOD = path.resolve(process.argv[2]), U = require(MOD), NAME = require('../package.json').build.productName;
if (process.argv[3] === 'swap') {                     // stands in for the running app: start the update, then exit
  const a = JSON.parse(process.argv[4]); console.log(U.install(a.file, { getPath: () => a.exe }, a.fl, false)); process.exit(0);
}
const dist = path.join(__dirname, '..', 'dist'), find = (re) => path.join(dist, fs.readdirSync(dist).find(n => re.test(n)));
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-')), wait = (s) => new Promise(r => setTimeout(r, s * 1000));
const until = async (ok, what) => { for (let i = 0; i < 180; i++) { if (ok()) return; await wait(1); } throw new Error('Timed out: ' + what); };
const swap = (o, env) => execFileSync(process.execPath, [__filename, MOD, 'swap', JSON.stringify(o)], { stdio: 'inherit', env: { ...process.env, ...env } });
(async () => {
  if (process.platform === 'darwin') {
    const app = path.join(T, NAME + '.app'), dmg = path.join(T, 'new.dmg'); fs.copyFileSync(find(/universal\.dmg$/), dmg);
    execFileSync('ditto', [path.join(dist, 'mac-universal', NAME + '.app'), app]); fs.writeFileSync(path.join(app, 'OLD'), '');
    const exe = path.join(app, 'Contents', 'MacOS', NAME); if (U.blocked({ getPath: () => exe }, 'mac')) throw new Error('reported as blocked');
    swap({ file: dmg, exe, fl: 'mac' }); await until(() => !fs.existsSync(dmg), 'Mac swap');
    if (fs.existsSync(path.join(app, 'OLD')) || fs.readdirSync(T).some(n => /\.(old|new)$/.test(n))) throw new Error('old version left behind');
    execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' }); console.log('update ok: Mac app replaced');
  } else if (process.platform === 'win32') {
    const p = path.join(T, 'Portable App.exe'), n = path.join(T, 'new.exe'); fs.writeFileSync(p, 'old'); fs.copyFileSync(find(/win-portable\.exe$/), n); const size = fs.statSync(n).size;
    swap({ file: n, fl: 'win-portable' }, { PORTABLE_EXECUTABLE_FILE: p }); await until(() => fs.statSync(p).size === size && !fs.existsSync(n), 'portable swap'); console.log('update ok: portable app replaced');
    const asar = () => [path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles].map(r => path.join(r, NAME, 'resources', 'app.asar')).find(f => fs.existsSync(f)) || '';
    execFileSync('gh', ['release', 'download', '-R', process.env.GITHUB_REPOSITORY, '-p', '*win-x64.exe', '-D', T], { stdio: 'inherit' });
    swap({ file: path.join(T, fs.readdirSync(T).find(f => /win-x64\.exe$/.test(f))), fl: 'win' }); await until(asar, 'old version'); await wait(8);
    fs.writeFileSync(asar(), 'old'); swap({ file: find(/win-x64\.exe$/), fl: 'win' }); await until(() => asar() && fs.statSync(asar()).size > 10000, 'installer'); console.log('update ok: installed app updated from the last release', asar());
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
