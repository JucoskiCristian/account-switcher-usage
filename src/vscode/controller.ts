import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { createCredentialBackend } from '../core/credentials';
import { isSwitcherError } from '../core/errors';
import { execFile } from '../core/exec';
import { delay } from '../core/fsutil';
import { GlobalConfigFile } from '../core/globalConfig';
import { cleanupStaleLogins, createIsolatedLogin, findClaudeExecutable } from '../core/isolatedLogin';
import { ContextReader } from '../core/context';
import { DirectoryLock } from '../core/lock';
import { nodeHost, resolveClaudePaths, type ClaudePaths } from '../core/paths';
import { createProfileFetcher } from '../core/profile';
import { AccountSwitcher, type ClaudeStore, type CurrentState } from '../core/switcher';
import { accountId, accountName, type SavedAccount } from '../core/types';
import { createUsageFetcher, readCachedUsage, UsageTracker, type Usage, type UsageFetcher } from '../core/usage';
import { SecretVault, VAULT_KEY_PREFIX } from '../core/vault';
import { AccountsView, type PanelAccount, type PanelMessage } from './accountsView';
import { describeError } from './messages';
import { secretStore } from './secretStore';
import { AccountStatusBar, SWITCH_COMMAND } from './statusBar';
import { UsageStatusBar, type UsagePosition } from './usageStatusBar';
import { limitTexts, usageNote } from './usageText';

const SECTION = 'claudeAccounts';
const IGNORED_UNSAVED_KEY = 'claudeAccounts.ignoredUnsaved';
const USAGE_KEY = 'claudeAccounts.usage';
const CONTEXT_POLL_MS = 10_000;
const CLOCK_MS = 30_000;
/** Spaces out automatic usage requests even when reading the login keeps failing. */
const AUTO_USAGE_RETRY_MS = 60_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const ENV_OVERRIDES = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];

type PickItem = vscode.QuickPickItem & { action?: 'switch' | 'save' | 'add' | 'log'; saved?: SavedAccount };

export class Controller implements vscode.Disposable {
  private readonly log = vscode.window.createOutputChannel(vscode.l10n.t('Claude Accounts'), { log: true });
  private readonly statusBar = new AccountStatusBar();
  private readonly accountsView: AccountsView;
  private usageBar = new UsageStatusBar(this.settings().usagePosition);
  private readonly usage: UsageTracker;
  private usageFetcher: UsageFetcher | undefined;
  private contextReader: ContextReader | undefined;
  private contextPoll: NodeJS.Timeout | undefined;
  private clock: NodeJS.Timeout | undefined;
  private seen: { accounts: SavedAccount[]; state?: CurrentState; error?: string } | undefined;
  private busyText: string | undefined;
  private readonly host = nodeHost();
  private readonly vault: SecretVault;
  private readonly lock: DirectoryLock;
  private readonly loginsDir: string;
  private readonly disposables: vscode.Disposable[] = [];
  private switcher!: AccountSwitcher;
  private watched: string[] = [];
  private autoUsageAfter = 0;
  private refreshTimer: NodeJS.Timeout | undefined;
  private syncInterval: NodeJS.Timeout | undefined;
  private syncRetry: NodeJS.Timeout | undefined;
  private busy = false;
  private readonly prompted = new Set<string>();

  constructor(private readonly context: vscode.ExtensionContext) {
    const storage = context.globalStorageUri.fsPath;
    this.vault = new SecretVault(secretStore(context.secrets), (m) => this.log.warn(m));
    this.lock = new DirectoryLock(path.join(storage, 'switch.lock'));
    this.loginsDir = path.join(storage, 'logins');
    this.usage = new UsageTracker({
      get: () => context.globalState.get<Record<string, Usage>>(USAGE_KEY, {}),
      set: (all) => void context.globalState.update(USAGE_KEY, all),
    });
    this.accountsView = new AccountsView(context.extensionUri, (message) => {
      this.onPanelMessage(message).catch((err: unknown) => this.fail(err));
    });
  }

