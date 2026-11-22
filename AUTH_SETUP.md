# PowerSchool CPM — Authentication Setup

The extension talks to PowerSchool's CPM endpoints (`/ws/cpm/*`), which are internal APIs
that authenticate with a browser-style session (`JSESSIONID` + `psaid` cookies) rather than
OAuth bearer tokens. Every authentication method below ends in the same place: the extension
holding a valid pair of PowerSchool session cookies.

What differs between the methods is *how* those cookies are obtained.

---

## Choosing a method

Set `ps-vscode-cpm.authMethod` in VS Code settings (`Cmd+,` / `Ctrl+,`, search
"ps-vscode-cpm"). Three values are supported:

| Value | Use when | Requires |
|---|---|---|
| `session` | Your PowerSchool server accepts username/password login. **Default.** | Admin username + password |
| `sso-manual` | Your server is behind SSO and you don't have (or don't want) Azure app config. | Nothing beyond the server URL |
| `sso` | Your server is behind Microsoft Entra ID SSO and an Azure app registration exists. | Azure tenant ID + client ID |

If your district forces SSO, `session` will fail — the login form isn't reachable. Start with
`sso-manual` (works immediately), and move to `sso` once the Azure app is registered.

---

## Method 1 — `session` (username / password)

Traditional login. The extension posts your credentials to PowerSchool's admin login page and
keeps the resulting session cookies.

**Settings**

```json
"ps-vscode-cpm.serverUrl": "https://pstest.yourdistrict.org",
"ps-vscode-cpm.authMethod": "session",
"ps-vscode-cpm.username": "your-admin-username",
"ps-vscode-cpm.password": "your-admin-password"
```

**Notes**
- The account needs admin access with rights to the Custom Page Management pages.
- A dedicated service account is recommended over a personal one.
- `username` / `password` are ignored entirely in both SSO modes.

---

## Method 2 — `sso-manual` (guided cookie paste)

No Azure configuration required. You log in through your normal browser, then hand the
extension the two session cookies.

**Settings**

```json
"ps-vscode-cpm.serverUrl": "https://pstest.yourdistrict.org",
"ps-vscode-cpm.authMethod": "sso-manual"
```

**Flow**

