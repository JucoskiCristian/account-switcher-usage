# Security

This extension handles OAuth tokens that give full access to Claude accounts. This page describes what it does with them and what it protects against.

## Reporting a vulnerability

Please report privately through GitHub's **Security → Report a vulnerability** on this repository. Do not open a public issue. Expect a first answer within a week.

## What the extension stores, and where

| Data | Where | Protection |
|---|---|---|
| Saved logins (tokens + account details) | VS Code SecretStorage | Encrypted with an OS-held key: Keychain (macOS), DPAPI (Windows), libsecret/kwallet (Linux) |
| Last usage reading of each account (percentages and reset times) | VS Code globalState | Not secret (account and organization UUIDs, no tokens) |
| "Don't ask again" account IDs | VS Code globalState | Not secret (account UUIDs only) |
| Lock folder, temporary login folders | Extension global storage | Created with owner-only permissions; login folders are deleted after use and on next start |

SecretStorage is not part of Settings Sync, so saved logins never leave the machine.

## What it changes in Claude Code's files

- **Tokens**: only the `claudeAiOauth` and `organizationUuid` keys of Claude Code's credentials document. Other keys (for example MCP server logins) are preserved.
- **Account details**: only the `oauthAccount` key of `~/.claude.json`. The file is re-read immediately before writing and replaced atomically.
- Every write is read back and compared. If the comparison fails, or the account details cannot be written, the previous login is restored.
- Symlinks are never followed when reading or replacing these files. Files that are not valid JSON are never overwritten.

## Processes and network

- Child processes are started without a shell, with arguments as a list. On macOS, tokens reach `/usr/bin/security` through stdin. Only entries larger than ~2 KB fall back to command-line arguments, the same fallback Claude Code uses; they are then briefly visible to processes of the same user.
- The only network requests go to `https://api.anthropic.com`, with redirects refused:
  - `GET /api/oauth/profile` with the token being checked. Disable with `claudeAccounts.verifyIdentityOnline: false`.
  - `GET /api/oauth/usage` with the token of the account whose usage is shown: for the active account while the VS Code window is focused (and the usage is shown), when you open an account in the panel, or press Refresh. At most once per 5 minutes per account and window. Expired tokens are not sent, and tokens are never renewed. Disable with `claudeAccounts.fetchUsage: false`.
- The side bar panel is a web page with a Content Security Policy that only allows the extension's own script and style. It never receives tokens, and text is inserted as text, never as HTML.
- Transcripts in `<config folder>/projects` are read, locally, only to get the token counts and model of the last reply.
- No telemetry. No runtime dependencies: everything shipped is in this repository.

## Out of scope

Malware running as your user can read Claude Code's own credentials as easily as the extension's, so it is not part of the threat model. The same goes for anyone with physical access to an unlocked session.