  start(): void {
    const command = (id: string, fn: () => Promise<unknown>) =>
      vscode.commands.registerCommand(id, () => fn().catch((err: unknown) => this.fail(err)));
    this.disposables.push(
      this.log,
      this.statusBar,
      this.accountsView,
      command(SWITCH_COMMAND, () => this.showPicker()),
      command('claudeAccounts.saveCurrent', () => this.saveCurrent()),
      command('claudeAccounts.addAccount', () => this.addAccount()),
      command('claudeAccounts.rename', () => this.renameAccount()),
      command('claudeAccounts.remove', () => this.removeAccount()),
      command('claudeAccounts.refresh', () => this.refreshAll()),
      command('claudeAccounts.showLog', async () => this.log.show()),
      command('claudeAccounts.showUsageInStatusBar', () => this.setSetting('showUsageInStatusBar', true)),
      command('claudeAccounts.hideUsageInStatusBar', () => this.setSetting('showUsageInStatusBar', false)),
      command('claudeAccounts.usageOnLeft', () => this.setSetting('usageStatusBarPosition', 'left')),
      command('claudeAccounts.usageOnRight', () => this.setSetting('usageStatusBarPosition', 'right')),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(SECTION)) {
          this.configure();
        }
      }),
      vscode.window.onDidChangeWindowState((e) => {
        if (e.focused) {
          this.scheduleRefresh();
          void this.runSync();
          void this.refreshContext();
          this.keepActiveUsageFresh();
        }
      }),
      // Another window saved, switched or removed an account.
      this.context.secrets.onDidChange((e) => {
        if (e.key.startsWith(VAULT_KEY_PREFIX)) {
          this.scheduleRefresh();
        }
      }),
    );
    this.configure();
    this.contextPoll = setInterval(() => {
      if (vscode.window.state.focused) {
        void this.refreshContext();
      }
    }, CONTEXT_POLL_MS);
    // Ages and reset times move on even when nothing else changes.
    this.clock = setInterval(() => {
      this.render();
      this.keepActiveUsageFresh();
    }, CLOCK_MS);
    void cleanupStaleLogins(this.loginsDir, this.host, execFile, 60 * 60_000).then((n) => {
      if (n > 0) {
        this.log.info(`Removed ${n} unfinished login folder(s)`);
      }
    });
    const envOverride = this.envOverride();
    if (envOverride) {
      this.log.warn(`${envOverride} is set in VS Code's environment; Claude Code will use it instead of the saved login`);
    }
  }

  dispose(): void {
    this.unwatch();
    clearTimeout(this.refreshTimer);
    clearInterval(this.syncInterval);
    clearTimeout(this.syncRetry);
    clearInterval(this.contextPoll);
    clearInterval(this.clock);
    this.usageBar.dispose();
    vscode.Disposable.from(...this.disposables).dispose();
  }

  // --- setup -------------------------------------------------------------------------------

  private settings() {
    const config = vscode.workspace.getConfiguration(SECTION);
    return {
      configDir: config.get<string>('configDir', '').trim(),
      claudePath: config.get<string>('claudePath', '').trim(),
      verifyIdentityOnline: config.get<boolean>('verifyIdentityOnline', true),
      fetchUsage: config.get<boolean>('fetchUsage', true),
      showUsageInStatusBar: config.get<boolean>('showUsageInStatusBar', true),
      usagePosition: (config.get<string>('usageStatusBarPosition', 'left') === 'right' ? 'right' : 'left') as UsagePosition,
      contextWindow: config.get<string>('contextWindow', 'auto'),
      syncIntervalMinutes: Math.max(0, config.get<number>('syncIntervalMinutes', 2)),
    };
  }

  private configure(): void {
    const settings = this.settings();
    this.switcher = new AccountSwitcher({
      open: () => this.openStore(),
      vault: this.vault,
      lock: this.lock,
      fetchProfile: settings.verifyIdentityOnline ? createProfileFetcher() : undefined,
      log: (m) => this.log.info(m),
    });

    this.usageFetcher = settings.fetchUsage ? createUsageFetcher() : undefined;
    // An item's side is fixed when it is created.
    if (settings.usagePosition !== this.usageBar.position) {
      this.usageBar.dispose();
      this.usageBar = new UsageStatusBar(settings.usagePosition);
    }

    clearInterval(this.syncInterval);
    if (settings.syncIntervalMinutes > 0) {
      this.syncInterval = setInterval(() => void this.runSync(), settings.syncIntervalMinutes * 60_000);
    }

    this.unwatch();
    try {
      const paths = this.resolvePaths();
      this.log.info(`Claude Code config: ${paths.globalConfigFile}; credentials: ${this.host.platform === 'darwin' ? `keychain "${paths.keychainService}"` : paths.credentialsFile}`);
      this.watch([paths.globalConfigFile, paths.credentialsFile]);
      this.contextReader = new ContextReader(path.join(paths.configDir, 'projects'));
      void this.refreshContext();
    } catch (err) {
      this.log.error(String(err));
    }
    this.scheduleRefresh(0);
    setTimeout(() => void this.runSync(), 3000);
  }

  private resolvePaths(): ClaudePaths {
    return resolveClaudePaths(this.host, { configDir: this.settings().configDir || undefined });
  }

  private async openStore(): Promise<ClaudeStore> {
    const paths = this.resolvePaths();
    const config = new GlobalConfigFile(paths.globalConfigFile);
    const { data } = await config.read();
    return { config, backend: createCredentialBackend(paths, this.host, data, execFile, (m) => this.log.warn(m)) };
  }

  /** Polls with stat(): survives Claude Code replacing the files by rename, unlike fs.watch. */
  private watch(files: string[]): void {
    for (const file of files) {
      fs.watchFile(file, { interval: 2000, persistent: false }, () => {
        this.scheduleRefresh();
        void this.runSync();
      });
    }
    this.watched = files;
  }

  private unwatch(): void {
    for (const file of this.watched) {
      fs.unwatchFile(file);
    }
    this.watched = [];
  }

  private envOverride(): string | undefined {
    return ENV_OVERRIDES.find((name) => !!process.env[name]);
  }

  // --- status ------------------------------------------------------------------------------

  private scheduleRefresh(delayMs = 500): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), delayMs);
  }

  private async refresh(): Promise<CurrentState | undefined> {
    if (this.busy) {
      return undefined;
    }
    let state: CurrentState | undefined;
    let error: string | undefined;
    try {
      state = await this.switcher.current();
      this.statusBar.showState(state, this.envOverride());
    } catch (err) {
      error = describeError(err);
      this.statusBar.showError(error);
      this.log.warn(`Status refresh failed: ${String(err)}`);
    }
    let accounts: SavedAccount[] = [];
    try {
      accounts = await this.switcher.list();
    } catch (err) {
      error ??= describeError(err);
      this.log.warn(`Could not list saved accounts: ${String(err)}`);
    }
    this.seen = { accounts, state, error };
    await this.readCachedUsage();
    this.render();
    // Right after a switch Claude Code's cache is still about the previous account.
    const active = this.activeId();
    if (active !== undefined && !this.usage.entry(active).usage) {
      void this.refreshUsage(active);
    }
    return state;
  }

  private activeId(): string | undefined {
    const state = this.seen?.state;
    return state?.tokensOwner?.id ?? (state?.loggedIn && state.account ? accountId(state.account) : undefined);
  }

  private async readCachedUsage(): Promise<void> {
    if (!this.seen) {
      return;
    }
    const { accounts, state } = this.seen;
    const known = accounts.map((a) => a.account);
    if (state?.account) {
      known.push(state.account);
    }
    try {
      const { data } = await new GlobalConfigFile(this.resolvePaths().globalConfigFile).read();
      const cached = readCachedUsage(data, known, Date.now());
      if (cached) {
        this.usage.record(cached.id, cached.usage);
      }
    } catch (err) {
      this.log.warn(`Could not read Claude Code's usage cache: ${String(err)}`);
    }
  }

  private async refreshUsage(id: string): Promise<void> {
    if (!this.usageFetcher) {
      return;
    }
    try {
      const done = this.usage.refresh(id, () => this.switcher.accessToken(id), this.usageFetcher);
      this.render();
      await done;
      const { problem } = this.usage.entry(id);
      if (problem) {
        this.log.info(`Usage of ${id} not updated: ${problem}`);
      }
    } catch (err) {
      this.log.warn(`Usage refresh failed: ${String(err)}`);
    } finally {
      this.render();
    }
  }

  /**
   * Claude Code only updates its usage cache when it asks the server itself (for example on `/usage`),
   * so without this the status bar would keep an old reading. Only the focused window asks, and
   * `due` keeps it to once per interval, counting readings Claude Code made.
   */
  private keepActiveUsageFresh(): void {
    if (!this.usageFetcher || !vscode.window.state.focused) {
      return;
    }
    if (!this.settings().showUsageInStatusBar && !this.accountsView.visible) {
      return;
    }
    const active = this.activeId();
    const now = Date.now();
    if (active !== undefined && now >= this.autoUsageAfter && this.usage.due(active)) {
      this.autoUsageAfter = now + AUTO_USAGE_RETRY_MS;
      void this.refreshUsage(active);
    }
  }

  private async refreshAll(): Promise<void> {
    await this.refresh();
    void this.runSync();
    void this.refreshContext();
    const active = this.activeId();
    const ids = new Set(this.accountsView.expanded.filter((id) => this.seen?.accounts.some((a) => a.id === id)));
    if (active !== undefined) {
      ids.add(active);
    }
    await Promise.all([...ids].map((id) => this.refreshUsage(id)));
  }

  private async refreshContext(): Promise<void> {
    const settings = this.settings();
    if (!settings.showUsageInStatusBar || !this.contextReader) {
      this.usageBar.hide();
      return;
    }
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme !== 'untitled').map((f) => f.uri.fsPath);
    const use = await this.contextReader.read(folders);
    this.usageBar.showContext(use, settings.contextWindow);
  }

  /** Shows what is known now, in the panel and in the status bar. Reads nothing. */
  private render(): void {
    const now = Date.now();
    const active = this.activeId();
    if (this.settings().showUsageInStatusBar) {
      this.usageBar.showUsage(active === undefined ? undefined : this.usage.entry(active), now);
    } else {
      this.usageBar.hide();
    }

    const panel: PanelAccount[] = [];
    const state = this.seen?.state;
    const usageOf = (id: string) => ({ limits: limitTexts(this.usage.entry(id), now), note: usageNote(this.usage.entry(id), now) });
    // The account in use but not saved yet goes first, so it is one click away from being saved.
    if (state?.loggedIn && state.account && !state.saved && !state.tokensOwner) {
      const id = accountId(state.account);
      panel.push({
        id,
        name: accountName(state.account),
        label: '',
        details: state.account.organizationName ?? '',
        active: true,
        saved: false,
        ...usageOf(id),
      });
    }
    for (const saved of this.seen?.accounts ?? []) {
      const { emailAddress, organizationName } = saved.account;
      const isActive = saved.id === active;
      panel.push({
        id: saved.id,
        name: accountName(saved.account, saved.label),
        label: saved.label ?? '',
        details: [saved.label ? emailAddress : undefined, organizationName].filter(Boolean).join(' · '),
        active: isActive,
        saved: true,
        warning:
          isActive && state?.tokensOwner
            ? vscode.l10n.t('Claude Code shows {0}, but the active login belongs to this account.', accountName(state.account ?? undefined))
            : undefined,
        ...usageOf(saved.id),
      });
    }
    panel.sort((a, b) => Number(b.active) - Number(a.active));
    this.accountsView.update({ accounts: panel, loading: !this.seen, busy: this.busyText, error: this.seen?.error });
  }

  /** Changes a setting where it is set, so a workspace value does not silently win. */
  private async setSetting(key: string, value: unknown): Promise<void> {
    const config = vscode.workspace.getConfiguration(SECTION);
    const inWorkspace = config.inspect(key)?.workspaceValue !== undefined;
    await config.update(key, value, inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
  }

  private async onPanelMessage(message: PanelMessage): Promise<void> {
    if (message.type === 'add') {
      return this.addAccount();
    }
    if (message.type === 'saveCurrent') {
      return this.saveCurrent();
    }
    const { id } = message;
    const target = (await this.switcher.list()).find((a) => a.id === id);
    if (!target) {
      await this.refresh();
      return;
    }
    switch (message.type) {
      case 'expand':
        return this.refreshUsage(target.id);
      case 'switch':
        return this.switchFromPanel(target);
      case 'remove':
        return this.removeAccount(target);
      case 'rename':
        await this.switcher.rename(target.id, message.label);
        await this.refresh();
        return;
    }
  }

  private async runSync(): Promise<void> {
    if (this.busy) {
      return;
    }
    clearTimeout(this.syncRetry);
    let outcome;
    try {
      outcome = await this.switcher.sync();
    } catch (err) {
      this.log.warn(`Sync failed: ${String(err)}`);
      return;
    }
    switch (outcome.kind) {
      case 'pending':
        this.syncRetry = setTimeout(() => void this.runSync(), outcome.retryInMs + 250);
        break;
      case 'updated':
        this.log.info(`Saved refreshed tokens for ${outcome.saved.id}`);
        this.usage.loginChanged(outcome.saved.id);
        break;
      case 'unsaved':
        void this.offerToSave(outcome.account.accountUuid, accountName(outcome.account));
        break;
      case 'inconsistent':
        void this.offerRepair(outcome.tokensOwner, accountName(outcome.account));
        break;
      case 'mismatch':
        this.log.warn(`The active tokens do not belong to ${accountName(outcome.account)}; they were not saved`);
        break;
    }
  }

  private async offerToSave(accountUuid: string, name: string): Promise<void> {
    const ignored = this.context.globalState.get<string[]>(IGNORED_UNSAVED_KEY, []);
    if (this.prompted.has(`save:${accountUuid}`) || ignored.includes(accountUuid)) {
      return;
    }
    this.prompted.add(`save:${accountUuid}`);
    const save = vscode.l10n.t('Save');
    const never = vscode.l10n.t('Do Not Ask Again');
    const choice = await vscode.window.showInformationMessage(
      vscode.l10n.t('Claude Code is logged in as {0}. Save this account so you can switch back to it later?', name),
      save,
      never,
    );
    if (choice === save) {
      await this.saveCurrent().catch((err: unknown) => this.fail(err));
    } else if (choice === never) {
      await this.context.globalState.update(IGNORED_UNSAVED_KEY, [...ignored, accountUuid]);
    }
  }

  private async offerRepair(owner: SavedAccount, named: string): Promise<void> {
    if (this.prompted.has(`repair:${owner.id}`)) {
      return;
    }
    this.prompted.add(`repair:${owner.id}`);
    const ownerName = accountName(owner.account, owner.label);
    const fix = vscode.l10n.t('Fix');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Claude Code says it is using {0}, but the active login belongs to {1}. Update Claude Code to show {1}?', named, ownerName),
      fix,
    );
    if (choice === fix) {
      await this.switcher.repairAccountInfo(owner.id).catch((err: unknown) => this.fail(err));
      this.scheduleRefresh(0);
    }
  }

  // --- commands ----------------------------------------------------------------------------

  private async showPicker(): Promise<void> {
    let state: CurrentState | undefined;
    let stateError: unknown;
    try {
      state = await this.switcher.current();
    } catch (err) {
      stateError = err;
    }
    const accounts = await this.switcher.list();
    const activeId = state?.tokensOwner?.id ?? state?.saved?.id;

    const rename: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('edit'), tooltip: vscode.l10n.t('Rename') };
    const remove: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: vscode.l10n.t('Remove') };

    const items: PickItem[] = [];
    if (stateError) {
      items.push({ label: `$(warning) ${describeError(stateError)}`, alwaysShow: true });
    }
    if (accounts.length > 0) {
      items.push({ label: vscode.l10n.t('Saved accounts'), kind: vscode.QuickPickItemKind.Separator });
    }
    for (const saved of accounts) {
      const active = saved.id === activeId;
      const email = saved.account.emailAddress;
      items.push({
        action: 'switch',
        saved,
        label: `${active ? '$(check)' : '$(account)'} ${accountName(saved.account, saved.label)}`,
        description: [saved.label && email ? email : undefined, saved.account.organizationName].filter(Boolean).join(' · '),
        detail: active ? vscode.l10n.t('Active') : undefined,
        buttons: [rename, remove],
      });
    }
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    if (state?.loggedIn && state.account && !state.saved && !state.tokensOwner) {
      items.push({ action: 'save', label: `$(save) ${vscode.l10n.t('Save current account ({0})', accountName(state.account))}` });
    }
    items.push({ action: 'add', label: `$(add) ${vscode.l10n.t('Add account…')}`, detail: vscode.l10n.t('Log in to another account without signing out of this one') });
    items.push({ action: 'log', label: `$(output) ${vscode.l10n.t('Show log')}` });

    const pick = vscode.window.createQuickPick<PickItem>();
    pick.title = vscode.l10n.t('Claude Code accounts');
    pick.placeholder = vscode.l10n.t('Select an account to switch to');
    pick.items = items;
    pick.matchOnDescription = true;

    const chosen = await new Promise<{ item: PickItem; button?: vscode.QuickInputButton } | undefined>((resolve) => {
      pick.onDidAccept(() => resolve(pick.selectedItems[0] ? { item: pick.selectedItems[0] } : undefined));
      pick.onDidTriggerItemButton((e) => resolve({ item: e.item, button: e.button }));
      pick.onDidHide(() => resolve(undefined));
      pick.show();
    });
    pick.dispose();
    if (!chosen) {
      return;
    }
    const { item, button } = chosen;
    if (item.saved && button === rename) {
      return this.renameAccount(item.saved);
    }
    if (item.saved && button === remove) {
      return this.removeAccount(item.saved);
    }
    switch (item.action) {
      case 'switch':
        return item.saved && item.saved.id !== activeId ? this.switchTo(item.saved, state) : undefined;
      case 'save':
        return this.saveCurrent();
      case 'add':
        return this.addAccount();
      case 'log':
        return this.log.show();
    }
  }

  private async switchFromPanel(target: SavedAccount): Promise<void> {
    if (this.busy) {
      return;
    }
    let state: CurrentState | undefined;
    try {
      state = await this.switcher.current();
    } catch {
      // Switching still works; it only cannot offer to save an unsaved current account.
    }
    if (target.id !== (state?.tokensOwner?.id ?? state?.saved?.id)) {
      await this.switchTo(target, state);
    }
  }

  private async switchTo(target: SavedAccount, state: CurrentState | undefined): Promise<void> {
    let saveCurrent = false;
    if (state?.loggedIn && state.account && !state.saved && !state.tokensOwner) {
      const saveAndSwitch = vscode.l10n.t('Save and Switch');
      const switchAnyway = vscode.l10n.t('Switch Without Saving');
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t('{0} is not saved. If you switch without saving it, you will have to log in again to use it.', accountName(state.account)),
        { modal: true },
        saveAndSwitch,
        switchAnyway,
      );
      if (!choice) {
        return;
      }
      saveCurrent = choice === saveAndSwitch;
    }

    const name = accountName(target.account, target.label);
    this.busy = true;
    const busyText = vscode.l10n.t('Switching to {0}…', name);
    this.statusBar.showBusy(busyText);
    this.busyText = busyText;
    this.render();
    try {
      const result = await this.switcher.switchTo(target.id, { saveCurrent });
      if (result.alreadyActive) {
        vscode.window.showInformationMessage(vscode.l10n.t('Already using {0}.', name));
      } else {
        vscode.window.showInformationMessage(
          vscode.l10n.t('Switched to {0}. Restart Claude Code sessions that are already open so they use it.', name),
        );
      }
      this.usage.loginChanged(target.id);
    } finally {
      this.busy = false;
      this.busyText = undefined;
      await this.refresh();
    }
  }

  private async saveCurrent(): Promise<void> {
    const label = await vscode.window.showInputBox({
      title: vscode.l10n.t('Save current account'),
      prompt: vscode.l10n.t('Optional name shown in the status bar, such as Work or Personal. Leave empty to show the email.'),
      ignoreFocusOut: true,
    });
    if (label === undefined) {
      return;
    }
    const saved = await this.switcher.saveCurrent(label.trim() || undefined);
    vscode.window.showInformationMessage(vscode.l10n.t('Saved {0}.', accountName(saved.account, saved.label)));
    await this.refresh();
  }

  private async addAccount(): Promise<void> {
    const executable = this.settings().claudePath || (await findClaudeExecutable(this.host));
    if (!executable) {
      vscode.window.showErrorMessage(
        vscode.l10n.t('Could not find the claude command. Install Claude Code, or set claudeAccounts.claudePath.'),
      );
      return;
    }

    const login = await createIsolatedLogin(this.loginsDir, this.host, execFile);
    const isScript = /\.(cmd|bat)$/i.test(executable);
    const terminal = vscode.window.createTerminal({
      name: vscode.l10n.t('Claude: add account'),
      iconPath: new vscode.ThemeIcon('account'),
      // Run claude itself, not a shell, so shell profiles cannot change CLAUDE_CONFIG_DIR.
      shellPath: isScript ? process.env.ComSpec || 'cmd.exe' : executable,
      shellArgs: isScript ? ['/d', '/c', executable, 'auth', 'login'] : ['auth', 'login'],
      cwd: login.dir,
      env: login.env,
      isTransient: true,
    });
    terminal.show();
    this.log.info(`Started an isolated login with ${executable}`);

    let terminalClosed = false;
    const closeListener = vscode.window.onDidCloseTerminal((t) => {
      if (t === terminal) {
        terminalClosed = true;
      }
    });
    try {
      const saved = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: vscode.l10n.t('Finish logging in from the terminal (a browser window will open)…'),
          cancellable: true,
        },
        async (_progress, token) => {
          const started = Date.now();
          let tokensSeenAt: number | undefined;
          let finalTry = false;
          while (!token.isCancellationRequested && Date.now() - started < LOGIN_TIMEOUT_MS) {
            const exited = terminalClosed || terminal.exitStatus !== undefined;
            try {
              const store = await login.open();
              const result = await this.switcher.importFrom(store, {
                // The account normally appears in the config right after the tokens; ask the server only if it does not.
                allowProfileLookup: exited || (tokensSeenAt !== undefined && Date.now() - tokensSeenAt > 5000),
              });
              if (result) {
                return result;
              }
              if (tokensSeenAt === undefined && (await store.backend.read())?.claudeAiOauth) {
                tokensSeenAt = Date.now();
              }
            } catch (err) {
              if (!isSwitcherError(err, 'CHANGED_DURING_READ')) {
                throw err;
              }
            }
            if (exited) {
              if (finalTry) {
                break;
              }
              finalTry = true;
            }
            await delay(1500);
          }
          return undefined;
        },
      );

      if (!saved) {
        vscode.window.showInformationMessage(vscode.l10n.t('No new login was completed, so nothing was added.'));
        return;
      }
      const name = accountName(saved.account, saved.label);
      const switchNow = vscode.l10n.t('Switch Now');
      const choice = await vscode.window.showInformationMessage(vscode.l10n.t('Added {0}. Your current account is still active.', name), switchNow);
      if (choice === switchNow) {
        await this.switchTo(saved, await this.refresh());
      }
    } finally {
      closeListener.dispose();
      terminal.dispose();
      await login.dispose().catch((err: unknown) => this.log.warn(`Cleanup of the isolated login failed: ${String(err)}`));
      this.scheduleRefresh(0);
    }
  }

  private async pickSaved(placeholder: string): Promise<SavedAccount | undefined> {
    const accounts = await this.switcher.list();
    if (accounts.length === 0) {
      vscode.window.showInformationMessage(vscode.l10n.t('No accounts are saved yet.'));
      return undefined;
    }
    const chosen = await vscode.window.showQuickPick(
      accounts.map((saved) => ({ label: accountName(saved.account, saved.label), description: saved.account.emailAddress, saved })),
      { placeHolder: placeholder },
    );
    return chosen?.saved;
  }

  private async renameAccount(target?: SavedAccount): Promise<void> {
    const saved = target ?? (await this.pickSaved(vscode.l10n.t('Select an account to rename')));
    if (!saved) {
      return;
    }
    const label = await vscode.window.showInputBox({
      title: vscode.l10n.t('Rename {0}', accountName(saved.account, saved.label)),
      prompt: vscode.l10n.t('Leave empty to show the email.'),
      value: saved.label ?? '',
      ignoreFocusOut: true,
    });
    if (label !== undefined) {
      await this.switcher.rename(saved.id, label);
      await this.refresh();
    }
  }

  private async removeAccount(target?: SavedAccount): Promise<void> {
    const saved = target ?? (await this.pickSaved(vscode.l10n.t('Select an account to remove')));
    if (!saved) {
      return;
    }
    const remove = vscode.l10n.t('Remove');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Remove {0} from the saved accounts?', accountName(saved.account, saved.label)),
      { modal: true, detail: vscode.l10n.t('This only forgets the saved login. It does not sign out of Claude Code.') },
      remove,
    );
    if (choice === remove) {
      await this.switcher.remove(saved.id);
      this.usage.forget(saved.id);
      await this.refresh();
    }
  }

  private fail(err: unknown): void {
    this.log.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    const showLog = vscode.l10n.t('Show Log');
    void vscode.window.showErrorMessage(describeError(err), showLog).then((choice) => {
      if (choice === showLog) {
        this.log.show();
      }
    });
  }
}
