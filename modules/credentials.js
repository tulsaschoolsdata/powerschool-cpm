// VS Code side of session credentials: settings, prompts, the "Store Session Credentials"
// command, moving old plaintext settings out, and .env* warnings. Reading and checking the
// sources lives in credential-store.js.

const vscode = require('vscode');
const store = require('./credential-store');

const STORE_TITLE = 'Store PowerSchool Session Credentials';

class CredentialService {
    /** @param {vscode.ExtensionContext} context */
    constructor(context) {
        this._context = context;
        /** @type {string | null} Bitwarden CLI session key, memory only */
        this._bwSession = null;
    }

    _settings() {
        const c = vscode.workspace.getConfiguration('ps-vscode-cpm');
        return {
            secureStore: /** @type {'os' | '1password' | 'bitwarden'} */ (c.get('session.secureStore', 'os')),
            refs: c.get('session.passwordManagerRefs', {}),
            envFileLocation: /** @type {'repo' | 'global'} */ (c.get('session.envFileLocation', 'repo')),
            globalEnvFile: c.get('session.globalEnvFile', '~/.config/powerschool/.env.local')
        };
    }

    _root() {
        return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    }

    _osStoreName() {
        return process.platform === 'darwin'
            ? `the macOS Keychain (service "${store.KEYCHAIN_SERVICE}")`
            : 'VS Code secret storage';
    }

    /**
     * @param {string} origin PowerSchool server origin
     * @returns {Promise<{ credentials: { username: string, password: string, source: string } | null, problems: string[] }>}
     */
    async getCredentials(origin) {
        return store.getCredentials(
            { host: new URL(origin).host, ...this._settings(), root: this._root() },
            {
                secretsGet: (key) => this._context.secrets.get(key),
                bitwarden: {
                    getSession: () => this._bwSession,
                    setSession: (s) => { this._bwSession = s; },
                    promptPassword: () => vscode.window.showInputBox({
                        title: 'Unlock Bitwarden',
                        prompt: 'Bitwarden master password. Used once to unlock the Bitwarden CLI; it is not stored.',
                        password: true,
                        ignoreFocusOut: true
                    })
                }
            }
        );
    }

    /** Forget the Bitwarden session and lock the CLI vault. */
    async lockBitwarden() {
        const session = this._bwSession;
        if (!session) return;
        this._bwSession = null;
        try {
            await store.defaultRun('bw', ['lock', '--nointeraction'], { env: { ...process.env, BW_SESSION: session } });
        } catch {
            // already locked or CLI gone; the session key is dropped either way
        }
    }

    /**
     * @param {Record<string, string>} values PS_USER / PS_PASS
     * @param {string | null} host null = shared by all servers
     */
    async _storeValues(values, host) {
        for (const [key, value] of Object.entries(values)) {
            const account = host ? `${host}/${key}` : key;
            if (process.platform === 'darwin') {
                await store.keychainWrite(account, value, store.defaultRun);
            } else {
                await this._context.secrets.store(store.SECRET_PREFIX + account, value);
            }
        }
    }

