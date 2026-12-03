# How it works

Claude Code has no public API for its login, so this extension follows what Claude Code itself does. The rules below were read from Claude Code 2.1.308 (macOS) and 2.1.335 (Windows). If a future version changes them, update `src/core/paths.ts` and `src/core/credentials.ts` and the matching tests.

## Where Claude Code keeps the login

**Config folder**: `CLAUDE_CONFIG_DIR`, or `~/.claude`.

**Account details**: the `oauthAccount` key of the global config. That file is `<config folder>/.config.json` if it exists and is not empty (legacy), otherwise `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json`.

**Tokens**: a JSON document with `claudeAiOauth` (access token, refresh token, expiry, scopes, plan), a top-level `organizationUuid`, and shared entries such as `mcpOAuth`.

| Platform | Location |
|---|---|
| macOS | Login keychain, generic password. Service `Claude Code-credentials`, account `$USER` (or `claude-code-user` if the name has unusual characters). Claude Code falls back to `.credentials.json` when the keychain fails. |
| Windows | `<config folder>\.credentials.json`. Being rolled out: Windows Credential Manager (`tengu_windows_credman` feature flag or `CLAUDE_CODE_FORCE_WINDOWS_CREDMAN=1`), in a chunked base64 format. Not supported yet; detected and refused. |
| Linux | `<config folder>/.credentials.json` |

When `CLAUDE_CONFIG_DIR` is set, the keychain service gets a suffix: `-` plus the first 8 hex digits of the SHA-256 of the folder path. `CLAUDE_SECURESTORAGE_CONFIG_DIR` overrides the folder used for the login only. With `CLAUDE_CODE_CUSTOM_OAUTH_URL`, names gain `-custom-oauth`.

On macOS Claude Code writes the keychain with `security -i`, sending `add-generic-password -U -a "<account>" -s "<service>" -X "<hex>"` on stdin (lines up to 4032 characters), and uses arguments only above that.

## Switching

1. Take a lock shared by all VS Code windows.
2. Read the live tokens and account. Save the live tokens under their account first, since Claude Code may have refreshed them (refresh tokens rotate, so an older copy may no longer work).
3. Write the target's `claudeAiOauth` and `organizationUuid` into the credentials document, keeping everything else, and read it back.
4. Write the target's `oauthAccount`. If this fails, restore the previous credentials.

Claude Code caches the keychain for about 30 seconds and watches `.credentials.json`, so running sessions may notice the switch; restarting them is the reliable way.

## Keeping saved logins fresh

Every few minutes, on window focus, and when Claude Code's files change, the extension compares the live tokens with the saved copy of the active account. A difference is saved only after it has been stable for 5 seconds with the config untouched: `/login` writes the new tokens a moment before the new account, and saving in between would put one account's tokens under another. When `verifyIdentityOnline` is on, the token's owner is also confirmed with `api.anthropic.com` before saving.

## Adding an account

`Add Account` creates an empty folder in the extension's storage and runs `claude auth login` directly (not through a shell, so shell profiles cannot change the environment) with `CLAUDE_CONFIG_DIR` pointing there. The new login lands in that folder, and on macOS in a keychain entry whose name is derived from it. The extension imports it, then deletes both. The active login is never touched, and nothing is logged out or revoked.

## Usage and context

**Limits** come from two places, and the newest reading wins:

- `cachedUsageUtilization` in the global config, which Claude Code writes for the active account. It names a person but not an organization, so it is ignored when two known accounts share the person.
- `GET /api/oauth/usage`, asked with the live token (active account) or the saved one (others). A saved token that has expired is not renewed: refresh tokens rotate, and renewing one could invalidate the saved login. The last reading is shown instead.

A window whose reset time has passed is shown as empty.

**Context** is the input size (`input_tokens` plus both cache counts) of the last main-conversation reply in the newest transcript of the open folders, under `<config folder>/projects`. The window size is not recorded there; it follows from the model, or from `claudeAccounts.contextWindow`.

Neither source is a public API. When one changes, the usage disappears and switching still works.
