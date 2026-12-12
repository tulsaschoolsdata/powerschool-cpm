const vscode = require('vscode');
const { PublicClientApplication, CryptoProvider } = require('@azure/msal-node');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const PS_AUTH_PROVIDER_ID = 'powerschool-sso';
const PS_AUTH_PROVIDER_MANUAL_ID = 'powerschool-sso-manual';
const REDIRECT_URI = 'vscode://tulsaschoolsdata.ps-vscode-cpm/auth-callback';

class PowerSchoolAuthProvider {
    constructor(context, pendingAuthCallbacks, { manualMode = false } = {}) {
        this._context = context;
        this._pendingCallbacks = pendingAuthCallbacks;
        this._manualMode = manualMode;
        // Each provider uses its own SecretStorage key so sessions don't collide.
        this._storageKey = manualMode
            ? PS_AUTH_PROVIDER_MANUAL_ID + '-session'
            : PS_AUTH_PROVIDER_ID + '-session';
        this._sessionChangeEmitter = new vscode.EventEmitter();
        this.onDidChangeSessions = this._sessionChangeEmitter.event;
    }

    async getSessions(_scopes) {
        const raw = await this._context.secrets.get(this._storageKey);
        if (!raw) return [];
        try { return [JSON.parse(raw)]; } catch { return []; }
    }

    async createSession(scopes) {
        if (!vscode.workspace.getConfiguration('ps-vscode-cpm').get('loginMethods.sso', false)) {
            throw new Error('SSO sign-in is turned off. Check ps-vscode-cpm.loginMethods.sso to use it.');
        }

        let idToken = null;
        let idTokenExpiry = null;
        let account = { id: crypto.randomUUID(), label: 'PowerSchool User' };
        let cookies = null;

        if (!this._manualMode) {
            // Preferred path: drive a real browser with Playwright. It reads HttpOnly
            // cookies directly, so no MSAL token and no cookie paste are needed. The
            // persistent profile means later sign-ins reuse the Microsoft session.
            cookies = await this._acquirePSCookiesViaPlaywright();
        }

        if (!cookies && !this._manualMode) {
            // Fallback: MSAL Phase 1 warms the browser's Microsoft session so the
            // subsequent PS visit completes SSO without a second login prompt.
            ({ idToken, idTokenExpiry } = await this._acquireMicrosoftToken());
            const tokenData = JSON.parse(
                Buffer.from(idToken.split('.')[1], 'base64url').toString()
            );
            account = {
                id: tokenData.oid,
                label: tokenData.preferred_username ?? tokenData.email ?? 'PowerSchool User'
            };
        }

        if (!cookies) {
            const config = vscode.workspace.getConfiguration('ps-vscode-cpm');
            const serverUrl = config.get('serverUrl', '').replace(/\/$/, '');
            cookies = await this._guidedCookiePaste(serverUrl);
        }

        const sessionData = {
            idToken,
            idTokenExpiry,
            jsessionid: cookies.jsessionid,
            psaid: cookies.psaid,
            psSessionCaptured: Date.now()
        };
        const session = {
            id: crypto.randomUUID(),
            accessToken: JSON.stringify(sessionData),
            account,
            scopes: scopes ?? ['openid', 'profile', 'email']
        };
        await this._context.secrets.store(this._storageKey, JSON.stringify(session));
        this._sessionChangeEmitter.fire({ added: [session], removed: [], changed: [] });
        return session;
    }

    async removeSession(sessionId) {
        await this._context.secrets.delete(this._storageKey);
        this._sessionChangeEmitter.fire({ added: [], removed: [{ id: sessionId }], changed: [] });
    }

    /** Sign out of whatever session this provider has stored (used when SSO is unchecked). */
    async clearAll() {
        const [session] = await this.getSessions();
        if (session) await this.removeSession(session.id);
    }

    // ── Phase 1: Microsoft OIDC token via vscode:// URI handler ────────────

