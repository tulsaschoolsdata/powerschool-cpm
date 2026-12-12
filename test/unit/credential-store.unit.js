const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const store = require('../../modules/credential-store');

// Isolate git from this machine's global config (a global gitignore would hide "not ignored" cases).
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

// A temp git repo with .gitignore listing the two allowed env files.
function makeRepo({ ignore = ['.env.local', '.env.development.local'] } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-cred-'));
    execFileSync('git', ['init', '-q', dir]);
    fs.writeFileSync(path.join(dir, '.gitignore'), ignore.join('\n') + '\n');
    return dir;
}
const write = (dir, name, text, mode = 0o600) => {
    fs.writeFileSync(path.join(dir, name), text);
    fs.chmodSync(path.join(dir, name), mode);
};

// Fake runner: git runs for real; security / op / bw are scripted.
function fakeRun(handlers = {}) {
    const calls = [];
    const run = async (cmd, args, opts = {}) => {
        calls.push({ cmd, args, opts });
        if (cmd === 'git') return store.defaultRun(cmd, args, opts);
        const h = handlers[cmd];
        if (!h) { const e = new Error('missing'); e.code = 'ENOENT'; throw e; }
        return h(args, opts);
    };
    return { run, calls };
}
const notFound = () => { const e = new Error('nf'); e.code = 44; throw e; };
const noBitwarden = { getSession: () => null, setSession: () => {}, promptPassword: async () => undefined };

test('parseEnv handles export, quotes, comments', () => {
    const v = store.parseEnv([
        '# comment', 'export PS_USER=alice', 'PS_PASS="p a#ss\\"x"', "SINGLE='it''s'", 'PLAIN=value # trailing', 'EMPTY=', 'bad line'
    ].join('\n'));
    assert.equal(v.get('PS_USER'), 'alice');
    assert.equal(v.get('PS_PASS'), 'p a#ss"x');
    assert.equal(v.get('PLAIN'), 'value');
    assert.equal(v.get('EMPTY'), '');
    assert.equal(v.has('bad line'), false);
});

