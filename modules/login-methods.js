// Pure helpers for the Session / SSO sign-in checkboxes (ps-vscode-cpm.loginMethods.*).
// No vscode import, so they can be unit tested with `node --test`.

/**
 * @param {{ get: (key: string, fallback: boolean) => boolean }} config ps-vscode-cpm configuration
 * @returns {{ session: boolean, sso: boolean }}
 */
function readLoginMethods(config) {
    return {
        session: config.get('loginMethods.session', false) === true,
        sso: config.get('loginMethods.sso', false) === true
    };
}

/**
 * Decide which sign-in method to use.
 * @param {{ session: boolean, sso: boolean }} methods
 * @param {string} [remembered] method chosen earlier for this server
 * @returns {'none' | 'session' | 'sso' | 'ask'}
 */
function resolveLoginMethod(methods, remembered) {
    if (methods.session && methods.sso) {
        return remembered === 'session' || remembered === 'sso' ? remembered : 'ask';
    }
    if (methods.sso) return 'sso';
    if (methods.session) return 'session';
    return 'none';
}

/**
 * Map the deprecated authMethod setting onto the checkboxes.
 * @param {{ authMethod?: string, hasPassword?: boolean }} old
 * @returns {{ session: boolean, sso: boolean } | null} null = nothing to migrate
 */
function migrateAuthMethod({ authMethod, hasPassword }) {
    if (authMethod === 'session') return { session: true, sso: false };
    if (authMethod === 'sso' || authMethod === 'sso-manual') return { session: false, sso: true };
    // authMethod was never set: the old default was 'session', which only worked with a password.
    if (authMethod === undefined && hasPassword) return { session: true, sso: false };
    return null;
}

module.exports = { readLoginMethods, resolveLoginMethod, migrateAuthMethod };