    async _acquireMicrosoftToken() {
        const config = vscode.workspace.getConfiguration('ps-vscode-cpm');
        const tenantId = config.get('oidcTenantId', '');
        const clientId = config.get('oidcClientId', '');
        if (!tenantId || !clientId) {
            throw new Error(
                'ps-vscode-cpm.oidcTenantId and ps-vscode-cpm.oidcClientId must be set for SSO authentication.'
            );
        }

        const cryptoProvider = new CryptoProvider();
        const { verifier, challenge } = await cryptoProvider.generatePkceCodes();
        const nonce = crypto.randomUUID();

        const params = new URLSearchParams({
            client_id: clientId,
            response_type: 'code',
            redirect_uri: REDIRECT_URI,
            scope: 'openid profile email',
            response_mode: 'query',
            state: nonce,
            code_challenge: challenge,
            code_challenge_method: 'S256'
        });
        const authUrl =
            `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize?${params}`;

        const code = await new Promise((resolve, reject) => {
            this._pendingCallbacks.set(nonce, { resolve, reject });
            vscode.env.openExternal(vscode.Uri.parse(authUrl));
            const timer = setTimeout(() => {
                this._pendingCallbacks.delete(nonce);
                reject(new Error('PowerSchool SSO login timed out after 5 minutes.'));
            }, 300_000);
            // Store timer so it can be cancelled when the callback fires naturally.
            // The pending callback wrapper handles resolution; timer just handles timeout.
            const original = this._pendingCallbacks.get(nonce);
            this._pendingCallbacks.set(nonce, {
                resolve: (v) => { clearTimeout(timer); original.resolve(v); },
                reject:  (e) => { clearTimeout(timer); original.reject(e); }
            });
        });

        // Exchange auth code for tokens.
        // acquireTokenByCode with explicit codeVerifier avoids the MSAL v5.x bug that
        // omits code_verifier from the token request (Azure error 7000218).
        const pca = new PublicClientApplication({
            auth: {
                clientId,
                authority: `https://login.microsoftonline.com/${tenantId}/v2.0`
            }
        });
        const result = await pca.acquireTokenByCode({
            code,
            scopes: ['openid', 'profile', 'email'],
            redirectUri: REDIRECT_URI,
            codeVerifier: verifier
        });

        const idTokenExpiry = result.expiresOn?.getTime() ?? (Date.now() + 3_600_000);
        return { idToken: result.idToken, idTokenExpiry };
    }

    // ── Phase 2: PS session cookies ─────────────────────────────────────────

    /**
     * Drive the user's installed browser with Playwright, let them complete SSO,
     * then read the session cookies straight off the browser context. Unlike a
     * webview, this sees HttpOnly cookies.
     * @returns {Promise<{jsessionid: string, psaid: string} | null>} null if unavailable or failed
     */
    async _acquirePSCookiesViaPlaywright() {
        const config = vscode.workspace.getConfiguration('ps-vscode-cpm');
        if (!config.get('ssoUsePlaywright', true)) return null;

        const serverUrl = config.get('serverUrl', '').replace(/\/$/, '');
        if (!serverUrl) return null;

        let chromium;
        try {
            ({ chromium } = require('playwright-core'));
        } catch {
            return null; // playwright-core missing — fall back
        }

        const channel = config.get('ssoBrowserChannel', 'chrome');
        const timeoutMs = config.get('ssoBrowserTimeoutSeconds', 180) * 1000;

        // Persistent profile: the Microsoft session survives between sign-ins, so
        // after the first interactive login later captures complete untouched.
        const userDataDir = path.join(this._context.globalStorageUri.fsPath, 'sso-browser');
        await fs.promises.mkdir(userDataDir, { recursive: true });

        let context = null;
        try {
            context = await chromium.launchPersistentContext(userDataDir, {
                channel,
                headless: false,
                viewport: null,
                // Keep extensions enabled so a password manager installed in this profile works
                ignoreDefaultArgs: ['--disable-extensions']
            });

            return await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'PowerSchool SSO — complete sign-in in the browser window',
                cancellable: true
            }, async (_progress, token) => {
                const page = context.pages()[0] ?? await context.newPage();
                await page.goto(`${serverUrl}/admin/home.html`, { waitUntil: 'domcontentloaded' });

                // psaid is only issued once PS has established an authenticated
                // session, so its presence is the completion signal.
                const deadline = Date.now() + timeoutMs;
                while (Date.now() < deadline && !token.isCancellationRequested) {
                    const jar = await context.cookies(serverUrl);
                    const jsessionid = jar.find(c => c.name === 'JSESSIONID')?.value;
                    const psaid = jar.find(c => c.name === 'psaid')?.value;
                    if (jsessionid && psaid) return { jsessionid, psaid };
                    await new Promise(r => setTimeout(r, 1000));
                }
                return null;
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showWarningMessage(
                `PowerSchool SSO browser capture unavailable (${msg}). Falling back to cookie paste.`
            );
            return null;
        } finally {
            if (context) await context.close().catch(() => {});
        }
    }

