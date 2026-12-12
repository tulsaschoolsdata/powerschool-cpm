// Session-login credentials (PS_USER / PS_PASS) from safe sources only.
//
// Order, first source that supplies BOTH keys wins:
//   1. secure store: macOS Keychain (service "powerschool", shared with ps-mcp) or VS Code
//      SecretStorage elsewhere; or the 1Password CLI (op); or the Bitwarden CLI (bw)
//   2. .env.local, then .env.development.local in the repo root (git-ignored, untracked), or
//      one global env file instead of the repo files
// Plain .env and every other .env.* file is never read; secret-looking keys in them are reported.
//
// No vscode import: everything external comes in through `deps`, so this is unit tested
// with `node --test`. Values are never logged or put in error messages.

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const KEYCHAIN_SERVICE = 'powerschool';
const SECRET_PREFIX = 'powerschool:'; // VS Code SecretStorage key prefix (Windows / Linux)
const CREDENTIAL_KEYS = ['PS_USER', 'PS_PASS'];
const ALLOWED_ENV_NAMES = ['.env.local', '.env.development.local'];
const ENV_FILE_RE = /^\.env(\..+)?$/;
const SECRET_KEY_RE = /PASS|SECRET|TOKEN|KEY|CLIENT_ID/i;
const CLIENT_SECRET_RE = /CLIENT_SECRET/i;
const CLIENT_ID_RE = /CLIENT_ID|TENANT_ID/i;
const KEYCHAIN_NOT_FOUND = 44; // exit code of `security find-generic-password` when the item is missing

/**
 * Run a program without a shell. Resolves stdout; rejects with an Error carrying `code` and `stderr`.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ input?: string, env?: NodeJS.ProcessEnv, cwd?: string }} [opts]
 * @returns {Promise<string>}
 */
function defaultRun(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(cmd, args, {
            env: opts.env ?? process.env,
            cwd: opts.cwd,
            timeout: 120_000, // long enough for a Touch ID / unlock prompt
            maxBuffer: 1 << 20,
            windowsHide: true
        }, (err, stdout, stderr) => {
            if (err) {
                const e = /** @type {any} */ (new Error(`${cmd} failed`));
                e.code = /** @type {any} */ (err).code; // exit status (number) or 'ENOENT'
                e.stderr = String(stderr || '').slice(0, 300);
                reject(e);
            } else {
                resolve(String(stdout));
            }
        });
        if (opts.input !== undefined) child.stdin?.end(opts.input);
    });
}

/** Strip exactly one trailing newline that CLIs add after a value. */
const chomp = (s) => s.replace(/\r?\n$/, '');

/**
 * Parse a dotenv file. Supports KEY=value, export KEY=value, quotes, and comments.
 * @param {string} text
 * @returns {Map<string, string>}
 */
