# macOS and Windows Plan

## Goal and scope

Ship the same ALTWISP dictation workflow on Windows and macOS while keeping the published Windows path stable. Start with direct-download macOS builds, not the Mac App Store. Treat “backup option” as both another supported desktop platform and a portable backup of user settings and vocabulary; do not add cloud sync in the first release.

The first macOS release should support Apple Silicon and Intel Macs. Choose and document the minimum macOS version after testing the Electron and Python dependency stack on actual Macs. Build the Python worker on macOS for each target architecture; the Windows executable cannot be reused there. [PyInstaller requires a separate build on each OS](https://pyinstaller.org/en/latest/usage.html#supporting-multiple-operating-systems).

## Phase 1 — Separate shared and platform code

Keep the Electron dashboard, orb, IPC protocol, audio capture, Groq transcription, local Whisper, storage, dictionary, and snippets shared. Move Windows-only behavior behind small adapters: `native/hotkey.py`, `native/windows.py`, `native/typer.py`, data-directory selection in `native/config.py`, and the worker path and tray/window behavior in `electron/main.js`. Preserve the Windows Ctrl+Windows shortcut and `%LOCALAPPDATA%\ALTWISP` data. Add platform-neutral tests for the worker protocol and settings migration.

## Phase 2 — Mac interaction prototype

Use an Electron `globalShortcut` with a configurable, non-modifier-only Mac shortcut, initially `Command+Shift+Space`; show a clear conflict message if registration fails. Keep the tray start/stop action as a fallback. Test the shortcut across keyboard layouts and apps; Electron notes that registration can fail when another app owns a shortcut. [Electron globalShortcut](https://www.electronjs.org/docs/latest/api/global-shortcut).

Prototype a small macOS adapter for foreground-app identity and paste via Accessibility APIs, checking that the target app has not changed before inserting text. Preserve and restore clipboard text where possible; fall back to the Home transcript when insertion is blocked. Avoid making AppleScript the permanent paste path. Test editors, browsers, full-screen apps, multiple displays, and a sign-in launch.

Request microphone access with a useful `NSMicrophoneUsageDescription`; show current permission status and recovery steps after denial. Request Accessibility only when paste requires it, and explain the need in the UI. [Electron permission APIs](https://www.electronjs.org/docs/latest/api/system-preferences). Give macOS a conventional user-data directory and migrate no files silently.

## Phase 3 — Builds and backups

Add a macOS worker build script and architecture-specific `arm64` and `x64` DMGs in macOS CI jobs. Use GitHub-hosted Apple Silicon (`macos-15`) and Intel (`macos-15-intel`) runners; confirm these labels remain available to this private repository when implementation begins. Package the matching worker inside each app, add a macOS icon and Info.plist metadata, and verify both architectures on real hardware before considering a universal build. Keep Windows NSIS builds in their existing job.

Add Export/Import for settings, dictionary, and snippets, with optional history. Use a versioned format and test Windows-to-Mac import, duplicate entries, and restore after reinstall. Exclude API keys, temporary audio, and local model caches from the default backup; let users enter the API key again on the new device. Explain that an exported history file contains private text.

## Phase 4 — Release gate

Before public macOS distribution, obtain a Developer ID Application certificate and notarization credentials; sign the app and bundled worker, notarize and staple each DMG. macOS login-at-startup behavior should be checked on a signed, notarized build. [Electron signing guidance](https://www.electronjs.org/docs/latest/tutorial/code-signing), [login item behavior](https://www.electronjs.org/docs/latest/api/app#appsetloginitemsettingssettings-macos-windows).

The release gate is: clean install on Intel and Apple Silicon; microphone permission allowed and denied; cloud and local dictation; paste and fallback; orb visibility and responsiveness; shortcut conflict; sign-in restart; backup export/import; update over a prior build; uninstall; Gatekeeper and notarization checks. Run the existing Windows checks on the same commit. Publish Mac assets and checksums alongside the Windows installer only after those checks pass.

## Testing without an owned Mac

Do development and code review on Windows. Let GitHub Actions build the Mac worker and app, run Python/Node tests, inspect bundle contents and architecture, and upload private test artifacts. CI runners cannot prove that a physical microphone, macOS permission prompts, global shortcut, paste into another app, and the orb work in a normal signed-in desktop session.

Arrange access to at least one real Apple Silicon Mac for hands-on beta testing, through a trusted tester, borrowed Mac, or remote Mac with an interactive desktop and microphone. Obtain an Intel Mac tester for the Intel release, or defer that asset until tested. Give testers a checklist and collect results and diagnostics without collecting API keys or recordings. For installation testing, use a signed and notarized beta; without signing credentials, run the source directly on the test Mac first. Keep the GitHub repository private; testers need authorized access to private artifacts. GitHub-hosted macOS runner usage in a private repository draws from the owner's included minutes and may incur charges beyond the allowance. [Runner labels](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job), [billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions).

## First implementation slice

Begin with the platform adapter boundaries, macOS data path, and a Mac development run using the existing cloud transcription path. Confirm microphone capture, shortcut, paste, and orb on one Mac before adding DMG packaging or backup import. This reduces the risk of producing an installer for an app that cannot dictate.
