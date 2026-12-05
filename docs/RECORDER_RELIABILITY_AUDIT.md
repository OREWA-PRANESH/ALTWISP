# ALTWISP recorder reliability audit

December 2, 2026

The review covered the Windows Electron shell, dashboard and recorder renderers, Python worker, hotkey, microphone, transcription, text processing, paste, SQLite, settings, installer and CI, and the separate website. The shipped demo-video composition, binary assets and vendored dependencies were outside the source review.

## What made the orb unreliable

| Finding | Effect | Change |
| --- | --- | --- |
| Two parts of the app owned visibility. Electron showed a native window, but the renderer started at zero opacity and waited for a state message to begin a 520 ms animation. | An OS-visible window could contain a transparent or barely visible orb. The former runtime test inspected geometry and passed without checking painted pixels. | The orb is visible on its first paint. Electron owns show/hide, and the renderer only consumes microphone levels. The new runtime checks actual captured color and alpha. |
| Overlay load failures were only logged. A renderer exit or a destroyed overlay had no recovery path. | Recordings could continue without an orb until the whole app restarted. | Recreate the window with bounded retries and apply the current recording state after load. The regression test crashes the renderer while listening. |
| Every state change reapplied the window bounds on the primary monitor. | Positioning could do unnecessary Windows work during recording and place the orb outside the monitor the user was looking at. | Set bounds on activation and display changes. Select the pointer's display on activation and keep that display for the recording. |
| The meter animated every visible frame, including silence, and updated border radius as well as transforms. | Continued rendering work with no useful visual change and stale meter values after loss of samples. | Animate transforms only while the level is changing or sound is present. Decay to the static orb when samples stop. |
| State mutations, event emission, and task submission could interleave. A microphone failure while stopping could publish idle before the queued finish ran. | A late listening/idle event could show or hide the orb at the wrong time, and the next recording could contend with the previous finish. | Order state transitions and queue insertion under the agent lock. Make microphone start cancellable and serialize PortAudio stream lifecycle operations. |
| The global chord could re-arm on a repeated modifier after another key cancelled it. | Windows shortcuts with extra keys could unexpectedly toggle dictation. | Keep the chord blocked until the modifiers release. |
| Worker spawn errors can occur without an exit event, and tray toggle failures were ignored. | The app could stop recovering, commands could time out, and a failed tray action gave no immediate feedback. | Handle the subprocess close event and pipe errors, reject pending commands, retry with the existing bounds, and surface tray action failure. The tooltip reflects the current worker state. |
| A dashboard reload or snapshot could overwrite newer live state, and navigation rebuilt enabled controls during processing. | Dashboard status and buttons could disagree with the actual recording state. | Prefer live state and reapply it after navigation updates the DOM. |
| The tray-only launch created a hidden dashboard that Chromium initially treated as visible. | The dashboard could paint and refresh data during worker and overlay startup. | Keep the renderer hidden on tray-only startup until the dashboard is opened. |
| Valid JSON with the wrong top-level shape could crash settings loading. A history write failure discarded a finished transcript from the result path. | Startup could lose the worker. A storage failure could also make successful transcription appear to fail. | Fall back to defaults for malformed settings, and publish a completed transcript even if history could not save it. |

The orb shows while opening the microphone and listening. Transcription, formatting and insertion happen after capture ends and are shown in the dashboard and tray status. The wait for text after stopping is independent of the orb's initial paint.

## Remaining findings and priorities

### 1. Hotkeys, audio and windowing

| Priority | Finding and impact | Source |
| --- | --- | --- |
| High | The chord is hard-coded, triggers on release, and depends on the global keyboard hook receiving both releases. A missed key-up, a conflict with Windows or another hook, desktop changes, or resume can prevent activation. The worker does not independently verify that keyboard events are still reaching its hook. | [Hotkey](../electron-app/native/hotkey.py), [worker startup](../electron-app/native/agent.py) |
| High | Microphone choice is saved as a PortAudio device index. Device changes can make it stale or point it at a different endpoint. Capture opens a fresh device at fixed 16 kHz mono each time. The open can wait on the driver, and a failed or stalled stream has no independent recovery watchdog. | [Settings](../electron-app/native/config.py), [audio capture](../electron-app/native/audio_manager.py) |
| High | The audio callback allocates/copies data, computes RMS, can log device warnings, and eventually reaches an IPC write under the agent lock. If that pipe backs up, user commands and microphone work can stall together. The maximum duration is enforced by received frames, so it cannot recover a stream that stops delivering callbacks. | [Audio callback](../electron-app/native/audio_manager.py), [worker events](../electron-app/native/agent.py) |
| Medium | A fixed RMS floor and gain apply to every microphone. A recording can register a click as activity, or reject quiet speech. Microphone Settings uses an average over two seconds while dictation uses a peak, so their feedback can disagree. | [Audio levels](../electron-app/native/audio_manager.py), [worker microphone test](../electron-app/native/agent.py) |
| Medium | Activation uses the pointer monitor because the worker does not pass the target monitor. Keyboard-focused apps can be on another monitor. Exclusive/fullscreen, competing topmost windows, virtual desktops and resume still need physical testing. | [Recorder window](../electron-app/electron/recorder-overlay.js) |
| Medium | The microphone test runs in the worker command-reading loop. A slow driver can delay unrelated command replies and Electron's quit request. The shell has a command timeout and quit deadline, but neither cancels an in-flight microphone operation within the worker. | [Worker commands](../electron-app/native/agent.py), [Electron IPC](../electron-app/electron/main.js) |

