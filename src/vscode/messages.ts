import * as vscode from 'vscode';
import { isSwitcherError } from '../core/errors';

/** Turns any failure into a sentence for the user. Details go to the log, never tokens. */
export function describeError(err: unknown): string {
  if (!isSwitcherError(err)) {
    return vscode.l10n.t('Unexpected error: {0}', err instanceof Error ? err.message : String(err));
  }
  switch (err.code) {
    case 'NOT_LOGGED_IN':
      return vscode.l10n.t('Claude Code is not logged in. Run claude and use /login first.');
    case 'NO_ACCOUNT_INFO':
      return vscode.l10n.t('Claude Code is logged in, but its config does not say which account. Start claude once and try again.');
    case 'ACCOUNT_NOT_FOUND':
      return vscode.l10n.t('That saved account no longer exists.');
    case 'IDENTITY_MISMATCH':
      return vscode.l10n.t('The current tokens do not belong to the account Claude Code reports, so they were not saved. Log in again with /login and retry.');
    case 'CHANGED_DURING_READ':
      return vscode.l10n.t('Claude Code was updating its files. Try again in a few seconds.');
    case 'KEYCHAIN_LOCKED':
      return vscode.l10n.t('The macOS keychain is locked or denied access. Unlock it and try again.');
    case 'KEYCHAIN_TIMEOUT':
      return vscode.l10n.t('The macOS keychain did not answer in time. Check for a keychain prompt and try again.');
    case 'KEYCHAIN_FAILED':
      return vscode.l10n.t('The macOS keychain reported an error. See the log for details.');
    case 'WRITE_NOT_VERIFIED':
      return vscode.l10n.t('The login could not be written reliably, so nothing was changed. See the log for details.');
    case 'REFUSED_SYMLINK':
      return vscode.l10n.t('A Claude Code file is a symbolic link; for safety it was not modified.');
    case 'CONFIG_UNREADABLE':
      return vscode.l10n.t('The Claude Code config file is not valid JSON, so it was not modified.');
    case 'CREDENTIALS_UNREADABLE':
      return vscode.l10n.t('The Claude Code credentials are in an unexpected format, so they were not modified.');
    case 'UNSUPPORTED_STORAGE':
      return vscode.l10n.t('This Claude Code keeps its login in Windows Credential Manager, which is not supported yet.');
    case 'INVALID_CONFIG_DIR':
      return vscode.l10n.t('CLAUDE_CONFIG_DIR (or the claudeAccounts.configDir setting) must be an absolute path.');
    case 'LOCK_TIMEOUT':
      return vscode.l10n.t('Another VS Code window is switching accounts. Try again in a moment.');
  }
}
