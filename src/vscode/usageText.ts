import * as vscode from 'vscode';
import { usageLevel, windowNow, type UsageEntry, type UsageLevel, type UsageWindow } from '../core/usage';

/** One limit, ready to show. */
export interface LimitText {
  label: string;
  percent: number;
  level: UsageLevel;
  used: string;
  /** When the limit renews; empty when no window is open. */
  detail: string;
}

export function limitTexts(entry: UsageEntry, now: number): LimitText[] {
  const { usage } = entry;
  const limits: LimitText[] = [];
  if (usage?.fiveHour) {
    limits.push(limitText(vscode.l10n.t('5-hour session'), usage.fiveHour, now));
  }
  if (usage?.sevenDay) {
    limits.push(limitText(vscode.l10n.t('Week'), usage.sevenDay, now));
  }
  return limits;
}

function limitText(label: string, window: UsageWindow, now: number): LimitText {
  const current = windowNow(window, now);
  let detail = '';
  if (current.renewed) {
    detail = vscode.l10n.t('Renewed since the last reading');
  } else if (current.resetsAt !== undefined) {
    detail = vscode.l10n.t('Renews {0}', resetText(current.resetsAt, now));
  }
  return {
    label,
    percent: current.percent,
    level: usageLevel(current.percent),
    used: vscode.l10n.t('{0}% used', current.percent),
    detail,
  };
}

/** What to say under an account's limits: how old they are, or why there are none. */
export function usageNote(entry: UsageEntry, now: number): string {
  if (entry.loading) {
    return vscode.l10n.t('Updating…');
  }
  const age = entry.usage ? ageText(now - entry.usage.fetchedAt) : undefined;
  if (entry.problem === 'expired') {
    return age
      ? vscode.l10n.t('The saved login has expired. Last reading: {0}.', age)
      : vscode.l10n.t('The saved login has expired. Switch to this account to see its limits.');
  }
  if (entry.problem) {
    return age ? vscode.l10n.t('Could not update. Last reading: {0}.', age) : vscode.l10n.t('Usage unavailable right now.');
  }
  return age ? vscode.l10n.t('Updated {0}', age) : vscode.l10n.t('No usage reading yet.');
}

/** The time for a reset today, the date for a later one. */
export function resetText(resetsAt: number, now: number): string {
  const date = new Date(resetsAt);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleString(vscode.env.language, sameDay ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit' });
}

function ageText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) {
    return vscode.l10n.t('just now');
  }
  if (minutes < 60) {
    return vscode.l10n.t('{0} min ago', minutes);
  }
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? vscode.l10n.t('{0} h ago', hours) : vscode.l10n.t('{0} d ago', Math.floor(hours / 24));
}
