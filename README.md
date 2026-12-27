# SkyPilot for Agnes Harness

SkyPilot adds full-duplex voice, a second pointer and desktop automation to Agnes Harness (AGH) on Apple silicon Macs running macOS 14 or later.

**The AGH plugin is the only maintained edition.** The native companion, gateway and AGH integration are developed and versioned together here. The standalone launcher and packaging scripts remain for historical reference. New builds and fixes target the plugin.

## Using SkyPilot

The plugin, gateway and native companion are available under the [MIT License](LICENSE). Third-party dependencies retain their own licenses.

Use a packaged AGH desktop build with [the companion integration](https://github.com/AgnesAI-Labs/agnes-harness/pull/946) and support for **signed Skypilot updates**. Earlier builds pinned to plugin 0.1.0 need one desktop upgrade. Official releases and self-builds using the standard desktop bundle and embedded Node can then accept compatible plugin updates through the market.

The plugin downloads the prebuilt companion from GitHub on first use. Confirm your local AGH build through macOS when prompted. A different AGH build or an unavailable approval record requires confirmation again. No publisher approval per machine or local compilation is needed. macOS handles screen recording and accessibility separately and may restrict the ad hoc, unnotarized app. See the [release checklist](agh-plugin/docs/market.md).

1. In a compatible AGH desktop build, enable the approved plugin and open **Settings → Models and Accounts → Specialized Models → SkyPilot**.
2. Keep Qwen as the default or select another Live provider, then choose an existing multimodal route or a manually configured execution model. SkyPilot remembers the saved settings and key for each provider separately for Live and manual execution.
3. Click the SkyPilot logo next to Settings to launch or focus the companion. Quit from the Dock to stop the session and its gateway.

AGH supplies Node.js. The plugin starts the gateway on demand and launches the companion through macOS LaunchServices. Screen content, prompts and enabled audio may be sent to the configured providers. See [configuration and privacy details](agh-plugin/README.md).

## Development

| Directory | Responsibility |
| --- | --- |
| [agh-plugin](agh-plugin/) | Plugin manifest, profile settings, model integration, gateway lifecycle and release tooling |
| [gateway](gateway/) | TypeScript session gateway, model adapters, tool execution and frame checks |
| [macos](macos/) | Swift companion, screen capture, accessibility, pointer, overlays and native packaging |

With Node.js 24.10 or later, build the plugin backend from this checkout.

```sh
npm ci --prefix gateway
npm --prefix agh-plugin run build
```

For a local macOS package, install the AGH desktop host and Swift 6.3 or later. Use a fresh output directory. The command stages the native archive under `macos/build/companion-local` and the plugin files in the specified directory. It leaves the installed app and user settings untouched.

```sh
npm --prefix agh-plugin run package:local -- "$PWD/macos/build/plugin-local"
```

The [integration checks](agh-plugin/docs/verification.md) use sibling checkouts of AGH and the plugin market. They require no separate checkout of the SkyPilot plugin.

## macOS permissions and shortcuts

On normal startup, SkyPilot requests any missing Accessibility and Screen Recording permissions, starting with Accessibility. Choose **Request macOS Permissions…** from the SkyPilot menu bar icon to reopen the guide in **System Settings → Privacy & Security**.
- **Screen & System Audio Recording** (required for `ScreenCaptureKit` screen awareness)
- **Accessibility** (required for `CGEvent` automation, `CGEventTap` physical interruption detection, and on-demand `AXUIElement` inspection)
- **Microphone** (prompted automatically when enabling voice mode)

| Shortcut | Action |
| :--- | :--- |
| `Option + Space` | Toggle floating Glass Launcher capsule |
| `Cmd + Q` | Quit SkyPilot when it’s the active app. You can also right-click its Dock icon and choose **Quit**. |
| `Cmd + Shift + .` | Emergency Stop (releases held inputs, halts automation, flushes voice, clears annotations) |
| `Esc` (double-press `< 500ms`) | Interrupt active automation / voice and clear all desktop annotations |

Skypilot can execute desktop actions directly, including sending, submitting and deleting. If you only want a draft, explicitly say “fill only, do not send.” Use the stop button or the emergency shortcut to interrupt.

## Single-app privacy and saved routines

Right-click the launcher orb or capsule background and choose **限定当前应用** to share only the current app's main window. System audio and app or URL launches are disabled in this mode. If the app exits, the window becomes unavailable or SkyPilot restarts, capture stays paused. Bring the desired window forward and choose **重新指定窗口**. Uncheck **限定当前应用** to resume desktop sharing.

To save a routine, bring the app forward and type a command into the launcher. Saving runs the task once with CUA. A successful run replaces any routine with the same name.

| Action | English | 中文 |
| --- | --- | --- |
| Save | `save routine prefs: click Settings then Cancel` | `保存流程 偏好：点击设置，然后点击取消` |
| Replay | `run routine prefs` | `运行流程 偏好` |

Routines support single left clicks on unique, named controls within one app. Typing, ambiguous targets and confirmations that cannot be reconstructed from a label are unsupported. Choose a non-sensitive name. The local SQLite record contains the name and each control's app bundle ID, Accessibility role and title. On replay, SkyPilot locates each control again without a model call. If a control is missing, CUA receives the current frame and that control's role and title for a single click. Safety checks still apply. User interruption, rejection or an app change stops the routine.
