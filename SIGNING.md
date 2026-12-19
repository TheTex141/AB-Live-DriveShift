# Code signing: removing the "malware" and "dangerous file" warnings

The build workflow signs the installers automatically once these GitHub secrets exist. Add them under **Settings → Secrets and variables → Actions → New repository secret**. Until then, it builds unsigned exactly as it does today.

## macOS: Developer ID + notarisation
1. Join the **Apple Developer Program**: https://developer.apple.com/programs/ (US$99/year).
2. In Xcode → Settings → Accounts → Manage Certificates, create a **Developer ID Application** certificate. Or do it at developer.apple.com → Certificates.
3. In Keychain Access, right-click that certificate → **Export** as a `.p12` file and set a password.
4. Create an app-specific password at https://appleid.apple.com → Sign-In and Security → App-Specific Passwords.
5. Add these secrets:

| Secret | Value |
|---|---|
| `MAC_CERT_P12` | the .p12 file as base64: `base64 -i cert.p12 \| pbcopy` |
| `MAC_CERT_PASSWORD` | the .p12 export password |
| `APPLE_ID` | your Apple ID email |
| `APPLE_APP_SPECIFIC_PASSWORD` | the app-specific password |
| `APPLE_TEAM_ID` | the 10-character Team ID (developer.apple.com → Membership) |

## Windows: code-signing certificate
Buy an OV code-signing certificate (from Sectigo, Certum, SSL.com, etc.) and export it as a `.pfx` file.

| Secret | Value |
|---|---|
| `WIN_CERT_PFX` | the .pfx file as base64 |
| `WIN_CERT_PASSWORD` | the .pfx password |

Some newer certificates only come on a hardware token or as a cloud service (for example Azure Trusted Signing), and can't be exported as a .pfx file. If yours is one of those, the build needs a different setup, which can be added.

Even with signing, Chrome and SmartScreen may keep warning for the first few weeks, until enough people have downloaded the app to build up a reputation.

After adding the secrets, raise the version number to publish a new release with signed installers.
