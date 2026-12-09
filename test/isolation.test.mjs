import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');

// 1. Must contain enterprise login gate & full user/session modals
assert.ok(html.includes('id="auth-login-screen"'), 'Missing enterprise login gate');
assert.ok(html.includes('id="modal-user"'), 'Missing operator account provisioning modal');
assert.ok(html.includes('id="modal-reset-pwd"'), 'Missing password reset modal');
assert.ok(html.includes('id="modal-change-pwd"'), 'Missing self password change modal');
assert.ok(js.includes('Authorization'), 'Missing Bearer token Authorization header');

// 2. Must contain ZERO observation-desk views, ZERO portal switchers, ZERO simulated role dropdowns
for (const forbidden of ['view-desk-', 'rbac-role-select', 'X-Simulated-Role', 'portal-switcher', 'switchPortal']) {
    assert.ok(!html.includes(forbidden), `Forbidden artifact '${forbidden}' found in admin-web index.html`);
    assert.ok(!js.includes(forbidden), `Forbidden artifact '${forbidden}' found in admin.js`);
}

console.log('[PASS] cex-arbitrage-admin-web physical isolation & enterprise auth assertions passed.');
