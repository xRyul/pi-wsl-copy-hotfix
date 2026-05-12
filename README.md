# pi-wsl-copy-hotfix

Fixes `/copy` under WSL. After pi 73.1 running `/copy` and then trying to paste, would paste nothing. This fixes that.   

---

Persistent `/copy` clipboard hotfix for [pi](https://github.com/earendil-works/pi-mono) on WSL.

## Why this exists

On WSL, pi's built-in `/copy` can report `Copied last agent message to clipboard` while normal Ctrl+V still pastes the previous clipboard contents. The failure is confusing because the command looks successful from inside pi, but the clipboard used by Windows apps or Windows Terminal may not have been updated.

Two related problems have been observed:

- The Wayland path can report success before `wl-copy` has fully published the clipboard contents.
- On WSL, `wl-copy` can update the Linux/Wayland clipboard while the user's actual paste target reads from the Windows clipboard.

This extension is a user-space workaround that survives `pi update`. It does not patch files inside the installed pi package.

## What it does

When you type `/copy` and press Enter, the extension intercepts the submit before pi's built-in `/copy` handler runs. It copies the last assistant message to the Windows clipboard via PowerShell/WinForms and also to the Wayland clipboard via `wl-copy` when available. It verifies clipboard contents before reporting success.

A manual fallback command is also registered:

```text
/copy-hotfix
```

## Install

Install directly from GitHub with pi:

```bash
pi install git:github.com/xRyul/pi-wsl-copy-hotfix
```

Then restart pi, or run:

```text
/reload
```

You can also try it for a single run without installing:

```bash
pi -e git:github.com/xRyul/pi-wsl-copy-hotfix
```

## Requirements

For WSL clipboard support, this expects:

- `powershell.exe` available from WSL
- `wl-copy` and `wl-paste` for Wayland clipboard support

On Ubuntu/WSL, install the Wayland tools with:

```bash
sudo apt install wl-clipboard
```

## Usage

Use pi normally:

```text
/copy
```

If another extension or terminal setup prevents interception, use the explicit fallback command:

```text
/copy-hotfix
```

## Notes

This is intentionally narrow. It only changes copy behavior for the last assistant message. It does not modify image paste handling.

The extension registers `/copy-hotfix` and also intercepts `/copy` at the terminal input layer because pi handles built-in slash commands before extension slash commands. Registering another command named `/copy` would not reliably override the built-in command.

## Uninstall

```bash
pi remove git:github.com/xRyul/pi-wsl-copy-hotfix
```

Restart pi or run `/reload` after uninstalling.

## Security

Pi extensions run with your user permissions. Review the source before installing any third-party pi package.