    async _guidedCookiePaste(serverUrl) {
        // Open PS in the browser. For sso mode, Microsoft session is active so SSO should
        // auto-complete silently. For sso-manual mode, this is the primary browser open.
        await vscode.env.openExternal(vscode.Uri.parse(`${serverUrl}/admin/home.html`));

        return new Promise((resolve, reject) => {
            let settled = false;
            const settle = (fn, val) => {
                if (!settled) { settled = true; fn(val); }
            };

            const panel = vscode.window.createWebviewPanel(
                'ps-cookie-paste',
                'PowerSchool — Paste Session Cookies',
                vscode.ViewColumn.Active,
                { enableScripts: true }
            );

            panel.webview.onDidReceiveMessage(msg => {
                // Settle the promise BEFORE disposing so onDidDispose fires after settled=true.
                if (msg.type === 'submit') {
                    settle(resolve, { jsessionid: msg.jsessionid, psaid: msg.psaid });
                } else {
                    settle(reject, new Error('Cookie capture cancelled.'));
                }
                panel.dispose();
            });

            panel.onDidDispose(() => settle(reject, new Error('Cookie capture cancelled.')));

            panel.webview.html = `<!DOCTYPE html>
<html>
<head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';">
    <style>
        body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); padding: 1.5rem; max-width: 640px; }
        h2 { margin-top: 0; }
        .step { background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-widget-border);
                border-radius: 4px; padding: 1rem; margin-bottom: 1rem; }
        .step code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background);
                     padding: 2px 5px; border-radius: 3px; }
        input { width: 100%; box-sizing: border-box; padding: 6px 8px; margin-top: 4px;
                background: var(--vscode-input-background); color: var(--vscode-input-foreground);
                border: 1px solid var(--vscode-input-border); border-radius: 2px; font-family: monospace; }
        button { margin-top: 1rem; padding: 8px 20px; background: var(--vscode-button-background);
                 color: var(--vscode-button-foreground); border: none; border-radius: 2px; cursor: pointer; }
        button:hover { background: var(--vscode-button-hoverBackground); }
        .error { color: var(--vscode-errorForeground); font-size: 0.85em; display: none; margin-top: 4px; }
    </style>
</head>
<body>
    <h2>PowerSchool SSO — Session Cookies</h2>
    <p>Your browser opened PowerSchool and should have logged you in automatically via SSO. Complete the two steps below.</p>

    <div class="step">
        <strong>Step 1 — Open Cookie Inspector</strong><br>
        In the browser tab that opened PowerSchool:<br>
        Press <code>F12</code> → <strong>Application</strong> tab → <strong>Cookies</strong>
        → <code>${serverUrl}</code>
    </div>

    <div class="step">
        <strong>Step 2 — Copy Cookie Values</strong><br>
        <label>JSESSIONID <small>(32-character hex)</small></label>
        <input type="password" id="jsessionid" placeholder="e.g. DB7711C903843E583395E593CB5FC081" autocomplete="off">
        <div class="error" id="jsErr">JSESSIONID should be a 32-character hex string.</div>

        <label style="margin-top:0.75rem;display:block;">psaid <small>(contains &lt;-V2-&gt;)</small></label>
        <input type="password" id="psaid" placeholder="e.g. &lt;-V2-&gt;nn/nnn..." autocomplete="off">
        <div class="error" id="psErr">psaid should contain &lt;-V2-&gt; markers.</div>

        <button onclick="submit()">Submit</button>
    </div>

    <script>
    const vscode = acquireVsCodeApi();
    function submit() {
        const jsessionid = document.getElementById('jsessionid').value.trim();
        const psaid = document.getElementById('psaid').value.trim();
        let ok = true;
        const jsOk = jsessionid.length === 32 && /^[0-9a-fA-F]+$/.test(jsessionid);
        document.getElementById('jsErr').style.display = jsOk ? 'none' : 'block';
        if (!jsOk) ok = false;
        const psOk = psaid.includes('<-V2->');
        document.getElementById('psErr').style.display = psOk ? 'none' : 'block';
        if (!psOk) ok = false;
        if (ok) vscode.postMessage({ type: 'submit', jsessionid, psaid });
    }
    document.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    </script>
</body>
</html>`;
        });
    }
}

module.exports = { PowerSchoolAuthProvider, PS_AUTH_PROVIDER_ID, PS_AUTH_PROVIDER_MANUAL_ID };