1. Run **"ps-vscode-cpm: Sign In with PowerSchool SSO (Manual Cookie Paste)"** from the
   Command Palette (or just use any CPM feature — you'll be prompted).
2. Your default browser opens `<serverUrl>/admin/home.html`. Complete SSO there as usual.
3. VS Code shows a **"PowerSchool — Paste Session Cookies"** panel.
4. In the browser tab: `F12` → **Application** → **Cookies** → your server's origin.
5. Copy the two values into the panel:
   - `JSESSIONID` — 32-character hex string
   - `psaid` — contains `<-V2->` markers
6. Click **Submit**.

The inputs are masked, validated for shape before submission, and the resulting session is
stored in VS Code's encrypted SecretStorage — never in `settings.json`.

---

## Method 3 — `sso` (automated Microsoft OIDC)

Runs the Microsoft login automatically, then attempts to pick up the PowerSchool session
without you touching DevTools.

### Azure app registration

Register a public client (or reuse an existing one) in Microsoft Entra ID with:

- **Platform**: *Mobile and desktop applications*
- **Redirect URI**: `vscode://tulsaschoolsdata.ps-vscode-cpm/auth-callback`
- **Allow public client flows**: enabled

The redirect URI must match exactly. It is derived from the extension's
`publisher.name` (`tulsaschoolsdata` + `ps-vscode-cpm`) — if either is renamed, the Azure
registration has to be updated to match or the callback will never reach the extension.

No client secret is used. The flow is Authorization Code + PKCE, which is correct for a
public client and means no secret ships inside the extension.

### Settings

```json
"ps-vscode-cpm.serverUrl": "https://pstest.yourdistrict.org",
"ps-vscode-cpm.authMethod": "sso",
"ps-vscode-cpm.oidcTenantId": "3ba516a8-acff-4799-b41e-3e5364ddf80a",
"ps-vscode-cpm.oidcClientId": "14fade49-a2a3-45d0-a603-3a28f1df39c9"
```

(Those IDs are the Tulsa `PowerSchoolTestSSO` app — substitute your own tenant and client.)

### Flow

**Phase 1 — Microsoft token.** Run **"ps-vscode-cpm: Sign In with PowerSchool SSO"**. Your
browser opens the Microsoft authorize URL. After you authenticate, Microsoft redirects to
`vscode://tulsaschoolsdata.ps-vscode-cpm/auth-callback?code=…&state=…`; the OS hands that
back to VS Code, the extension matches the `state` nonce to the pending request, and
exchanges the code (with its PKCE verifier) for an `id_token`.

**Preferred path — automated browser capture.** The extension launches your installed Chrome
(or Edge) via Playwright, opens PowerSchool, and waits while you complete SSO in that window.
It then reads the session cookies straight off the browser — no DevTools, no paste. The
browser profile persists, so later sign-ins reuse your Microsoft session and can complete
without any interaction.

Requires Chrome or Edge installed. Controlled by `ssoUsePlaywright` (default on),
`ssoBrowserChannel`, and `ssoBrowserTimeoutSeconds`.

**Fallback.** If Playwright is unavailable, the browser is blocked, or the wait times out,
the extension falls back to a Microsoft PKCE login (which warms your browser session) followed
by the same guided cookie-paste panel described in Method 2 — so `sso` degrades gracefully
rather than failing.

---

## Session lifetime and renewal

Sessions are cached in SecretStorage per method (the two SSO providers use separate keys and
do not collide). Before each request the extension checks:

- **PowerSchool session** — considered stale after 12 hours from capture.
- **`id_token`** — checked against its expiry (`sso` only; not applicable to `sso-manual`).

If either has expired, a fresh sign-in is triggered automatically. A `401` from any CPM
request in either SSO mode also forces one re-authentication and a single retry before the
error surfaces.

To sign out, remove the account from VS Code's **Accounts** menu (gear icon, bottom-left)
under "PowerSchool SSO" or "PowerSchool SSO (Manual)".

---

## Verification

1. Open the PowerSchool CPM view in the Explorer sidebar.
2. The file tree should populate from the server.
3. Download a file, edit it, and publish it back.

Success looks like a populated tree and working download/publish; the tree failing to load is
the first symptom of an authentication problem.

---

## Troubleshooting

**"ps-vscode-cpm.oidcTenantId and ps-vscode-cpm.oidcClientId must be set"**
`authMethod` is `sso` but the Azure IDs are missing. Fill them in, or switch to `sso-manual`.

**Browser completes login but VS Code never responds**
The redirect URI in Azure doesn't match `vscode://tulsaschoolsdata.ps-vscode-cpm/auth-callback`,
or the OS didn't route the `vscode://` scheme back to VS Code. Verify the URI in the app
registration character-for-character. On Linux, confirm the `vscode://` handler is registered
with `xdg-mime`.

**Login times out after 5 minutes**
The callback never arrived. Same causes as above.

**Azure error 7000218**
The token request went out without `code_verifier`. The extension passes the verifier
explicitly to work around this in MSAL v5.x — if you see it, confirm "Allow public client
flows" is enabled on the app registration.

**Azure error 53003**
Conditional Access blocked the sign-in. This is why device-code flow isn't used; the
interactive browser flow should pass where device code does not.

**Cookie paste rejected**
`JSESSIONID` must be exactly 32 hex characters and `psaid` must contain `<-V2->`. If your
values don't match those shapes, you're likely reading cookies from the wrong origin — check
you selected the PowerSchool server, not an identity provider domain.

**Insufficient permissions (403)**
Authentication worked but the account lacks CPM admin access. Confirm the account can reach
Custom Page Management in the PowerSchool web UI.

---

## Security notes

- All session data lives in VS Code SecretStorage (OS keychain), not in settings files.
- The `sso` flow uses PKCE with no client secret.
- `session` mode stores the password in `settings.json` — use a service account and keep the
  file out of version control.
- `get-id-token.js` in the repo root is a local diagnostic spike, not part of the extension.
  It prints raw tokens to stdout and is gitignored deliberately. Don't commit it or share its
  output.

---

## Known gaps

- `ps-vscode-cpm.oauthClientId` is declared in settings but not read by any code. It was added
  for a PowerSchool `jwt-bearer` token exchange (`POST /oauth/access_token` with the Microsoft
  `id_token` as assertion) that would have replaced the cookie capture. That grant was tested
  and is **not implemented** by this PowerSchool installation, so the setting is inert. See
  `.claude/sso_findings.md` §5.
- The MSAL/PKCE half of `sso` mode is now only a fallback — when Playwright capture succeeds
  it is skipped entirely. It, and the Azure redirect-URI registration it needs, may be
  removable. See `.claude/sso_state.md` §6.
