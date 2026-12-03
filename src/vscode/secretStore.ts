import type * as vscode from 'vscode';
import type { SecretStore } from '../core/vault';

/** Adapts VS Code's SecretStorage (OS keychain / DPAPI / libsecret backed) to the vault interface. */
export function secretStore(secrets: vscode.SecretStorage): SecretStore {
  return {
    get: (key) => secrets.get(key),
    store: (key, value) => secrets.store(key, value),
    delete: (key) => secrets.delete(key),
  };
}
