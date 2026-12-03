import * as vscode from 'vscode';
import { contextWindow, formatTokens, type ContextUse } from '../core/context';
import { usageBar, usageLevel, windowNow, type UsageEntry, type UsageLevel, type UsageWindow } from '../core/usage';
import { FOCUS_VIEW_COMMAND } from './accountsView';
import { limitTexts, resetText, usageNote } from './usageText';

/** Undefined keeps the theme's own status bar color. */
function levelColor(level: UsageLevel): vscode.ThemeColor | undefined {
  switch (level) {
    case 'critical':
      return new vscode.ThemeColor('claudeAccounts.usageCritical');
    case 'warning':
      return new vscode.ThemeColor('claudeAccounts.usageWarning');
    case 'normal':
      return undefined;
  }
}

export type UsagePosition = 'left' | 'right';

/** Usage of the active account's limits and of the context, in the status bar. */
export class UsageStatusBar implements vscode.Disposable {
  private readonly session: vscode.StatusBarItem;
  private readonly week: vscode.StatusBarItem;
  private readonly context: vscode.StatusBarItem;

  constructor(readonly position: UsagePosition) {
    // On the right they sit just left of the account name (priority 100); higher goes further left.
    const base = position === 'right' ? 110 : 10;
    this.session = this.create('session', base + 2, vscode.l10n.t('Claude usage: 5-hour session'));
    this.week = this.create('week', base + 1, vscode.l10n.t('Claude usage: week'));
    this.context = this.create('context', base, vscode.l10n.t('Claude usage: context'));
  }

  showUsage(entry: UsageEntry | undefined, now: number): void {
    const tooltip = entry ? [...limitTexts(entry, now).map((l) => [`${l.label}: ${l.used}`, l.detail].filter(Boolean).join(' · ')), usageNote(entry, now)].join('\n') : '';
    const session = entry?.usage?.fiveHour;
    this.render(this.session, '$(pulse) 5h', session, now, tooltip, true);
    this.render(this.week, 'wk', entry?.usage?.sevenDay, now, tooltip, false);
  }

  showContext(use: ContextUse | undefined, setting: string): void {
    if (!use) {
      this.context.hide();
      return;
    }
    const window = contextWindow(use, setting);
    const percent = Math.min(100, Math.round((use.tokens / window) * 100));
    this.context.text = `$(layers) ${formatTokens(use.tokens)} · ${percent}%`;
    this.context.color = levelColor(usageLevel(percent));
    this.context.tooltip = vscode.l10n.t('Context of the latest session in this project: {0} of {1} tokens', formatTokens(use.tokens), formatTokens(window));
    this.context.accessibilityInformation = { label: this.context.tooltip };
    this.context.show();
  }

  hide(): void {
    this.session.hide();
    this.week.hide();
    this.context.hide();
  }

  dispose(): void {
    this.session.dispose();
    this.week.dispose();
    this.context.dispose();
  }

  private render(item: vscode.StatusBarItem, prefix: string, window: UsageWindow | undefined, now: number, tooltip: string, showReset: boolean): void {
    if (!window) {
      item.hide();
      return;
    }
    const current = windowNow(window, now);
    const reset = showReset && current.resetsAt !== undefined ? ` ↺${resetText(current.resetsAt, now)}` : '';
    item.text = `${prefix} ${usageBar(current.percent)} ${current.percent}%${reset}`;
    item.color = levelColor(usageLevel(current.percent));
    item.tooltip = tooltip;
    item.accessibilityInformation = { label: `${item.name}: ${vscode.l10n.t('{0}% used', current.percent)}` };
    item.show();
  }

  private create(id: string, priority: number, name: string): vscode.StatusBarItem {
    const alignment = this.position === 'right' ? vscode.StatusBarAlignment.Right : vscode.StatusBarAlignment.Left;
    // VS Code reuses the side and priority of an earlier item with the same id, so each side needs its own ids.
    const itemId = this.position === 'right' ? `claudeAccounts.usage.${id}.right` : `claudeAccounts.usage.${id}`;
    const item = vscode.window.createStatusBarItem(itemId, alignment, priority);
    item.name = name;
    item.command = FOCUS_VIEW_COMMAND;
    return item;
  }
}
