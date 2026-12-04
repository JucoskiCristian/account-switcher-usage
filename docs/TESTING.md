# Manual test plan

Unit tests cover the logic with fake storage. These checks need a real machine, real Claude Code and two accounts (A and B). Run them on macOS and on Windows before each release, and after Claude Code releases that touch login.

Use a fresh VS Code profile (`code --profile cas-test`) and keep the **Claude Accounts** log open.

## 1. Basics

- [ ] With A logged in, the status bar shows A's email within a few seconds of startup.
- [ ] Click the status bar: the side bar panel opens. Press **Save** on the account marked *In use, not saved* and give it a name: the status bar shows the name.
- [ ] Panel → **+ New**: a terminal opens with `claude auth login`, the browser opens, log in as B. The notification reports B was added; **A is still active**, and `claude` in a normal terminal still works as A.
- [ ] Switch to B: the status bar shows B. In a new terminal, `claude auth status` reports B and a prompt works.
- [ ] Switch back to A: same checks.

## 2. Token rotation

- [ ] Use A until Claude Code refreshes its token (or set `expiresAt` in the past in a copy to force it). Within a couple of minutes the log says "Saved refreshed tokens for A".
- [ ] Switch to B and back to A after a day: A works without logging in again.

## 3. Running sessions

- [ ] With a `claude` session open as A, switch to B. Note whether the open session moves to B by itself (within ~30 s) or needs a restart. Update the README if the behavior changed.

## 4. Safety

- [ ] Run `/login` as B inside a `claude` session while A is active and saved. A's saved login must **not** receive B's tokens (switch to A afterwards: it must still be A). The extension should offer to save B.
- [ ] Two VS Code windows: switching in one updates the status bar in the other.
- [ ] Remove a saved account: Claude Code stays logged in.
- [ ] Lock the macOS keychain (`security lock-keychain`) and switch: a clear "keychain is locked" error appears and nothing changes.
- [ ] Turn `claudeAccounts.verifyIdentityOnline` off and repeat section 1 with the network disconnected.
- [ ] Windows: set `CLAUDE_CODE_FORCE_WINDOWS_CREDMAN=1` for VS Code; the status bar reports the unsupported storage and no file is modified.

## 5. Other setups

- [ ] `CLAUDE_CONFIG_DIR` set to a custom folder (both through the environment and through `claudeAccounts.configDir`).
- [ ] Remote SSH or WSL: the extension runs on the remote side and switches the remote login.
- [ ] Windows with Claude Code installed by the native installer (`claude.exe`) and by npm (`claude.cmd`).

## Usage

- [ ] The active account is always open in the panel; its numbers match `/usage` in Claude Code.
- [ ] Opening another account shows its limits; reopening it within 5 minutes makes no new request.
- [ ] With an expired saved login, or offline, the last reading and its age are shown and switching still works.
- [ ] Leave the window focused without running `/usage`: within about 5 minutes of the last reading the status bar updates on its own. An unfocused window makes no request.
- [ ] `claudeAccounts.fetchUsage: false`: only readings Claude Code made are shown.
- [ ] Panel and status bar are readable in a light, a dark and a high contrast theme, and the panel works with the keyboard.
