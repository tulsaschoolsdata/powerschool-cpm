const vscode = require('vscode');
const { PowerSchoolAPI } = require('./modules/powerschool-api');
const { PowerSchoolAuthProvider, PS_AUTH_PROVIDER_ID, PS_AUTH_PROVIDER_MANUAL_ID } = require('./modules/powerschool-auth-provider');
const { PowerSchoolTreeProvider } = require('./modules/tree-provider');
const {
    registerCommands,
    registerFileCommands,
    registerPluginCommands,
    registerSnippetCommands
} = require('./modules/commands');
const pathUtils = require('./modules/path-utils');
const { readLoginMethods, migrateAuthMethod } = require('./modules/login-methods');
const { CredentialService } = require('./modules/credentials');
const { getOutputChannel } = require('./modules/commands');

/** @type {CredentialService | null} kept for deactivate() */
let credentialService = null;
const {
    ServerInfoProvider,
    CommandsProvider,
    TemplatesProvider,
    SnippetsProvider
} = require('./modules/panel-providers');

function activate(context) {
    // Get workspace folder - use the first workspace folder as root
    let pluginFilesRoot = pathUtils.getPluginFilesRoot();

    // Initialize PowerSchool API and Tree Provider
    const api = new PowerSchoolAPI();
    let initError = null;

    // Shared map: nonce → {resolve, reject} for PKCE auth code callbacks
    const pendingAuthCallbacks = new Map();

    // URI handler: receives vscode://tulsaschoolsdata.ps-vscode-cpm/auth-callback?code=...&state=<nonce>
    context.subscriptions.push(
        vscode.window.registerUriHandler({
            handleUri(uri) {
                const params = new URLSearchParams(uri.query);
                const nonce = params.get('state');
                const cb = pendingAuthCallbacks.get(nonce);
                if (cb) {
                    pendingAuthCallbacks.delete(nonce);
                    params.get('error')
                        ? cb.reject(new Error(params.get('error_description') ?? params.get('error') ?? 'SSO error'))
                        : cb.resolve(params.get('code') ?? '');
                }
            }
        })
    );

    // Register the full SSO auth provider (Phase 1 MSAL + Phase 2 guided cookie paste)
    const authProvider = new PowerSchoolAuthProvider(context, pendingAuthCallbacks);
    context.subscriptions.push(
        vscode.authentication.registerAuthenticationProvider(
            PS_AUTH_PROVIDER_ID,
            'PowerSchool SSO',
            authProvider,
            { supportsMultipleAccounts: false }
        )
    );

    // Register the manual SSO auth provider (Phase 2 only — guided cookie paste)
    const manualAuthProvider = new PowerSchoolAuthProvider(context, pendingAuthCallbacks, { manualMode: true });
    context.subscriptions.push(
        vscode.authentication.registerAuthenticationProvider(
            PS_AUTH_PROVIDER_MANUAL_ID,
            'PowerSchool SSO (Manual)',
            manualAuthProvider,
            { supportsMultipleAccounts: false }
        )
    );

    api.setAuthProvider(authProvider, manualAuthProvider);
    api.setGlobalState(context.globalState);

    // Session-login credentials: secure store or git-ignored env file only, never settings.
    credentialService = new CredentialService(context);
    api.setCredentialService(credentialService);
    credentialService.migrateLegacySettings().catch(() => {});

    // Sign-in methods are opt-in checkboxes. With neither checked the tree shows a
    // "Set up sign-in" welcome view and nothing connects or prompts.
    const updateLoginMethodContext = () => {
        const methods = readLoginMethods(vscode.workspace.getConfiguration('ps-vscode-cpm'));
        vscode.commands.executeCommand('setContext', 'ps-vscode-cpm.noLoginMethod', !methods.session && !methods.sso);
    };
    updateLoginMethodContext();
    migrateLoginMethods(context).catch(() => { /* settings stay as they are; user can set the checkboxes */ });

    try {
        api.initialize(); // Load configuration from VS Code settings
    } catch (error) {
        initError = error;
    }

    // Set workspace state for persistent cache storage
    api.setWorkspaceState(context.workspaceState);

    const treeProvider = new PowerSchoolTreeProvider(api, pluginFilesRoot);

    // Initialize schema root from setting (default web_root = null)
    const initialContentRoot = vscode.workspace.getConfiguration('ps-vscode-cpm').get('contentRoot', 'web_root');
    treeProvider.schemaRoot = initialContentRoot === 'web_root' ? null : initialContentRoot;

    // Register custom content provider for powerschool: scheme (for virtual document viewing)
    const powerschoolContentProvider = {
        provideTextDocumentContent: async (uri) => {
            // uri.path is the PowerSchool remote path
            const remotePath = uri.path;
            // Use API to fetch file content
            try {
                const content = await api.downloadFileContent(remotePath);
                return content || '';
            } catch (err) {
                return `Error loading remote file: ${err.message}`;
            }
        }
    };
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider('powerschool', powerschoolContentProvider)
    );

    // builtin: scheme — serves the original builtInText for "Compare with Original" diff views
    const builtinContentProvider = {
        provideTextDocumentContent: async (uri) => {
            const remotePath = uri.path;
            try {
                const metadata = await api.downloadFileWithMetadata(remotePath);
                const raw = /** @type {any} */ (metadata.rawResponse);
                return (raw && raw.builtInText) || '// No original content available';
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return `// Error loading original: ${msg}`;
            }
        }
    };
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider('builtin', builtinContentProvider)
    );
    
    // Store globally for cleanup and inter-extension access
    global.powerschoolCpmTreeProvider = treeProvider;
    global.powerschoolCpmApi = api;

    // Watch for workspace changes to update the tree provider
    const workspaceWatcher = vscode.workspace.onDidChangeWorkspaceFolders(() => {
        pluginFilesRoot = pathUtils.getPluginFilesRoot();
        treeProvider.localRootPath = pluginFilesRoot;
        treeProvider.refresh();
    });

    // Watch for configuration changes to update API settings.
    // Responds to both ps-vscode-cpm.* and ps-plugin.workspaceRoot (shared with ps-mcp).
    const configWatcher = vscode.workspace.onDidChangeConfiguration(e => {
        const cpmChanged = e.affectsConfiguration('ps-vscode-cpm');
        const sharedRootChanged = e.affectsConfiguration('ps-plugin.workspaceRoot');

        if (cpmChanged) {
            updateLoginMethodContext();
            // Unchecking SSO signs out of both SSO providers so nothing stays signed in.
            if (e.affectsConfiguration('ps-vscode-cpm.loginMethods.sso') &&
                !readLoginMethods(vscode.workspace.getConfiguration('ps-vscode-cpm')).sso) {
                authProvider.clearAll().catch(() => {});
                manualAuthProvider.clearAll().catch(() => {});
            }
            // Drop any unlocked Bitwarden session when session sign-in or its source changes.
            if (e.affectsConfiguration('ps-vscode-cpm.loginMethods.session') ||
                e.affectsConfiguration('ps-vscode-cpm.session')) {
                credentialService?.lockBitwarden();
            }
            api.clearAuth();
            try {
                api.initialize();
                initError = null;
            } catch (error) {
                initError = error;
            }
            const contentRoot = vscode.workspace.getConfiguration('ps-vscode-cpm').get('contentRoot', 'web_root');
            treeProvider.schemaRoot = contentRoot === 'web_root' ? null : contentRoot;
        }

        if ((cpmChanged && e.affectsConfiguration('ps-vscode-cpm.pluginWebRoot')) || sharedRootChanged) {
            pluginFilesRoot = pathUtils.getPluginFilesRoot();
            treeProvider.localRootPath = pluginFilesRoot;
        }

        if (cpmChanged || sharedRootChanged) {
            treeProvider.refresh();
        }
    });

    // Watch for file saves to pre-fetch customContentId (improves publish performance)
    const fileSaveWatcher = vscode.workspace.onDidSaveTextDocument(async (document) => {
        // Always get latest pluginFilesRoot
        const currentPluginFilesRoot = pathUtils.getPluginFilesRoot();
        if (!currentPluginFilesRoot || !document.fileName.startsWith(currentPluginFilesRoot)) {
            return;
        }
        // Calculate PowerSchool path using path-utils
        const remotePath = pathUtils.getRemotePathFromLocal(document.fileName, currentPluginFilesRoot);
        // Skip if not a PowerSchool file type
        if (!/\.(html|htm|js|css|txt)$/i.test(remotePath)) {
            return;
        }
        if (api.contentIdCache.has(remotePath)) {
            return;
        }
        // Only pre-fetch on an existing connection; a file save must never start a sign-in.
        if (!api.sessionValid) {
            return;
        }
        api.downloadFileInfo(remotePath)
            .then(fileInfo => {
                // Pre-fetch customContentId for better publish performance
            })
            .catch(error => {
                // File doesn't exist on PowerSchool - that's fine
            });
    });

    // Initialize panel providers
    const serverInfoProvider = new ServerInfoProvider();
    const commandsProvider = new CommandsProvider();
    const templatesProvider = new TemplatesProvider();
    const snippetsProvider = new SnippetsProvider();
    
    // Watch for configuration changes to refresh server info panel
    const serverInfoConfigWatcher = vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('ps-vscode-cpm')) {
            serverInfoProvider.refresh();
        }
    });
    
    // Register all commands first so they're always available regardless of view setup outcome
    const basicCommands = registerCommands(context, api, treeProvider);
    const fileCommands = registerFileCommands(context, api, treeProvider);
    const pluginCommands = registerPluginCommands(context, api, treeProvider);
    const snippetCommands = registerSnippetCommands(context, api, treeProvider);

    const ssoSignIn = vscode.commands.registerCommand('ps-vscode-cpm.ssoSignIn', async () => {
        try {
            const session = await vscode.authentication.getSession(
                PS_AUTH_PROVIDER_ID,
                ['openid', 'profile', 'email'],
                { createIfNone: true }
            );
            vscode.window.showInformationMessage(
                `Signed in to PowerSchool SSO as ${session.account.label}`
            );
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`PowerSchool SSO sign-in failed: ${msg}`);
        }
    });

    const ssoManualSignIn = vscode.commands.registerCommand('ps-vscode-cpm.ssoManualSignIn', async () => {
        try {
            const session = await vscode.authentication.getSession(
                PS_AUTH_PROVIDER_MANUAL_ID,
                ['openid', 'profile', 'email'],
                { createIfNone: true, forceNewSession: true }
            );
            vscode.window.showInformationMessage(
                `Signed in to PowerSchool (manual SSO) as ${session.account.label}`
            );
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`PowerSchool manual SSO sign-in failed: ${msg}`);
        }
    });

    const storeCredentials = vscode.commands.registerCommand('ps-vscode-cpm.storeCredentials', () =>
        credentialService?.storeCredentialsCommand()
    );

    const chooseLoginMethod = vscode.commands.registerCommand('ps-vscode-cpm.chooseLoginMethod', async () => {
        try {
            const method = await api.promptLoginMethod();
            api.clearAuth();
            treeProvider.refresh();
            vscode.window.showInformationMessage(`PowerSchool CPM will use ${method === 'sso' ? 'SSO' : 'Session'} sign-in for this server.`);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(msg);
        }
    });

    context.subscriptions.push(
        storeCredentials,
        chooseLoginMethod,
        workspaceWatcher,
        configWatcher,
        serverInfoConfigWatcher,
        fileSaveWatcher,
        ssoSignIn,
        ssoManualSignIn,
        ...basicCommands,
        ...fileCommands,
        ...pluginCommands,
        ...snippetCommands
    );

    // Check if tree view already exists and dispose it
    if (global.powerschoolCpmTreeView) {
        try {
            global.powerschoolCpmTreeView.dispose();
        } catch (error) {
            // Silent cleanup
        }
        global.powerschoolCpmTreeView = null;
    }

    let treeView;
    let serverInfoView;
    let commandsView;
    let templatesView;
    let snippetsView;

    try {
        treeView = vscode.window.createTreeView('ps-vscode-cpm-explorer', {
            treeDataProvider: treeProvider,
            showCollapseAll: true
        });

        // Store globally for cleanup
        global.powerschoolCpmTreeView = treeView;

        // Confirm server settings before the tree's first load, since loading triggers sign-in.
        // "Change Settings" puts the connection on hold; the tree shows a Connect button
        // (viewsWelcome, ps-vscode-cpm.connectionOnHold) that runs ps-vscode-cpm.refresh to release it.
        let settingsCheck = null;
        treeProvider.connectionGate = () => {
            if (!settingsCheck) {
                settingsCheck = (async () => {
                    // Not awaited: the warning shouldn't hold up the settings check.
                    credentialService?.reportEnvFindings(getOutputChannel()).catch(() => {});
                    const config = vscode.workspace.getConfiguration('ps-vscode-cpm');
                    const serverUrl = config.get('serverUrl', '(not configured)') || '(not configured)';
                    const pluginWebRoot = config.get('pluginWebRoot', 'web_root') || 'web_root';

                    const choice = await vscode.window.showInformationMessage(
                        `PowerSchool CPM Settings:\n\nServer: ${serverUrl}\nPlugin Root: ${pluginWebRoot}`,
                        { modal: true },
                        'Continue',
                        'Change Settings'
                    );

                    if (choice === 'Change Settings') {
                        await vscode.commands.executeCommand('setContext', 'ps-vscode-cpm.connectionOnHold', true);
                        vscode.commands.executeCommand('workbench.action.openSettings', 'ps-vscode-cpm');
                        return false;
                    }
                    return true;
                })();
            }
            return settingsCheck;
        };
        
        // Register panel tree views
        serverInfoView = vscode.window.createTreeView('ps-vscode-cpm-server-info', {
            treeDataProvider: serverInfoProvider
        });
        
        commandsView = vscode.window.createTreeView('ps-vscode-cpm-commands', {
            treeDataProvider: commandsProvider
        });
        
        templatesView = vscode.window.createTreeView('ps-vscode-cpm-templates', {
            treeDataProvider: templatesProvider
        });
        
        snippetsView = vscode.window.createTreeView('ps-vscode-cpm-snippets', {
            treeDataProvider: snippetsProvider
        });
        
        // Register file decoration provider to color file/folder labels
        const fileDecorator = vscode.window.registerFileDecorationProvider({
            provideFileDecoration(uri) {
                const fileName = uri.path.split('/').pop();

                // Always color .txt files green (should only apply to files)
                if (fileName && fileName.endsWith('.txt')) {
                    return {
                        color: new vscode.ThemeColor('charts.green'),
                        tooltip: 'Text File'
                    };
                }

                // For custom URI schemes (files use this)
                if (uri.scheme === 'plugin') {
                    return {
                        color: new vscode.ThemeColor('symbolIcon.interfaceForeground'),
                        tooltip: 'Plugin File'
                    };
                } else if (uri.scheme === 'custom') {
                    return {
                        color: new vscode.ThemeColor('symbolIcon.classForeground'),
                        tooltip: 'Custom File'
                    };
                }

                // For folders with file:// scheme, check the decoration map
                if (uri.scheme === 'file' && treeProvider.folderDecorations && treeProvider.folderDecorations.size > 0) {
                    for (const [folderPath, decorationType] of treeProvider.folderDecorations) {
                        const normalizedFolderPath = folderPath.replace(/^\/+/g, '');
                        if (uri.path.endsWith(normalizedFolderPath)) {
                            if (decorationType === 'plugin') {
                                return {
                                    color: new vscode.ThemeColor('symbolIcon.interfaceForeground'),
                                    tooltip: 'Plugin Folder'
                                };
                            } else if (decorationType === 'custom') {
                                return {
                                    color: new vscode.ThemeColor('symbolIcon.classForeground'),
                                    tooltip: 'Custom Folder'
                                };
                            }
                        }
                    }
                }

                return undefined;
            }
        });
        context.subscriptions.push(fileDecorator);
        
    } catch (error) {
        vscode.window.showErrorMessage('PowerSchool CPM: Tree view registration failed. Please reload VS Code window.');
    }

    if (treeView) {
        context.subscriptions.push(
            treeView,
            serverInfoView,
            commandsView,
            templatesView,
            snippetsView
        );
    }

    if (initError) {
        const message = initError instanceof Error ? initError.message : String(initError);
        vscode.window
            .showWarningMessage(`PowerSchool CPM: ${message}`, 'Open Settings')
            .then(selection => {
                if (selection === 'Open Settings') {
                    vscode.commands.executeCommand('workbench.action.openSettings', 'ps-vscode-cpm');
                }
            });
    }

    vscode.window.showInformationMessage('PowerSchool CPM: Extension activated! Use the PowerSchool CPM icon in the Activity Bar to access your files.');
}