    /** Command: prompt for username and password and save them in the OS secure store. */
    async storeCredentialsCommand() {
        const { secureStore } = this._settings();
        if (secureStore !== 'os') {
            const name = secureStore === '1password' ? '1Password' : 'Bitwarden';
            const example = secureStore === '1password'
                ? '{ "PS_USER": "op://Work/PowerSchool/username", "PS_PASS": "op://Work/PowerSchool/password" }'
                : '{ "PS_USER": "<item id>", "PS_PASS": "<item id>" }';
            const choice = await vscode.window.showInformationMessage(
                `Session credentials come from ${name}. Create a login item there, then set ps-vscode-cpm.session.passwordManagerRefs to ${example}.`,
                'Open Settings'
            );
            if (choice) {
                vscode.commands.executeCommand('workbench.action.openSettings', 'ps-vscode-cpm.session.passwordManagerRefs');
            }
            return;
        }

        let host = null;
        try {
            host = new URL(vscode.workspace.getConfiguration('ps-vscode-cpm').get('serverUrl', '')).host || null;
        } catch {
            host = null;
        }
        const scopes = [{ label: 'All PowerSchool servers', host: null }];
        if (host) scopes.push({ label: `Only ${host}`, host });
        const scope = scopes.length > 1
            ? await vscode.window.showQuickPick(scopes, {
                title: STORE_TITLE,
                placeHolder: 'Which servers should these credentials be used for?',
                ignoreFocusOut: true
            })
            : scopes[0];
        if (!scope) return;

        const required = (v) => (v.trim() ? null : 'Required');
        const username = await vscode.window.showInputBox({
            title: STORE_TITLE, prompt: 'PowerSchool username', ignoreFocusOut: true, validateInput: required
        });
        if (!username) return;
        const password = await vscode.window.showInputBox({
            title: STORE_TITLE, prompt: 'PowerSchool password', password: true, ignoreFocusOut: true, validateInput: required
        });
        if (!password) return;

        try {
            await this._storeValues({ PS_USER: username.trim(), PS_PASS: password }, scope.host);
            vscode.window.showInformationMessage(`PowerSchool session credentials saved in ${this._osStoreName()}.`);
        } catch (err) {
            vscode.window.showErrorMessage(`Could not save credentials: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * The username/password settings are no longer read. If values are still there, offer to
     * move them to the secure store or delete them. User and workspace settings are checked.
     */
    async migrateLegacySettings() {
        const config = vscode.workspace.getConfiguration('ps-vscode-cpm');
        const user = config.inspect('username');
        const pass = config.inspect('password');
        const scopes = [
            { key: 'globalValue', target: vscode.ConfigurationTarget.Global, name: 'user' },
            { key: 'workspaceValue', target: vscode.ConfigurationTarget.Workspace, name: 'workspace' }
        ].filter(s => user?.[s.key] || pass?.[s.key]);
        if (!scopes.length) return;

        const username = scopes.map(s => user?.[s.key]).find(Boolean);
        const password = scopes.map(s => pass?.[s.key]).find(Boolean);
        const canMove = this._settings().secureStore === 'os' && username && password;
        const where = scopes.map(s => s.name).join(' and ');
        const what = password ? 'password' : 'username';

        const choice = await vscode.window.showWarningMessage(
            `PowerSchool CPM: your PowerSchool ${what} is in plain text in your ${where} settings. ` +
            'Settings are no longer used for credentials' +
            (canMove ? `. Move them to ${this._osStoreName()}, or delete them?` : '; delete them and run "Store Session Credentials"?'),
            ...(canMove ? ['Move to Secure Store', 'Delete'] : ['Delete'])
        );
        if (!choice) return;

        try {
            if (choice === 'Move to Secure Store') {
                await this._storeValues({ PS_USER: String(username).trim(), PS_PASS: String(password) }, null);
            }
            for (const s of scopes) {
                await config.update('password', undefined, s.target);
                await config.update('username', undefined, s.target);
            }
            vscode.window.showInformationMessage(
                choice === 'Move to Secure Store'
                    ? `Moved to ${this._osStoreName()} and removed from settings.`
                    : 'Removed the username and password from settings.'
            );
        } catch (err) {
            vscode.window.showErrorMessage(`Could not move credentials: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * Warn about .env* problems in the open folder (secrets in files that may not hold them,
     * env files that aren't git-ignored, loose permissions, unused client secrets).
     * @param {vscode.OutputChannel} out
     */
    async reportEnvFindings(out) {
        const root = this._root();
        if (!root) return;
        const findings = await store.scanEnvFiles(root);
        if (!findings.length) return;

        out.appendLine(`.env file check — ${root}`);
        for (const f of findings) {
            out.appendLine(`  ${f.level === 'warning' ? '⚠' : 'ℹ'} ${f.file} ${f.message}`);
        }
        const warnings = findings.filter(f => f.level === 'warning').length;
        if (!warnings) return;
        const choice = await vscode.window.showWarningMessage(
            `PowerSchool CPM: ${warnings} problem${warnings === 1 ? '' : 's'} with .env files in this folder.`,
            'Show Details'
        );
        if (choice) out.show(true);
    }
}

module.exports = { CredentialService };
