import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

/**
 * 规范化环境变量中配置的后端服务根地址：自动补齐协议前缀并剔除末尾多余斜杠或 `/api`。
 * @param {string} raw 原始环境变量字符串
 * @returns {string}
 */
function normalizeApiBaseUrl(raw) {
    let val = String(raw || '').trim();
    if (!val) return '';
    if (!/^https?:\/\//i.test(val)) {
        const isLocalOrIp = /^(localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(val);
        val = `${isLocalOrIp ? 'http' : 'https'}://${val}`;
    }
    val = val.replace(/\/+$/, '');
    if (/\/api$/i.test(val)) {
        val = val.replace(/\/api$/i, '');
    }
    return val;
}

const rawEnvUrl = process.env.ARB_ADMIN_API_URL
    || process.env.VITE_ARB_ADMIN_API_URL
    || process.env.NEXT_PUBLIC_ARB_ADMIN_API_URL
    || '';
const adminApiBase = normalizeApiBaseUrl(rawEnvUrl);

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

for (const asset of ['index.html', 'styles.css', 'strategy-records.js', 'admin.js']) {
    fs.copyFileSync(path.join(ROOT, asset), path.join(DIST, asset));
}

const runtimeConfigJs = `window.__ARB_ADMIN_CONFIG__ = ${JSON.stringify({
    adminApiBase,
    service: 'admin-web'
})};\n`;
fs.writeFileSync(path.join(DIST, 'runtime-config.js'), runtimeConfigJs, 'utf8');

console.log(`[build-static] Built cex-arbitrage-admin-web -> dist/ (ARB_ADMIN_API_URL=${adminApiBase || '(unset, runtime dynamic)'})`);
