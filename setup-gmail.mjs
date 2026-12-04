import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { reminderRecipient } from './gmail.mjs';

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

async function writeGmailSettings(settings) {
  const file = new URL('.env', import.meta.url);
  const temp = new URL('.env.gmail-' + randomBytes(12).toString('hex'), file);
  const previous = await readFile(file, 'utf8');
  const gmailKeys = new Set(Object.keys(settings));
  const existing = previous.split(/\r?\n/).filter(line =>
    !gmailKeys.has(line.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=/)?.[1]));
  const updated = [
    existing.join('\n').trimEnd(),
    '',
    ...Object.entries(settings).map(([key, value]) => key + '=' + JSON.stringify(value)),
    '',
  ].join('\n');
  await writeFile(temp, updated, { flag: 'wx', mode: 0o600 });
  try {
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function authorize(configPath, sender) {
  if (!configPath || !reminderRecipient(sender)) {
    throw new Error('用法：node setup-gmail.mjs OAuth桌面憑證.json 店家寄件地址');
  }

  const { installed } = JSON.parse(await readFile(configPath, 'utf8'));
  if (!installed?.client_id || !installed?.client_secret) {
    throw new Error('請使用 Google Cloud 下載的「桌面應用程式」OAuth 憑證。');
  }

  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  let redeem;
  const code = new Promise(resolve => { redeem = resolve; });
  const listener = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method !== 'GET' || url.pathname !== '/gmail-oauth' ||
        url.searchParams.get('state') !== state) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    }).end('Google 已返回本機。請查看終端機的授權結果。');
    redeem(url.searchParams.get('code'));
  });

  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const redirect = 'http://127.0.0.1:' + listener.address().port + '/gmail-oauth';
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: installed.client_id, redirect_uri: redirect, response_type: 'code',
    scope: GMAIL_SCOPE, access_type: 'offline', prompt: 'consent', login_hint: sender,
    code_challenge: challenge, code_challenge_method: 'S256', state,
  });
  console.log('請用店家 Gmail 開啟以下 Google 授權網址，十分鐘內有效。');
  console.log(auth.href);
  const timer = setTimeout(() => redeem(null), 600_000);
  let authCode;
  try {
    authCode = await code;
  } finally {
    clearTimeout(timer);
    listener.close();
  }
  if (!authCode) throw new Error('授權未完成。請重新執行並同意 Gmail 寄件權限。');

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: installed.client_id, client_secret: installed.client_secret,
      code: authCode, code_verifier: verifier, redirect_uri: redirect, grant_type: 'authorization_code',
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Google 拒絕交換授權碼（HTTP ' + response.status + '）。');
  const result = await response.json();
  if (!result.refresh_token || !result.scope?.split(' ').includes(GMAIL_SCOPE)) {
    throw new Error('缺少離線存取權杖或 Gmail 寄件權限。');
  }

  await writeGmailSettings({
    GMAIL_SENDER: sender, GMAIL_CLIENT_ID: installed.client_id,
    GMAIL_CLIENT_SECRET: installed.client_secret, GMAIL_REFRESH_TOKEN: result.refresh_token,
  });
  console.log('Gmail 寄件設定已寫入本機私有 .env。重啟預約服務後生效。');
}

try {
  await authorize(process.argv[2], process.argv[3]);
} catch (error) {
  console.error(error instanceof SyntaxError ? 'OAuth 憑證不是可讀取的 JSON。' :
    error.code ? '無法完成 Gmail 本機授權（' + error.code + '）。' : error.message);
  process.exitCode = 1;
}
