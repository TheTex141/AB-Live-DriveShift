// Ad-hoc sign the macOS app when no real Developer ID is configured.
// Apple Silicon Macs refuse to open an app with no signature at all.
'use strict';
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (process.env.CSC_LINK) return;                    // real signing happens later
  if (/-temp$/.test(context.appOutDir)) return;        // per-arch halves of a universal build: sign the merged app only
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const ent = path.join(__dirname, 'entitlements.mac.plist');
  console.log(`  • ad-hoc signing  ${appPath}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--entitlements', ent, appPath], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'inherit' });
};