test('Keychain wins, host-specific account first', async () => {
    const keychain = { 'pstest.example.org/PS_PASS': 'hostpass', PS_PASS: 'shared', PS_USER: 'alice' };
    const { run } = fakeRun({ security: (args) => keychain[args[args.indexOf('-a') + 1]] ?? notFound() });
    const repo = makeRepo();
    write(repo, '.env.local', 'PS_USER=envuser\nPS_PASS=envpass\n');
    const r = await store.getCredentials({ host: 'pstest.example.org', root: repo }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.deepEqual(r.credentials, { username: 'alice', password: 'hostpass', source: 'Keychain powerschool/pstest.example.org/PS_PASS' });
});

test('falls back to .env.local, then .env.development.local', async () => {
    const { run } = fakeRun({ security: notFound });
    const repo = makeRepo();
    write(repo, '.env.development.local', 'PS_USER=dev\nPS_PASS=devpass\n');
    let r = await store.getCredentials({ root: repo }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.equal(r.credentials.source, '.env.development.local');
    write(repo, '.env.local', 'PS_USER=loc\nPS_PASS=locpass\n');
    r = await store.getCredentials({ root: repo }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.deepEqual(r.credentials, { username: 'loc', password: 'locpass', source: '.env.local' });
});

test('a source must supply both keys', async () => {
    const { run } = fakeRun({ security: (args) => (args.includes('PS_USER') ? 'alice' : notFound()) });
    const repo = makeRepo();
    write(repo, '.env.local', 'PS_USER=loc\nPS_PASS=locpass\n');
    const r = await store.getCredentials({ root: repo }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.equal(r.credentials.source, '.env.local');
});

test('env file not git-ignored, or tracked, is refused', async () => {
    const { run } = fakeRun({ security: notFound });
    const repo = makeRepo({ ignore: [] });
    write(repo, '.env.local', 'PS_USER=a\nPS_PASS=b\n');
    let r = await store.getCredentials({ root: repo }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.equal(r.credentials, null);
    assert.match(r.problems.join(' '), /not git-ignored/);

    const tracked = makeRepo();
    write(tracked, '.env.local', 'PS_USER=a\nPS_PASS=b\n');
    execFileSync('git', ['-C', tracked, 'add', '-f', '.env.local']);
    r = await store.getCredentials({ root: tracked }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.equal(r.credentials, null);
    assert.match(r.problems.join(' '), /tracked by git/);
});

test('env file outside a git repo is refused', async () => {
    const { run } = fakeRun({ security: notFound });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-nogit-'));
    write(dir, '.env.local', 'PS_USER=a\nPS_PASS=b\n');
    const r = await store.getCredentials({ root: dir }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.equal(r.credentials, null);
    assert.match(r.problems.join(' '), /not in a git repository/);
});

test('plain .env is never read', async () => {
    const { run } = fakeRun({ security: notFound });
    const repo = makeRepo();
    write(repo, '.env', 'PS_USER=a\nPS_PASS=b\n');
    const r = await store.getCredentials({ root: repo }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.equal(r.credentials, null);
});

test('global mode reads only the global file, which must be named right and outside git', async () => {
    const { run } = fakeRun({ security: notFound });
    const repo = makeRepo();
    write(repo, '.env.local', 'PS_USER=repo\nPS_PASS=repo\n');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-home-'));
    write(home, '.env.local', 'PS_USER=g\nPS_PASS=gp\n');
    let r = await store.getCredentials(
        { root: repo, envFileLocation: 'global', globalEnvFile: path.join(home, '.env.local') },
        { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.deepEqual(r.credentials, { username: 'g', password: 'gp', source: path.join(home, '.env.local') });

    write(home, 'creds.env', 'PS_USER=g\nPS_PASS=gp\n');
    r = await store.getCredentials(
        { root: repo, envFileLocation: 'global', globalEnvFile: path.join(home, 'creds.env') },
        { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.equal(r.credentials, null);

    r = await store.getCredentials(
        { root: repo, envFileLocation: 'global', globalEnvFile: path.join(repo, '.env.local') },
        { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.equal(r.credentials, null);
    assert.match(r.problems.join(' '), /inside a git repository/);
});

test('VS Code secret storage on Windows/Linux', async () => {
    const secrets = { 'powerschool:PS_USER': 'win', 'powerschool:PS_PASS': 'winpass' };
    const r = await store.getCredentials({}, { platform: 'win32', secretsGet: async (k) => secrets[k], bitwarden: noBitwarden });
    assert.deepEqual(r.credentials, { username: 'win', password: 'winpass', source: 'VS Code secret storage (PS_PASS)' });
});

test('1Password reads op:// references', async () => {
    const { run, calls } = fakeRun({ op: (args) => (args.at(-1).endsWith('username') ? 'opuser' : 'oppass') });
    const refs = { PS_USER: 'op://Work/PS/username', PS_PASS: 'op://Work/PS/password' };
    const r = await store.getCredentials({ secureStore: '1password', refs }, { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.deepEqual(r.credentials, { username: 'opuser', password: 'oppass', source: '1Password' });
    assert.deepEqual(calls[0].args, ['read', '--no-newline', 'op://Work/PS/username']);
});

test('1Password problems are reported, not thrown', async () => {
    let r = await store.getCredentials({ secureStore: '1password', refs: {} }, { platform: 'darwin', bitwarden: noBitwarden });
    assert.match(r.problems[0], /no PS_USER and PS_PASS references/);
    const { run } = fakeRun({});
    r = await store.getCredentials({ secureStore: '1password', refs: { PS_USER: 'op://a/b/c', PS_PASS: 'op://a/b/d' } },
        { run, platform: 'darwin', bitwarden: noBitwarden });
    assert.match(r.problems[0], /not installed/);
});

test('Bitwarden: locked vault is unlocked with the master password in env only', async () => {
    let session = null;
    const { run, calls } = fakeRun({
        bw: (args, opts) => {
            if (args[0] === 'status') return JSON.stringify({ status: opts.env.BW_SESSION === 'S1' ? 'unlocked' : 'locked' });
            if (args[0] === 'unlock') { assert.equal(opts.env.BW_PW_TMP, 'master'); return 'S1\n'; }
            assert.equal(opts.env.BW_SESSION, 'S1');
            return args[1] === 'username' ? 'bwuser\n' : 'bwpass\n';
        }
    });
    const bitwarden = { getSession: () => session, setSession: (s) => { session = s; }, promptPassword: async () => 'master' };
    const refs = { PS_USER: 'item-1', PS_PASS: 'item-1' };
    const r = await store.getCredentials({ secureStore: 'bitwarden', refs }, { run, platform: 'darwin', bitwarden, env: {} });
    assert.deepEqual(r.credentials, { username: 'bwuser', password: 'bwpass', source: 'Bitwarden' });
    assert.equal(session, 'S1');
    assert.ok(calls.every(c => !c.args.includes('master')), 'master password never in arguments');
    assert.ok(calls.every(c => c.args.includes('--nointeraction')));
});

test('Bitwarden: not logged in, or unlock cancelled', async () => {
    const refs = { PS_USER: 'i', PS_PASS: 'i' };
    let { run } = fakeRun({ bw: () => JSON.stringify({ status: 'unauthenticated' }) });
    let r = await store.getCredentials({ secureStore: 'bitwarden', refs }, { run, platform: 'darwin', bitwarden: noBitwarden, env: {} });
    assert.match(r.problems[0], /bw login/);
    ({ run } = fakeRun({ bw: () => JSON.stringify({ status: 'locked' }) }));
    r = await store.getCredentials({ secureStore: 'bitwarden', refs }, { run, platform: 'darwin', bitwarden: noBitwarden, env: {} });
    assert.match(r.problems[0], /cancelled/);
});

test('keychainWrite sends a hex value on stdin, never as an argument', async () => {
    const written = {};
    const { run, calls } = fakeRun({
        security: (args, opts) => {
            if (args[0] === '-i') {
                const m = opts.input.match(/-a (\S+) -X ([0-9a-f]+)/);
                written[m[1]] = Buffer.from(m[2], 'hex').toString('utf8');
                return '';
            }
            return written[args[args.indexOf('-a') + 1]] ?? notFound();
        }
    });
    await store.keychainWrite('PS_PASS', 'Zq9 "s3cr3t"\\', run);
    assert.equal(written.PS_PASS, 'Zq9 "s3cr3t"\\');
    assert.ok(calls.every(c => !c.args.join(' ').includes('s3cr3t')));
    await assert.rejects(store.keychainWrite('bad account', 'x', run), /Invalid Keychain account/);
});

test('scanEnvFiles reports misplaced secrets, unsafe env files, and client secrets', async () => {
    const repo = makeRepo({ ignore: ['.env.development.local'] });
    write(repo, '.env', 'PS_PASS=x\nRAILS_ENV=development\n');
    write(repo, '.env.production', 'API_TOKEN=x\n');
    write(repo, '.env.sample', 'PS_PASS=\n');
    write(repo, '.env.local', 'PS_PASS=x\nAZURE_CLIENT_SECRET=y\nPSTEST_CLIENT_ID=z\n', 0o644);
    write(repo, '.env.development.local', 'PS_PASS=x\n');
    const f = await store.scanEnvFiles(repo, { platform: 'darwin' });
    const msgs = (file) => f.filter(x => x.file === file).map(x => `${x.level}:${x.message}`).join(' | ');

    assert.match(msgs('.env'), /warning:contains PS_PASS\. .*never read/);
    assert.match(msgs('.env.production'), /API_TOKEN/);
    assert.equal(msgs('.env.sample'), '', 'empty values are not secrets');
    assert.match(msgs('.env.local'), /not git-ignored/);
    assert.match(msgs('.env.local'), /mode 644/);
    assert.match(msgs('.env.local'), /AZURE_CLIENT_SECRET\. Client secrets aren't used/);
    assert.match(msgs('.env.local'), /note:contains PSTEST_CLIENT_ID/);
    assert.equal(msgs('.env.development.local'), '');
});

test('scanEnvFiles notes env files ignored only outside the repo .gitignore', async () => {
    const repo = makeRepo({ ignore: [] });
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.env.local\n');
    write(repo, '.env.local', 'PS_PASS=x\n');
    const f = await store.scanEnvFiles(repo, { platform: 'darwin' });
    assert.match(f.map(x => `${x.level}:${x.message}`).join(' | '), /note:is ignored only by your global gitignore/);
});
