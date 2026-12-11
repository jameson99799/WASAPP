import fs from 'node:fs';
import path from 'node:path';
function loadDotEnv() {
    const file = path.resolve(process.cwd(), '.env');
    if (!fs.existsSync(file))
        return;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (!m)
            continue;
        const key = m[1];
        let value = m[2];
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        if (process.env[key] === undefined)
            process.env[key] = value;
    }
}
loadDotEnv();
const dataDir = process.env.DATA_DIR ?? path.resolve(process.cwd(), 'data');
fs.mkdirSync(dataDir, { recursive: true });
export const config = {
    port: Number(process.env.PORT ?? 8787),
    host: process.env.HOST ?? '0.0.0.0',
    accessKey: process.env.ACCESS_KEY ?? 'dev-key',
    tokenSecret: process.env.TOKEN_SECRET ?? 'wa-crm-local-secret-change-me',
    dataDir,
    openwaDbPath: process.env.OPENWA_DB_PATH ?? '',
    // 网关管理密钥文件（data/.api-key）；同机部署时 CRM 可直接读取并展示。
    openwaApiKeyPath: process.env.OPENWA_API_KEY_PATH ?? '',
    publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, ''),
    webhookSecret: process.env.WEBHOOK_SECRET ?? '',
    webDist: path.resolve(process.cwd(), '..', 'web', 'dist'),
};