/**
 * One-time move from the deprecated authMethod setting to the loginMethods checkboxes.
 * Leaves the checkboxes alone if the user has already set either one.
 * @param {vscode.ExtensionContext} context
 */
async function migrateLoginMethods(context) {
    const DONE_KEY = 'ps-vscode-cpm.loginMethodsMigrated';
    if (context.globalState.get(DONE_KEY)) return;

    const config = vscode.workspace.getConfiguration('ps-vscode-cpm');
    const Global = vscode.ConfigurationTarget.Global;
    const valueOf = (key) => {
        const i = config.inspect(key);
        return i?.globalValue ?? i?.workspaceValue ?? i?.workspaceFolderValue;
    };
    const alreadySet = config.inspect('loginMethods.session')?.globalValue !== undefined ||
        config.inspect('loginMethods.sso')?.globalValue !== undefined;

    if (!alreadySet) {
        const methods = migrateAuthMethod({
            authMethod: valueOf('authMethod'),
            hasPassword: Boolean(valueOf('password'))
        });
        if (methods) {
            await config.update('loginMethods.session', methods.session, Global);
            await config.update('loginMethods.sso', methods.sso, Global);
            const on = [methods.sso && 'SSO', methods.session && 'Session'].filter(Boolean).join(' and ');
            vscode.window.showInformationMessage(
                `PowerSchool CPM: sign-in methods are now checkboxes. Turned on: ${on}, based on your old authMethod setting.`,
                'Open Settings'
            ).then(choice => {
                if (choice) vscode.commands.executeCommand('workbench.action.openSettings', 'ps-vscode-cpm.loginMethods');
            });
        }
    }

    if (config.inspect('authMethod')?.globalValue !== undefined) {
        await config.update('authMethod', undefined, Global);
    }
    await context.globalState.update(DONE_KEY, true);
}

function deactivate() {
    // Lock the Bitwarden CLI if this window unlocked it
    const locking = credentialService?.lockBitwarden();
    credentialService = null;
    
    // Dispose tree view
    if (global.powerschoolCpmTreeView) {
        try {
            global.powerschoolCpmTreeView.dispose();
        } catch (error) {
            // Silent cleanup
        }
        global.powerschoolCpmTreeView = null;
    }
    
    if (global.powerschoolCpmTreeProvider) {
        global.powerschoolCpmTreeProvider = null;
    }

    if (global.powerschoolCpmApi) {
        global.powerschoolCpmApi = null;
    }

    // VS Code waits for a returned promise during shutdown
    return locking;
}

module.exports = {
    activate,
    deactivate,
    /**
     * Returns the active PowerSchoolAPI instance.
     * Intended for Phase 2 ps-mcp live API integration:
     *   const cpm = vscode.extensions.getExtension('zuvy.ps-vscode-cpm');
     *   if (cpm?.isActive) { const api = cpm.exports.getPowerSchoolApi(); }
     */
    getPowerSchoolApi: () => global.powerschoolCpmApi
};
