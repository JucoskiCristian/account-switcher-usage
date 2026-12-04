import * as vscode from 'vscode';
import { isObject } from '../core/types';
import type { LimitText } from './usageText';

export const ACCOUNTS_VIEW_ID = 'claudeAccounts.accounts';
/** Registered by VS Code for every contributed view: opens the side bar on it. */
export const FOCUS_VIEW_COMMAND = `${ACCOUNTS_VIEW_ID}.focus`;

/** One account as the panel shows it. Never carries tokens: the panel is a web page. */
export interface PanelAccount {
  id: string;
  name: string;
  label: string;
  details: string;
  active: boolean;
  saved: boolean;
  warning?: string;
  limits: LimitText[];
  note: string;
}

export interface PanelModel {
  accounts: PanelAccount[];
  /** Nothing has been read yet, so an empty list says nothing. */
  loading: boolean;
  busy?: string;
  error?: string;
}

export type PanelMessage =
  | { type: 'add' }
  | { type: 'saveCurrent' }
  | { type: 'switch' | 'remove' | 'expand'; id: string }
  | { type: 'rename'; id: string; label: string };

const MAX_LABEL = 80;

/** The "Claude Accounts" side bar. */
export class AccountsView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private model: PanelModel = { accounts: [], loading: true };
  private expandedIds: string[] = [];
  private readonly registration: vscode.Disposable;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (message: PanelMessage) => void,
  ) {
    this.registration = vscode.window.registerWebviewViewProvider(ACCOUNTS_VIEW_ID, this);
  }

  /** Accounts the person has opened in the panel, while it is visible. */
  get expanded(): readonly string[] {
    return this.view?.visible ? this.expandedIds : [];
  }

  get visible(): boolean {
    return this.view?.visible ?? false;
  }

  update(model: PanelModel): void {
    this.model = model;
    this.post();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const resources = vscode.Uri.joinPath(this.extensionUri, 'resources');
    view.webview.options = { enableScripts: true, localResourceRoots: [resources] };
    const listener = view.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw));
    view.onDidDispose(() => {
      listener.dispose();
      if (this.view === view) {
        this.view = undefined;
      }
    });
    view.webview.html = this.html(view.webview, resources);
  }

  dispose(): void {
    this.registration.dispose();
  }

  private post(): void {
    void this.view?.webview.postMessage({ type: 'model', model: this.model, strings: strings() });
  }

  private receive(raw: unknown): void {
    if (!isObject(raw)) {
      return;
    }
    switch (raw.type) {
      case 'ready':
        this.post();
        return;
      case 'expanded':
        this.expandedIds = Array.isArray(raw.ids) ? raw.ids.filter((id): id is string => typeof id === 'string') : [];
        return;
      case 'add':
      case 'saveCurrent':
        this.onMessage({ type: raw.type });
        return;
      case 'switch':
      case 'remove':
      case 'expand':
        if (typeof raw.id === 'string') {
          this.onMessage({ type: raw.type, id: raw.id });
        }
        return;
      case 'rename':
        if (typeof raw.id === 'string' && typeof raw.label === 'string') {
          this.onMessage({ type: 'rename', id: raw.id, label: raw.label.trim().slice(0, MAX_LABEL) });
        }
        return;
    }
  }

  private html(webview: vscode.Webview, resources: vscode.Uri): string {
    const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(resources, name)).toString();
    return `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('panel.css')}">
</head>
<body>
<main id="root"></main>
<script src="${uri('panel.js')}"></script>
</body>
</html>`;
  }
}

function strings() {
  return {
    savedAccounts: vscode.l10n.t('Saved accounts'),
    add: vscode.l10n.t('New'),
    addTitle: vscode.l10n.t('Log in to another account without signing out of this one'),
    active: vscode.l10n.t('Active'),
    notSaved: vscode.l10n.t('In use, not saved'),
    switch: vscode.l10n.t('Activate'),
    switchTo: vscode.l10n.t('Activate {0}', '{0}'),
    save: vscode.l10n.t('Save'),
    cancel: vscode.l10n.t('Cancel'),
    rename: vscode.l10n.t('Rename {0}', '{0}'),
    remove: vscode.l10n.t('Remove {0}', '{0}'),
    newName: vscode.l10n.t('New name for {0}. Leave empty to show the email.', '{0}'),
    empty: vscode.l10n.t('No accounts are saved yet, and Claude Code is not logged in.'),
  };
}