### 2. Stop-to-text latency, insertion and recovery

| Priority | Finding and impact | Source |
| --- | --- | --- |
| High | Stop-to-text is sequential. Audio is assembled and written to disk after stop, then transcribed, optionally cloud-formatted, stored, and pasted. Long recordings increase allocation, disk work and upload time. Cloud retries and polish stretch worst-case waits. | [Audio capture](../electron-app/native/audio_manager.py), [transcription](../electron-app/native/transcriber.py), [cloud client](../electron-app/native/cloud.py), [text processing](../electron-app/native/llm_processor.py) |
| High | Local Whisper loads or downloads on first use. Large models run on CPU and can block the single dictation executor for a long time. There is no model progress, readiness indication or in-app cancellation for the transcribing stage. | [Local inference](../electron-app/native/transcriber.py), [worker](../electron-app/native/agent.py) |
| High | A failed WAV exists only as an in-memory retry pointer and is discarded on the next recording. An abrupt exit can strand a WAV in the temp directory. A retry also uses current settings and does not attempt the original paste. | [Retry and cleanup](../electron-app/native/agent.py), [temporary files](../electron-app/native/audio_manager.py), [privacy notes](PRIVACY.md) |
| High | Auto-paste checks the foreground window, not the focused field. It cannot confirm the target accepted a paste. The clipboard helper restores text only and uses fixed waits that can run too short for slow apps. | [Paste](../electron-app/native/typer.py), [Windows calls](../electron-app/native/windows.py) |
| Medium | If the dashboard renderer is reloaded or crashes, the last transcript may be lost when Save history is off. A failed paste can then leave no recovery copy. | [Result delivery](../electron-app/electron/main.js), [dashboard](../electron-app/renderer/app.js) |
| Medium | Dictation allows long recordings, builds a full in-memory sample array and reads the entire encoded audio file again for the cloud upload. There is no size-aware compression or upload limit check before sending. | [Recording options](../electron-app/native/config.py), [audio buffer](../electron-app/native/audio_manager.py), [upload](../electron-app/native/transcriber.py) |
| Medium | Snippet and dictionary rules run in sequence, so an expansion can match another rule. Cloud polish can further change exact snippets or corrected names. Polish failure silently returns the original text except for a worker diagnostic. | [Text processing](../electron-app/native/llm_processor.py), [vocabulary](../electron-app/native/storage.py) |
| Medium | There is no structured per-stage timing or distinct diagnostics for hook, native show, first paint, mic readiness, transcription, polish and paste. Timeout and health signals are also split between the worker error stream, the dashboard toast, and tray status. | [Electron shell](../electron-app/electron/main.js), [worker](../electron-app/native/agent.py) |

### 3. Storage, settings, release and website

