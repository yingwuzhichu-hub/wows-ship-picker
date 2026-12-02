import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);

export function readConfig() {
  try {
    loadEnvFile(fileURLToPath(new URL('.env', root)));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const realm = (process.env.WG_REALM || 'asia').toLowerCase();
  const suffix = { asia: 'asia', eu: 'eu', na: 'com' }[realm];
  if (!suffix) throw new Error('WG_REALM 必须为 asia、eu 或 na');

  const host = process.env.HOST || 'localhost';
  const port = Number(process.env.PORT || 8765);
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('本地版 HOST 必须是 127.0.0.1、localhost 或 ::1');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须在 1–65535 之间');

  const appId = process.env.WG_APP_ID?.trim();
  return {
    host, port, realm, root,
    appId: appId === 'your_wargaming_application_id_here' ? '' : (appId || ''),
    wgBaseUrl: `https://api.worldofwarships.${suffix}`,
    wgAuthBaseUrl: `https://api.worldoftanks.${suffix}`,
    dataDir: fileURLToPath(new URL('data/', root)),
  };
}
