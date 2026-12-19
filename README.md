# AB LIVE DriveShift
Two-pane app that copies files between two Google Drive accounts.

**Download:** [latest release](https://github.com/TheTex141/AB-Live-DriveShift/releases/latest). The app updates itself: it checks when it opens and every 4 hours, downloads in the background, and installs when you close it or press **Restart now**. It never restarts on its own or during a transfer. Press the version number to check by hand.

- `npm install && npm start` runs it. `npm test` runs the tests against a simulated Google Drive.
- Every push to `main` builds the Mac and Windows installers. Raise `version` in package.json to publish a new release.

**How it copies:** the receiving account gets temporary view access to each item you picked, and Google copies it server-side. The access is then removed. If sharing is blocked, or the file belongs to someone else, the file goes through your computer instead. Nothing is ever deleted or overwritten in either Drive.

**Doesn't come across:** sharing settings, comments, version history, Google Sites and My Maps. Copies of Google files get new links.

Sign-ins are stored encrypted using the macOS Keychain or Windows data protection.
