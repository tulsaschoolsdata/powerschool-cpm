const test = require('node:test');
const assert = require('node:assert/strict');
const { readLoginMethods, resolveLoginMethod, migrateAuthMethod } = require('../../modules/login-methods');

const cfg = (values) => ({ get: (key, fallback) => (key in values ? values[key] : fallback) });

test('readLoginMethods defaults both checkboxes to off', () => {
    assert.deepEqual(readLoginMethods(cfg({})), { session: false, sso: false });
    assert.deepEqual(
        readLoginMethods(cfg({ 'loginMethods.sso': true })),
        { session: false, sso: true }
    );
});

test('readLoginMethods treats non-boolean values as off', () => {
    assert.deepEqual(
        readLoginMethods(cfg({ 'loginMethods.session': 'true', 'loginMethods.sso': 1 })),
        { session: false, sso: false }
    );
});

test('resolveLoginMethod: none, single, both', () => {
    assert.equal(resolveLoginMethod({ session: false, sso: false }), 'none');
    assert.equal(resolveLoginMethod({ session: true, sso: false }, 'sso'), 'session');
    assert.equal(resolveLoginMethod({ session: false, sso: true }, 'session'), 'sso');
    assert.equal(resolveLoginMethod({ session: true, sso: true }), 'ask');
    assert.equal(resolveLoginMethod({ session: true, sso: true }, 'session'), 'session');
    assert.equal(resolveLoginMethod({ session: true, sso: true }, 'bogus'), 'ask');
});

test('migrateAuthMethod maps old values', () => {
    assert.deepEqual(migrateAuthMethod({ authMethod: 'session' }), { session: true, sso: false });
    assert.deepEqual(migrateAuthMethod({ authMethod: 'sso' }), { session: false, sso: true });
    assert.deepEqual(migrateAuthMethod({ authMethod: 'sso-manual' }), { session: false, sso: true });
    assert.deepEqual(migrateAuthMethod({ hasPassword: true }), { session: true, sso: false });
    assert.equal(migrateAuthMethod({}), null);
    assert.equal(migrateAuthMethod({ authMethod: 'weird' }), null);
});
