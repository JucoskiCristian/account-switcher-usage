import * as vscode from 'vscode';
import type { CurrentState } from '../core/switcher';
import { accountName } from '../core/types';
import { FOCUS_VIEW_COMMAND } from './accountsView';

export const SWITCH_COMMAND = 'claudeAccounts.switch';

export class AccountStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('claudeAccounts.status', vscode.StatusBarAlignment.Right, 100);

  constructor() {
    this.item.name = vscode.l10n.t('Claude Account');
    this.item.command = FOCUS_VIEW_COMMAND;
    this.item.text = '$(account) Claude';
    this.item.show();
  }

  showBusy(text: string): void {
    this.item.text = `$(sync~spin) ${text}`;
    this.item.backgroundColor = undefined;
  }

  showState(state: CurrentState, envOverride: string | undefined): void {
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.isTrusted = false;
    this.item.backgroundColor = undefined;

    if (!state.loggedIn || !state.account) {
      this.item.text = `$(account) ${vscode.l10n.t('Claude: signed out')}`;
      tooltip.appendMarkdown(vscode.l10n.t('Claude Code is not logged in.'));
    } else {
      const account = state.account;
      const name = accountName(account, state.saved?.label);
      this.item.text = `${state.tokensOwner ? '$(warning)' : '$(account)'} ${name}`;
      tooltip.appendMarkdown(`**${escape(name)}**\n\n`);
      if (account.emailAddress && account.emailAddress !== name) {
        tooltip.appendMarkdown(`${escape(account.emailAddress)}\n\n`);
      }
      if (account.organizationName) {
        tooltip.appendMarkdown(`${vscode.l10n.t('Organization: {0}', escape(account.organizationName))}\n\n`);
      }
      if (state.tokensOwner) {
        tooltip.appendMarkdown(
          `$(warning) ${vscode.l10n.t('Claude Code shows this account, but the active login belongs to {0}.',escape(accountName(state.tokensOwner.account, state.tokensOwner.label)))}\n\n`,
        );
      } else if (!state.saved) {
        tooltip.appendMarkdown(`$(info) ${vscode.l10n.t('Not saved yet. Click to open the panel and save it.')}\n\n`);
      }
    }
    if (envOverride) {
      tooltip.appendMarkdown(`\n\n$(warning) ${vscode.l10n.t('{0} is set, so Claude Code ignores the saved login.', envOverride)}`);
    }
    tooltip.appendMarkdown(`\n\n---\n\n${vscode.l10n.t('Click to open the accounts panel')}`);
    this.item.tooltip = tooltip;
    this.item.accessibilityInformation = { label: vscode.l10n.t('Claude account: {0}', this.item.text.replace(/\$\([^)]*\)\s*/g, '')) };
  }

  showError(message: string): void {
    this.item.text = '$(warning) Claude';
    this.item.tooltip = message;
    this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  }

  dispose(): void {
    this.item.dispose();
  }
}

function escape(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>$]/g, '\\$&');
}