function parseEnv(text) {
    const out = new Map();
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
        if (!m) continue;
        let value = m[2];
        const quote = value[0];
        if ((quote === '"' || quote === "'") && value.lastIndexOf(quote) > 0) {
            value = value.slice(1, value.lastIndexOf(quote));
            if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\(["\\])/g, '$1');
        } else {
            value = value.replace(/\s+#.*$/, '').trim();
        }
        out.set(m[1], value);
    }
    return out;
}

/**
 * Accounts to try for one key, host-specific first.
 * @param {string} key @param {string} [host]
 */
const accountsFor = (key, host) => (host ? [`${host}/${key}`, key] : [key]);

/** @param {string} p */
const expandHome = (p) => (p.startsWith('~/') || p === '~' ? path.join(os.homedir(), p.slice(1)) : p);

/**
 * git status of one file. Exit codes: ls-files --error-unmatch 0 = tracked; check-ignore 0 = ignored,
 * 1 = not ignored, 128 = not a git repo. `sharedIgnore` is true when the matching rule is in a
 * .gitignore inside the repo (so every clone ignores it), not only in a global or .git/info/exclude rule.
 */
async function gitStatusOf(filePath, run) {
    const dir = path.dirname(filePath);
    const name = path.basename(filePath);
    const exitOf = async (args) => {
        try { return { code: 0, out: await run('git', ['-C', dir, ...args]) }; } catch (e) { return { code: typeof e.code === 'number' ? e.code : -1, out: '' }; }
    };
    const ignored = await exitOf(['check-ignore', '-v', '--', name]);
    if (ignored.code === 128 || ignored.code === -1) return { inRepo: false, tracked: false, ignored: false, sharedIgnore: false };
    const tracked = (await exitOf(['ls-files', '--error-unmatch', '--', name])).code === 0;
    // -v output: "<source>:<line>:<pattern>\t<path>"; repo .gitignore sources are relative paths
    const source = ignored.out.split(':')[0];
    const sharedIgnore = ignored.code === 0 && !path.isAbsolute(source) && !source.startsWith('.git/');
    return { inRepo: true, tracked, ignored: ignored.code === 0, sharedIgnore };
}

/**
 * Is this env file allowed to supply secrets? Returns the reason when not.
 * @param {string} filePath
 * @param {{ global?: boolean }} kind
 * @param {{ run: typeof defaultRun }} deps
 * @returns {Promise<{ usable: boolean, reason?: string }>}
 */
async function checkEnvFile(filePath, kind, deps) {
    const name = path.basename(filePath);
    if (!ALLOWED_ENV_NAMES.includes(name)) {
        return { usable: false, reason: `${name} may not hold secrets; only ${ALLOWED_ENV_NAMES.join(' or ')} can` };
    }
    const git = await gitStatusOf(filePath, deps.run);
    if (kind.global) {
        if (git.inRepo) return { usable: false, reason: `global env file ${filePath} is inside a git repository` };
        return { usable: true };
    }
    if (!git.inRepo) return { usable: false, reason: `${name} is not in a git repository, so it cannot be git-ignored` };
    if (git.tracked) return { usable: false, reason: `${name} is tracked by git` };
    if (!git.ignored) return { usable: false, reason: `${name} is not git-ignored` };
    return { usable: true };
}

/**
 * Report problems with .env* files in a folder. Runs regardless of which sign-in method is on.
 * @param {string} root
 * @param {{ run?: typeof defaultRun, platform?: string }} [deps]
 * @returns {Promise<Array<{ file: string, level: 'warning' | 'note', message: string }>>}
 */
async function scanEnvFiles(root, deps = {}) {
    const run = deps.run ?? defaultRun;
    const platform = deps.platform ?? process.platform;
    /** @type {Array<{ file: string, level: 'warning' | 'note', message: string }>} */
    const findings = [];
    let names;
    try {
        names = fs.readdirSync(root).filter(n => ENV_FILE_RE.test(n)).sort();
    } catch {
        return findings;
    }

    for (const name of names) {
        const file = path.join(root, name);
        let vars;
        try {
            if (!fs.statSync(file).isFile()) continue;
            vars = parseEnv(fs.readFileSync(file, 'utf8'));
        } catch {
            continue;
        }
        const keysWithValues = [...vars].filter(([, v]) => v !== '').map(([k]) => k);
        const add = (level, message) => findings.push({ file: name, level, message });

        if (!ALLOWED_ENV_NAMES.includes(name)) {
            const secretKeys = keysWithValues.filter(k => SECRET_KEY_RE.test(k));
            if (secretKeys.length) {
                add('warning', `contains ${secretKeys.join(', ')}. Secrets are only allowed in a git-ignored .env.local or .env.development.local; this file is never read.`);
            }
            continue;
        }

        const check = await checkEnvFile(file, {}, { run });
        if (!check.usable) add('warning', `won't be used: ${check.reason}.`);
        else if (!(await gitStatusOf(file, run)).sharedIgnore) {
            add('note', `is ignored only by your global gitignore or .git/info/exclude, not by this repo's .gitignore, so other clones won't ignore it. Add it to .gitignore.`);
        }
        if (platform !== 'win32') {
            const mode = fs.statSync(file).mode & 0o777;
            if (mode & 0o077) add('warning', `is readable by other users (mode ${mode.toString(8)}). Run "chmod 600 ${name}".`);
        }
        const secrets = keysWithValues.filter(k => CLIENT_SECRET_RE.test(k));
        if (secrets.length) add('warning', `contains ${secrets.join(', ')}. Client secrets aren't used; remove them.`);
        const ids = keysWithValues.filter(k => CLIENT_ID_RE.test(k) && !CLIENT_SECRET_RE.test(k));
        if (ids.length) add('note', `contains ${ids.join(', ')}. These aren't read from env files; for the MSAL step set oidcTenantId / oidcClientId in your user settings.`);
    }
    return findings;
}

// ── Secure stores ───────────────────────────────────────────────────────────

/** @returns {Promise<string | null>} */
async function keychainRead(account, run) {
    try {
        return chomp(await run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w']));
    } catch (e) {
        if (e.code === KEYCHAIN_NOT_FOUND) return null;
        throw new Error(`Keychain read failed for ${KEYCHAIN_SERVICE}/${account}`);
    }
}

/**
 * Write through `security -i` so the value is on stdin, hex-encoded, never in a process argument list.
 * @param {string} account @param {string} value @param {typeof defaultRun} run
 */
async function keychainWrite(account, value, run) {
    if (!/^[A-Za-z0-9._/-]+$/.test(account)) throw new Error('Invalid Keychain account name');
    const hex = Buffer.from(value, 'utf8').toString('hex');
    await run('security', ['-i'], {
        input: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -X ${hex}\n`
    });
    // `security -i` exits 0 even when a command fails, so read the value back to confirm.
    if ((await keychainRead(account, run)) !== value) {
        throw new Error(`Keychain write failed for ${KEYCHAIN_SERVICE}/${account}`);
    }
}

/**
 * Read both keys from the OS store (Keychain on macOS, VS Code SecretStorage elsewhere).
 * @returns {Promise<{ username: string, password: string, source: string } | null>}
 */
async function readOsStore(host, deps) {
    const found = {};
    for (const key of CREDENTIAL_KEYS) {
        for (const account of accountsFor(key, host)) {
            const value = deps.platform === 'darwin'
                ? await keychainRead(account, deps.run)
                : await deps.secretsGet(SECRET_PREFIX + account);
            if (value) { found[key] = { value, account }; break; }
        }
    }
    if (!found.PS_USER || !found.PS_PASS) return null;
    const where = deps.platform === 'darwin' ? `Keychain ${KEYCHAIN_SERVICE}/${found.PS_PASS.account}` : `VS Code secret storage (${found.PS_PASS.account})`;
    return { username: found.PS_USER.value, password: found.PS_PASS.value, source: where };
}

/** Look up a password-manager reference, host-specific first. */
function refFor(refs, key, host) {
    for (const account of accountsFor(key, host)) {
        const ref = refs?.[account];
        if (typeof ref === 'string' && ref.trim()) return ref.trim();
    }
    return null;
}

async function read1Password(host, refs, deps) {
    const userRef = refFor(refs, 'PS_USER', host);
    const passRef = refFor(refs, 'PS_PASS', host);
    if (!userRef || !passRef) {
        throw new Error('1Password is selected but session.passwordManagerRefs has no PS_USER and PS_PASS references (op://vault/item/field).');
    }
    for (const ref of [userRef, passRef]) {
        if (!ref.startsWith('op://')) throw new Error('1Password references must start with op://');
    }
    const read = async (ref) => {
        try {
            return await deps.run('op', ['read', '--no-newline', ref]);
        } catch (e) {
            if (e.code === 'ENOENT') throw new Error('1Password CLI (op) is not installed.');
            throw new Error('1Password CLI could not read the item. In the 1Password app, turn on Settings → Developer → "Integrate with 1Password CLI", or run "op signin".');
        }
    };
    return { username: await read(userRef), password: await read(passRef), source: '1Password' };
}

async function readBitwarden(host, refs, deps) {
    const userItem = refFor(refs, 'PS_USER', host);
    const passItem = refFor(refs, 'PS_PASS', host);
    if (!userItem || !passItem) {
        throw new Error('Bitwarden is selected but session.passwordManagerRefs has no PS_USER and PS_PASS item IDs.');
    }
    const bw = deps.bitwarden;
    const envWith = (session) => ({ ...deps.env, ...(session ? { BW_SESSION: session } : {}) });
    const call = async (args, env) => {
        try {
            return await deps.run('bw', [...args, '--nointeraction'], { env });
        } catch (e) {
            if (e.code === 'ENOENT') throw new Error('Bitwarden CLI (bw) is not installed.');
            throw new Error(`Bitwarden CLI failed (bw ${args[0]}).`);
        }
    };

    let session = bw.getSession();
    let status;
    try {
        status = JSON.parse(await call(['status'], envWith(session))).status;
    } catch (e) {
        throw e instanceof SyntaxError ? new Error('Bitwarden CLI returned an unexpected status.') : e;
    }
    if (status === 'unauthenticated') {
        throw new Error('Bitwarden CLI is not logged in. Run "bw login" once in a terminal.');
    }
    if (status !== 'unlocked') {
        const master = await bw.promptPassword();
        if (!master) throw new Error('Bitwarden unlock cancelled.');
        // The master password goes only into the child's environment, never into arguments.
        session = chomp(await call(['unlock', '--raw', '--passwordenv', 'BW_PW_TMP'], { ...deps.env, BW_PW_TMP: master })).trim();
        if (!session) throw new Error('Bitwarden unlock failed.');
        bw.setSession(session);
    }
    const env = envWith(session);
    return {
        username: chomp(await call(['get', 'username', userItem], env)),
        password: chomp(await call(['get', 'password', passItem], env)),
        source: 'Bitwarden'
    };
}

/**
 * Read PS_USER / PS_PASS from the first source that has both.
 * @param {object} opts
 * @param {string} [opts.host] PowerSchool host, for host-specific entries
 * @param {'os' | '1password' | 'bitwarden'} [opts.secureStore]
 * @param {Record<string, string>} [opts.refs] session.passwordManagerRefs
 * @param {'repo' | 'global'} [opts.envFileLocation]
 * @param {string} [opts.globalEnvFile]
 * @param {string} [opts.root] repo root for repo env files
 * @param {object} deps run, platform, env, secretsGet, bitwarden {getSession,setSession,promptPassword}
 * @returns {Promise<{ credentials: { username: string, password: string, source: string } | null, problems: string[] }>}
 */
async function getCredentials(opts, deps) {
    const d = { run: defaultRun, platform: process.platform, env: process.env, ...deps };
    /** @type {string[]} */
    const problems = [];

    try {
        const store = opts.secureStore ?? 'os';
        const creds = store === '1password' ? await read1Password(opts.host, opts.refs, d)
            : store === 'bitwarden' ? await readBitwarden(opts.host, opts.refs, d)
            : await readOsStore(opts.host, d);
        if (creds?.username && creds.password) return { credentials: creds, problems };
    } catch (e) {
        problems.push(e instanceof Error ? e.message : String(e));
    }

    const files = (opts.envFileLocation ?? 'repo') === 'global'
        ? [{ file: expandHome(opts.globalEnvFile || '~/.config/powerschool/.env.local'), global: true }]
        : (opts.root ? ALLOWED_ENV_NAMES.map(n => ({ file: path.join(opts.root, n), global: false })) : []);

    for (const { file, global } of files) {
        if (!fs.existsSync(file)) continue;
        const check = await checkEnvFile(file, { global }, d);
        if (!check.usable) { problems.push(`${check.reason}; not used.`); continue; }
        const vars = parseEnv(fs.readFileSync(file, 'utf8'));
        if (vars.get('PS_USER') && vars.get('PS_PASS')) {
            return {
                credentials: { username: vars.get('PS_USER'), password: vars.get('PS_PASS'), source: global ? file : path.basename(file) },
                problems
            };
        }
    }
    return { credentials: null, problems };
}

module.exports = {
    KEYCHAIN_SERVICE,
    SECRET_PREFIX,
    ALLOWED_ENV_NAMES,
    defaultRun,
    parseEnv,
    checkEnvFile,
    scanEnvFiles,
    keychainRead,
    keychainWrite,
    getCredentials
};