| Priority | Finding and impact | Source |
| --- | --- | --- |
| Medium | History search only covers the latest 80 rows. Statistics rescan saved transcripts after writes invalidate the cache, and every full dashboard snapshot retrieves history and all vocabulary. Growth will make cache misses and UI delivery more expensive. | [Storage](../electron-app/native/storage.py), [snapshots](../electron-app/native/agent.py), [history](../electron-app/renderer/app.js) |
| Medium | Legacy settings exist for a configurable hotkey, paste-last hotkey and automatic deletion, but those controls are not wired into the runtime. Clearing rows is not secure erasure, and local configuration and history are plaintext as documented. | [Settings fields](../electron-app/native/config.py), [storage](../electron-app/native/storage.py), [privacy notes](PRIVACY.md) |
| Medium | The Windows login setting is persisted separately from the actual OS registration. If registration fails, the stored UI value can disagree with Windows. Developer builds can invoke the same login registration path as installed builds. | [Electron login registration](../electron-app/electron/main.js), [settings writes](../electron-app/native/config.py) |
| Medium | GitHub CI runs Node tests, including isolated hotkey tests, but omits the rest of the Python suite, Electron runtime checks, and installed-build smoke tests. Build-time Python dependencies use ranges, so repeated builds can resolve different libraries. | [CI](../.github/workflows/ci.yml), [release](../.github/workflows/release.yml), [worker requirements](../electron-app/requirements-worker.txt) |
| High | The lockfile's dependency audit reports 1 critical, 4 high and 7 moderate findings, including a high finding for the shipped Electron 44.4.5. Testing the lockfile with Electron 44.11.6 removed the Electron finding, but repeated binary download timeouts prevented validating that runtime. The recorder fix keeps the existing runtime. Fix the release dependency gate and validate an updated Electron build before publication. | [Dependency lockfile](../electron-app/package-lock.json), [Electron 44.11.6](https://releases.electronjs.org/release/v44.11.6) |
| Medium | The app checks release metadata but updating is manual. An older installed executable continues to run older code after a source-only fix. A one-file Python worker also has startup extraction/import work before any hotkey can be registered. | [Updates and launch](../electron-app/electron/main.js), [worker build](../electron-app/scripts/build-worker.ps1) |
| Low | The marketing homepage assumes the GSAP CDN is available. If it fails, the script aborts and CSS-initialized reveal content remains hidden. The homepage also creates a new tween on each pointer move and has two theme paths that can disagree. The how-it-works page already checks for GSAP and reduced motion. | [Homepage script](../site/app.js), [theme cycle](../site/theme-transition.js), [homepage styles](../site/styles.css), [how it works](../site/how-it-works.js) |

## System design priorities

The running app now has two paths after the worker accepts a start request.

```mermaid
flowchart LR
    Input["Hotkey release or tray toggle"] --> Agent["Python recording state"]
    Agent --> Main["Electron window controller"]
    Main --> Orb["Native show and first orb paint"]
    Agent --> Mic["Microphone opens"]
    Mic --> Meter["Level samples"]
    Meter --> Orb
    Stop["Stop or recording limit"] --> Capture["Finalize capture"]
    Capture --> STT["Transcribe"]
    STT --> Polish["Apply vocabulary and optional polish"]
    Polish --> Result["Paste and publish transcript"]
```

1. Keep recording and presentation independent. Give each capture a session ID and let the worker own its transitions. Let Electron own visibility and replay current state on recovery. Deliver volume over a latest-value channel so delayed frames are disposable and never block capture. Report microphone errors in the background tray flow as well as in Settings.
2. Time the paths separately. Record hotkey release to native show, native show to first painted frame, mic-open request to first sample, then stop to WAV ready, STT, polish, paste attempt and result. Compare cold and warm runs with the same backend and input. Keep timing logs free of audio, transcripts and credentials.
3. Improve cancellation and recovery before pursuing streaming STT. Test unplug, slow open, card/driver changes, wake from sleep and worker exit. Identify microphones by a stable endpoint where available. Add a bounded recovery policy for failed audio and a bounded diagnostic log. Surface actions for conflicts, download progress, and failed paste.
4. Exercise real entry points in release validation. Run the full Python suite and the Electron overlay and dashboard runtime suites in CI. Run an installed-build checklist per release for physical Ctrl+Windows, background login, monitor changes, sleep/resume, and paste into supported targets. Run long and short dictation timing on local and cloud backends separately.

## Verification on this Windows machine

- The final overlay test completed 100 warm activations with painted orb pixels on every cycle. Time from the controller's start event to first captured orb pixels was 7.6 ms median, 14.9 ms p95 and 27.8 ms maximum. Cold page activation, stable bounds at fractional DPI, microphone-level animation and decay, no focus steal, and recovery after a deliberate renderer crash passed. Timing ends when Electron captures the first compositor frame.
- The last two source-app smoke runs opened the real default microphone. The IPC toggle took 5.5–7.5 ms to native show and 353.8–379 ms to observing the worker in the listening state. These are two measurements from a single machine and device.
- The Node suite (17 tests), Python suite (27 tests), dashboard runtime, and source app runtime passed. The rebuilt worker passed protocol and microphone checks. The real packaged executable in a disposable profile started with its dashboard hidden, opened the default microphone, and shut down cleanly during capture. No test recording was transcribed or sent to the cloud.
- The unsigned local NSIS installer passed archive verification. The default bundler's 7-Zip executable exited abnormally on the initial attempt, so the local candidate was built using the x64 7-Zip already bundled with the project's build dependencies. It uses the existing Electron 44.4.5 runtime. The installer was built in a separate output directory and the packaged app ran against a disposable profile.
- The final synthetic native paste succeeded into a focused Electron text area and restored the prior clipboard text. An earlier run exercised the foreground refusal path. Changed-target protection also passed. Physical Ctrl+Windows, reboot/sign-in, sleep or resume, multiple real monitors, an actual install/upgrade, and live transcription latency remain unverified.
