# Changelog

## 0.1.3 (preview)

- The usage in the status bar now updates on its own, at most every 5 minutes while the window is focused. Before, it waited for `/usage` in Claude Code.

## 0.1.2 (preview)

- New side bar icon with two people, like the store icon.
- The panel now uses the background color of dark themes instead of near black.
- Screenshots in several themes.

## 0.1.1 (preview)

- New orange icon.

## 0.1.0 (preview)

- Status bar item with the active Claude Code account.
- Side bar panel with the saved accounts: switch, rename, remove, save and add.
- 5-hour and weekly limits of each account in the panel, and of the active account in the status bar, with the context size. It can be hidden or moved to the right, from the settings or the panel's menu.
- Save, add (isolated login), switch, rename and remove accounts.
- Background saving of refreshed tokens, with protection against `/login` races.
- Optional identity check against `api.anthropic.com`.
- macOS Keychain, Windows and Linux credentials file; Windows Credential Manager detected and refused.
- English and Brazilian Portuguese.
