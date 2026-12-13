/**
 * AirPulse MikroTik Hotspot — Live Payment & Gateway Server
 *
 * Production flow (Render + Tuma):
 *   1. Portal (served by this server, or by the MikroTik hotspot folder) posts
 *      the client's phone number + MAC address to /api/payments/initiate.
 *   2. This server authenticates with Tuma (https://api.tuma.co.ke), issues a
 *      real M-Pesa STK Push, and stores the checkout/payment ids.
 *   3. Tuma posts the result to /api/payments/callback (HTTPS on Render), the
 *      payment is marked Completed, and a RouterOS v7 hotspot user is created.
 *   4. The portal submits the MikroTik login form with the voucher PIN so the
 *      device gets internet access immediately.
 *   5. A background sweeper removes the router user when the pass expires.
 *
 * Live payment environment variables (see .env.example / render.yaml):
 *   TUMA_EMAIL, TUMA_API_KEY, TUMA_CALLBACK_URL (optional on Render)
 *
 * Optional Safaricom Daraja direct mode:
 *   PAYMENT_PROVIDER=daraja plus DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET,
 *   DARAJA_SHORTCODE, DARAJA_PASSKEY, DARAJA_ENVIRONMENT, DARAJA_CALLBACK_URL
 *
 * MikroTik provisioning:
 *   ROUTER_HOST, ROUTER_USERNAME, ROUTER_PASSWORD, ROUTER_REST_PORT=80
 *
 * Zero npm dependencies. Node 16+.
 */

'use strict';

const http = require('http');
const https = require('https');
const url = require('url');
const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');

// --------------------------------------------------------------------------
// 0. Environment loading (tiny .env parser, no dependencies)
// --------------------------------------------------------------------------
function loadDotEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  let text = '';
  try {
    text = fs.readFileSync(envPath, 'utf8');
  } catch (e) {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && !(key in process.env)) process.env[key] = value;
  }
}
loadDotEnv();

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function envStr(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : String(v);
}
function envBool(name, fallback = false) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}
function envInt(name, fallback) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) ? n : fallback;
}

// --------------------------------------------------------------------------
// 1. Persistence & configuration
// --------------------------------------------------------------------------
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const PAYMENTS_FILE = path.join(DATA_DIR, 'payments.json');
const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
const ROUTERS_FILE = path.join(DATA_DIR, 'routers.json');

const DEFAULT_CONFIG = {
  gatewayMode: envStr('GATEWAY_MODE', 'live'), // live | test
  provider: envStr('PAYMENT_PROVIDER', 'tuma'), // tuma | daraja | simulator
  allowUnidentifiedDevices: envBool('ALLOW_UNIDENTIFIED_DEVICES', false),

  daraja: {
    environment: envStr('DARAJA_ENVIRONMENT', 'production'), // production | sandbox
    consumerKey: envStr('DARAJA_CONSUMER_KEY'),
    consumerSecret: envStr('DARAJA_CONSUMER_SECRET'),
    businessShortCode: envStr('DARAJA_SHORTCODE'),
    passkey: envStr('DARAJA_PASSKEY'),
    transactionType: envStr('DARAJA_TRANSACTION_TYPE', 'CustomerPayBillOnline'),
    callbackUrl: envStr('DARAJA_CALLBACK_URL'),
    callbackToken: envStr('DARAJA_CALLBACK_TOKEN'),
    accountReference: envStr('DARAJA_ACCOUNT_REFERENCE', 'AirPulseHotspot')
  },

  // Tuma STK Push (https://api.tuma.co.ke). The business email + API key are
  // exchanged for a short-lived JWT at /auth/token.
  tuma: {
    email: envStr('TUMA_EMAIL'),
    apiKey: envStr('TUMA_API_KEY'),
    merchantId: envStr('TUMA_MERCHANT_ID'),
    endpoint: envStr('TUMA_ENDPOINT', 'https://api.tuma.co.ke'),
    environment: envStr('TUMA_ENVIRONMENT', 'production'),
    callbackUrl: envStr('TUMA_CALLBACK_URL'),
    account: envStr('TUMA_ACCOUNT', '')
  },

  settlement: {
    bankName: envStr('SETTLEMENT_BANK_NAME', ''),
    accountNumber: envStr('SETTLEMENT_ACCOUNT_NUMBER', ''),
    accountName: envStr('SETTLEMENT_ACCOUNT_NAME', ''),
    bankCode: envStr('SETTLEMENT_BANK_CODE', ''),
    autoSettle: envBool('SETTLEMENT_AUTO', true)
  },

  router: {
    host: envStr('ROUTER_HOST', '192.168.88.1'),
    restPort: envInt('ROUTER_REST_PORT', 80),
    useHttps: envBool('ROUTER_USE_HTTPS', false),
    verifyTls: envBool('ROUTER_VERIFY_TLS', false),
    username: envStr('ROUTER_USERNAME', 'admin'),
    password: envStr('ROUTER_PASSWORD'),
    hotspotServer: envStr('ROUTER_HOTSPOT_SERVER', 'hotspot1'),
    // user  = create hotspot user + portal logs in (rate-limited, auto-expiry)
    // bypass = immediate ip-binding bypass (no login, no hotspot queue)
    grantMode: envStr('ROUTER_GRANT_MODE', 'user'),
    // push = this server calls RouterOS REST directly (server must reach the LAN)
    // pull = the router imports /api/router/provision.rsc on a scheduler
    //        (works when the backend runs on Render and the router is on a LAN)
    syncMode: envStr('ROUTER_SYNC_MODE', 'push'),
    pullToken: envStr('ROUTER_PULL_TOKEN'),
    apiPort: envInt('ROUTER_API_PORT', 8728)
  },

  server: {
    // Render injects RENDER_EXTERNAL_URL (https://<service>.onrender.com), which
    // makes the payment callback URL work without extra configuration.
    publicBaseUrl: envStr('PUBLIC_BASE_URL', envStr('RENDER_EXTERNAL_URL')),
    adminToken: envStr('ADMIN_TOKEN'),
    corsOrigin: envStr('CORS_ORIGIN', '*')
  }
};

function readJsonFile(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`[data] could not read ${path.basename(file)}: ${e.message}`);
  }
  return fallback;
}

function writeJsonFile(file, data) {
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    console.error(`[data] could not write ${path.basename(file)}: ${e.message}`);
  }
}

function mergeDeep(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return override ?? base;
  const out = { ...base };
  for (const key of Object.keys(override)) {
    const bv = base ? base[key] : undefined;
    const ov = override[key];
    if (ov && typeof ov === 'object' && !Array.isArray(ov)) out[key] = mergeDeep(bv && typeof bv === 'object' ? bv : {}, ov);
    else if (ov !== undefined) out[key] = ov;
  }
  return out;
}

/**
 * Environment always wins over the persisted JSON file so deploys can rotate
 * secrets without editing data/config.json by hand.
 */
function applyEnvOverrides(cfg) {
  cfg.gatewayMode = envStr('GATEWAY_MODE', cfg.gatewayMode);
  cfg.provider = envStr('PAYMENT_PROVIDER', cfg.provider);
  cfg.allowUnidentifiedDevices = envBool('ALLOW_UNIDENTIFIED_DEVICES', cfg.allowUnidentifiedDevices);

  const d = cfg.daraja;
  d.environment = envStr('DARAJA_ENVIRONMENT', d.environment);
  d.consumerKey = envStr('DARAJA_CONSUMER_KEY', d.consumerKey);
  d.consumerSecret = envStr('DARAJA_CONSUMER_SECRET', d.consumerSecret);
  d.businessShortCode = envStr('DARAJA_SHORTCODE', d.businessShortCode);
  d.passkey = envStr('DARAJA_PASSKEY', d.passkey);
  d.transactionType = envStr('DARAJA_TRANSACTION_TYPE', d.transactionType);
  d.callbackUrl = envStr('DARAJA_CALLBACK_URL', d.callbackUrl);
  d.callbackToken = envStr('DARAJA_CALLBACK_TOKEN', d.callbackToken);
  d.accountReference = envStr('DARAJA_ACCOUNT_REFERENCE', d.accountReference);

  const t = cfg.tuma;
  t.email = envStr('TUMA_EMAIL', t.email);
  t.apiKey = envStr('TUMA_API_KEY', t.apiKey);
  t.merchantId = envStr('TUMA_MERCHANT_ID', t.merchantId);
  t.endpoint = envStr('TUMA_ENDPOINT', t.endpoint);
  t.environment = envStr('TUMA_ENVIRONMENT', t.environment);
  t.callbackUrl = envStr('TUMA_CALLBACK_URL', t.callbackUrl);
  t.account = envStr('TUMA_ACCOUNT', t.account || '');

  const s = cfg.settlement;
  s.bankName = envStr('SETTLEMENT_BANK_NAME', s.bankName);
  s.accountNumber = envStr('SETTLEMENT_ACCOUNT_NUMBER', s.accountNumber);
  s.accountName = envStr('SETTLEMENT_ACCOUNT_NAME', s.accountName);
  s.bankCode = envStr('SETTLEMENT_BANK_CODE', s.bankCode);
  s.autoSettle = envBool('SETTLEMENT_AUTO', s.autoSettle);

  const r = cfg.router;
  r.host = envStr('ROUTER_HOST', r.host);
  r.restPort = envInt('ROUTER_REST_PORT', r.restPort);
  r.useHttps = envBool('ROUTER_USE_HTTPS', r.useHttps);
  r.verifyTls = envBool('ROUTER_VERIFY_TLS', r.verifyTls);
  r.username = envStr('ROUTER_USERNAME', r.username);
  r.password = envStr('ROUTER_PASSWORD', r.password);
  r.hotspotServer = envStr('ROUTER_HOTSPOT_SERVER', r.hotspotServer);
  r.grantMode = envStr('ROUTER_GRANT_MODE', r.grantMode);
  r.syncMode = envStr('ROUTER_SYNC_MODE', r.syncMode);
  r.pullToken = envStr('ROUTER_PULL_TOKEN', r.pullToken);
  r.apiPort = envInt('ROUTER_API_PORT', r.apiPort);

  cfg.server.publicBaseUrl = envStr('PUBLIC_BASE_URL', envStr('RENDER_EXTERNAL_URL', cfg.server.publicBaseUrl || ''));
  cfg.server.adminToken = envStr('ADMIN_TOKEN', cfg.server.adminToken);
  cfg.server.corsOrigin = envStr('CORS_ORIGIN', cfg.server.corsOrigin);

  // Backward-compatible alias used by older front-end code.
  cfg.defaultRouter = {
    host: r.host,
    port: r.apiPort,
    httpPort: r.restPort,
    username: r.username,
    password: r.password,
    hotspotServer: r.hotspotServer
  };
  return cfg;
}

let appConfig = applyEnvOverrides(mergeDeep(DEFAULT_CONFIG, readJsonFile(CONFIG_FILE, {})));
writeJsonFile(CONFIG_FILE, appConfig);

let paymentRecords = readJsonFile(PAYMENTS_FILE, []);
let activeDevices = readJsonFile(DEVICES_FILE, []);
const pendingCheckouts = new Map(); // checkoutId -> payment meta
const lastStkQueryAt = new Map(); // checkoutId -> epoch ms (throttle Daraja queries)
const idempotencyKeys = new Map(); // key -> paymentRef

// --------------------------------------------------------------------------
// 2. Static file MIME types / security
// --------------------------------------------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

const BLOCKED_STATIC = [
  /^\/data(\/|$)/i,
  /^\/\.env(\.|$)/i,
  /^\/\.git(\/|$)/i,
  /^\/server\.js$/i,
  /^\/test-backend\.js$/i,
  /^\/package(-lock)?\.json$/i,
  /^\/README\.md$/i,
  /^\/\.DS_Store$/i
];

// --------------------------------------------------------------------------
// 3. Plans (server is the source of truth for pricing)
// --------------------------------------------------------------------------
const PLAN_DEFINITIONS = {
  'plan-3h': { id: 'plan-3h', title: '3 Hours Pass', price: 10, durationSeconds: 3 * 3600, speed: '5M/5M', profile: '3h-pass' },
  'plan-12h': { id: 'plan-12h', title: '12 Hours Pass', price: 20, durationSeconds: 12 * 3600, speed: '10M/10M', profile: '12h-pass' },
  'plan-24h': { id: 'plan-24h', title: '24 Hours Pass', price: 30, durationSeconds: 24 * 3600, speed: '15M/15M', profile: '24h-pass' },
  'plan-2d': { id: 'plan-2d', title: '2 Days Pass', price: 50, durationSeconds: 48 * 3600, speed: '20M/20M', profile: '2d-pass' },
  'plan-5d': { id: 'plan-5d', title: '5 Days Pass', price: 100, durationSeconds: 120 * 3600, speed: '25M/25M', profile: '5d-pass' },
  'plan-7d': { id: 'plan-7d', title: '7 Days Pro Pass', price: 200, durationSeconds: 168 * 3600, speed: '30M/30M', profile: '7d-pass' },
  'plan-monthly': { id: 'plan-monthly', title: 'Monthly Unlimited', price: 700, durationSeconds: 720 * 3600, speed: '50M/50M', profile: 'monthly-vip' }
};

const DARAJA_RESULT_MESSAGES = {
  0: 'Payment processed successfully',
  1: 'Insufficient M-Pesa balance',
  1001: 'Unable to lock subscriber (another transaction in progress)',
  1019: 'Transaction expired',
  1032: 'Payment request cancelled by the user',
  1037: 'Payment request timed out (no PIN entered)',
  2001: 'Wrong M-Pesa PIN entered'
};

// --------------------------------------------------------------------------
// 4. Generic HTTP client (http/https, JSON)
// --------------------------------------------------------------------------
function httpJson({ urlString, method = 'GET', headers = {}, body = null, timeoutMs = 10000, verifyTls = true }) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch (e) {
      resolve({ ok: false, statusCode: 0, error: `Invalid URL: ${urlString}`, data: null });
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const payload = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = { Accept: 'application/json', ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
      reqHeaders['Content-Length'] = payload.length;
    }

    const options = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + (parsed.search || ''),
      method,
      headers: reqHeaders,
      timeout: timeoutMs
    };
    if (isHttps) options.rejectUnauthorized = verifyTls;

    const startTime = Date.now();
    const transport = isHttps ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = transport.request(options, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch (e) { data = { raw }; }
        finish({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          statusCode: res.statusCode,
          latencyMs: Date.now() - startTime,
          data,
          raw: raw.slice(0, 2000)
        });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, statusCode: 408, latencyMs: Date.now() - startTime, error: 'Request timed out', data: null });
    });
    req.on('error', (err) => {
      finish({ ok: false, statusCode: 0, latencyMs: Date.now() - startTime, error: err.message, data: null });
    });

    if (payload) req.write(payload);
    req.end();
  });
}

// --------------------------------------------------------------------------
// 5. Safaricom Daraja client
// --------------------------------------------------------------------------
const darajaTokenCache = { token: null, expiresAt: 0, environment: null };

function darajaBaseUrl() {
  return appConfig.daraja.environment === 'sandbox'
    ? 'https://sandbox.safaricom.co.ke'
    : 'https://api.safaricom.co.ke';
}

function isDarajaConfigured() {
  const d = appConfig.daraja;
  return Boolean(d.consumerKey && d.consumerSecret && d.businessShortCode && d.passkey);
}

/** Africa/Nairobi is UTC+3 all year (no DST). */
function darajaTimestamp(date = new Date()) {
  const nairobi = new Date(date.getTime() + 3 * 60 * 60 * 1000);
  return nairobi.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
}

function darajaPassword(timestamp) {
  return Buffer.from(`${appConfig.daraja.businessShortCode}${appConfig.daraja.passkey}${timestamp}`).toString('base64');
}

async function getDarajaToken(forceRefresh = false) {
  if (!isDarajaConfigured()) {
    return { ok: false, error: 'Daraja credentials are not configured', code: 'PAYMENT_NOT_CONFIGURED' };
  }
  const env = appConfig.daraja.environment;
  if (!forceRefresh && darajaTokenCache.token && darajaTokenCache.environment === env && Date.now() < darajaTokenCache.expiresAt) {
    return { ok: true, token: darajaTokenCache.token, cached: true };
  }

  const basic = Buffer.from(`${appConfig.daraja.consumerKey}:${appConfig.daraja.consumerSecret}`).toString('base64');
  const res = await httpJson({
    urlString: `${darajaBaseUrl()}/oauth/v1/generate?grant_type=client_credentials`,
    method: 'GET',
    headers: { Authorization: `Basic ${basic}` },
    timeoutMs: 12000
  });

  if (!res.ok || !res.data || !res.data.access_token) {
    return {
      ok: false,
      error: (res.data && (res.data.errorMessage || res.data.error_description)) || res.error || `Daraja OAuth failed (HTTP ${res.statusCode})`,
      statusCode: res.statusCode
    };
  }

  const expiresIn = parseInt(res.data.expires_in, 10) || 3599;
  darajaTokenCache.token = res.data.access_token;
  darajaTokenCache.expiresAt = Date.now() + Math.max(60, expiresIn - 60) * 1000;
  darajaTokenCache.environment = env;
  return { ok: true, token: darajaTokenCache.token, cached: false };
}

async function darajaStkPush({ phone, amount, accountReference, description, callbackUrl }) {
  const tokenResult = await getDarajaToken();
  if (!tokenResult.ok) return tokenResult;

  const timestamp = darajaTimestamp();
  const payload = {
    BusinessShortCode: String(appConfig.daraja.businessShortCode),
    Password: darajaPassword(timestamp),
    Timestamp: timestamp,
    TransactionType: appConfig.daraja.transactionType || 'CustomerPayBillOnline',
    Amount: Math.round(Number(amount)),
    PartyA: phone,
    PartyB: String(appConfig.daraja.businessShortCode),
    PhoneNumber: phone,
    CallBackURL: callbackUrl,
    AccountReference: String(accountReference).slice(0, 12),
    TransactionDesc: String(description || 'Hotspot access').slice(0, 13)
  };

  const res = await httpJson({
    urlString: `${darajaBaseUrl()}/mpesa/stkpush/v1/processrequest`,
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenResult.token}` },
    body: payload,
    timeoutMs: 20000
  });

  if (!res.ok) {
    const message = (res.data && (res.data.errorMessage || res.data.ResponseDescription || res.data.error_description)) || res.error || `Daraja STK Push failed (HTTP ${res.statusCode})`;
    return { ok: false, error: message, code: (res.data && res.data.errorCode) || null, statusCode: res.statusCode, payload };
  }

  const data = res.data || {};
  if (String(data.ResponseCode) !== '0') {
    return {
      ok: false,
      error: data.ResponseDescription || data.CustomerMessage || 'Daraja rejected the STK Push request',
      code: data.ResponseCode || null,
      statusCode: res.statusCode,
      data,
      payload
    };
  }

  return {
    ok: true,
    data,
    payload,
    checkoutId: data.CheckoutRequestID || null,
    merchantRequestId: data.MerchantRequestID || null,
    customerMessage: data.CustomerMessage || 'STK Push sent. Enter your M-Pesa PIN.',
    responseDescription: data.ResponseDescription || ''
  };
}

/**
 * Actively query an STK request. Daraja returns 500.001.1001 while the client
 * is still entering the PIN; treat that as pending, not failed.
 */
async function darajaStkQuery(checkoutId) {
  const tokenResult = await getDarajaToken();
  if (!tokenResult.ok) return { status: 'unknown', ...tokenResult };

  const timestamp = darajaTimestamp();
  const payload = {
    BusinessShortCode: String(appConfig.daraja.businessShortCode),
    Password: darajaPassword(timestamp),
    Timestamp: timestamp,
    CheckoutRequestID: checkoutId
  };

  const res = await httpJson({
    urlString: `${darajaBaseUrl()}/mpesa/stkpushquery/v1/query`,
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenResult.token}` },
    body: payload,
    timeoutMs: 15000
  });

  const data = res.data || {};
  const errorCode = String(data.errorCode || '');
  if (!res.ok || errorCode === '500.001.1001') {
    return { status: 'pending', pending: true, error: data.errorMessage || res.error, statusCode: res.statusCode };
  }

  const resultCode = data.ResultCode !== undefined ? Number(data.ResultCode) : NaN;
  if (resultCode === 0) {
    return {
      status: 'completed',
      receipt: data.MpesaReceiptNumber || data.TransID || '',
      amount: data.Amount !== undefined ? Number(data.Amount) : undefined,
      resultCode,
      description: data.ResultDesc || DARAJA_RESULT_MESSAGES[0]
    };
  }
  if (Number.isFinite(resultCode)) {
    return {
      status: 'failed',
      resultCode,
      error: data.ResultDesc || DARAJA_RESULT_MESSAGES[resultCode] || 'Payment failed',
      description: data.ResultDesc || ''
    };
  }
  return { status: 'pending', pending: true, error: data.errorMessage || 'Awaiting payment confirmation' };
}

// --------------------------------------------------------------------------
// 5b. Tuma STK Push client (https://api.tuma.co.ke)
//     Auth: business email + API key -> JWT, then POST /payment/stk-push.
// --------------------------------------------------------------------------
const tumaTokenCache = { token: null, expiresAt: 0, email: null, endpoint: null };

function tumaBaseUrl() {
  return String(appConfig.tuma.endpoint || 'https://api.tuma.co.ke').replace(/\/+$/, '');
}

function isTumaConfigured() {
  const t = appConfig.tuma;
  return Boolean(t.email && t.apiKey);
}

function jwtExpiryMs(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return 0;
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const payload = JSON.parse(json);
    return payload.exp ? payload.exp * 1000 : 0;
  } catch (e) {
    return 0;
  }
}

async function getTumaToken(forceRefresh = false) {
  if (!isTumaConfigured()) {
    return { ok: false, error: 'Tuma business email or API key is not configured', code: 'PAYMENT_NOT_CONFIGURED' };
  }
  const email = appConfig.tuma.email;
  const endpoint = tumaBaseUrl();
  if (
    !forceRefresh &&
    tumaTokenCache.token &&
    tumaTokenCache.email === email &&
    tumaTokenCache.endpoint === endpoint &&
    Date.now() < tumaTokenCache.expiresAt
  ) {
    return { ok: true, token: tumaTokenCache.token, cached: true };
  }

  const res = await httpJson({
    urlString: `${endpoint}/auth/token`,
    method: 'POST',
    body: { email, api_key: appConfig.tuma.apiKey },
    timeoutMs: 15000
  });

  const data = res.data || {};
  const token = (data.data && data.data.token) || data.token || null;
  if (!res.ok || !token) {
    return {
      ok: false,
      error: data.message || data.error || res.error || `Tuma authentication failed (HTTP ${res.statusCode})`,
      code: data.error_code || null,
      statusCode: res.statusCode
    };
  }

  const exp = jwtExpiryMs(token);
  tumaTokenCache.token = token;
  tumaTokenCache.email = email;
  tumaTokenCache.endpoint = endpoint;
  tumaTokenCache.expiresAt = exp ? Math.max(Date.now() + 60 * 1000, exp - 60 * 1000) : Date.now() + 50 * 60 * 1000;
  return { ok: true, token, cached: false };
}

async function tumaStkPush({ phone, amount, description, callbackUrl, account }) {
  const tokenResult = await getTumaToken();
  if (!tokenResult.ok) return tokenResult;

  const body = {
    amount: Number(amount),
    phone,
    description: String(description || 'Hotspot access').slice(0, 255),
    callback_url: callbackUrl
  };
  if (account && String(account).trim()) body.account = String(account).trim();

  const res = await httpJson({
    urlString: `${tumaBaseUrl()}/payment/stk-push`,
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenResult.token}` },
    body,
    timeoutMs: 25000
  });

  const data = res.data || {};
  // Tuma has returned both { data: {...} } and flat { checkout_request_id }.
  const payload = data.data && typeof data.data === 'object' ? data.data : data;
  const checkoutId = payload.checkout_request_id || payload.checkoutRequestId || '';
  const merchantRequestId = payload.merchant_request_id || payload.merchantRequestId || '';
  const paymentId = payload.payment_id || payload.paymentId || '';

  if (!res.ok || data.success === false || !checkoutId) {
    const details = Array.isArray(data.errors)
      ? data.errors.map(e => `${e.field || 'field'}: ${e.message || ''}`).join('; ')
      : '';
    return {
      ok: false,
      error: data.message || details || res.error || `Tuma STK Push failed (HTTP ${res.statusCode})`,
      code: data.error_code || null,
      statusCode: res.statusCode,
      data
    };
  }

  return {
    ok: true,
    data,
    checkoutId,
    merchantRequestId,
    paymentId,
    customerMessage: data.message || payload.customer_message || 'STK Push sent. Enter your M-Pesa PIN.'
  };
}

// --------------------------------------------------------------------------
// 6. RouterOS v7 REST client
// --------------------------------------------------------------------------
function formatRosDuration(totalSeconds) {
  const s = Math.max(1, Math.round(Number(totalSeconds) || 0));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const hms = [hours, mins, secs].map(n => String(n).padStart(2, '0')).join(':');
  return days > 0 ? `${days}d${hms}` : hms;
}

function formatRosRateLimit(speed) {
  // Plan speeds are stored as "5M/5M". RouterOS accepts 5M/5M directly.
  if (!speed) return '10M/10M';
  return String(speed).replace(/\s+/g, '');
}

class RouterOSClient {
  constructor(cfg) {
    this.cfg = cfg;
    this.lastError = null;
  }

  get baseUrl() {
    const scheme = this.cfg.useHttps ? 'https' : 'http';
    return `${scheme}://${this.cfg.host}:${this.cfg.restPort}`;
  }

  async request(method, apiPath, body = null, timeoutMs = 8000) {
    if (!this.cfg.host || !this.cfg.username) {
      this.lastError = 'Router credentials are not configured';
      return { ok: false, statusCode: 0, error: this.lastError, data: null };
    }
    const auth = 'Basic ' + Buffer.from(`${this.cfg.username}:${this.cfg.password || ''}`).toString('base64');
    const res = await httpJson({
      urlString: `${this.baseUrl}${apiPath}`,
      method,
      headers: { Authorization: auth },
      body,
      timeoutMs,
      verifyTls: this.cfg.verifyTls
    });
    if (!res.ok) {
      this.lastError = (res.data && (res.data.message || res.data.detail || res.data.error)) || res.error || `RouterOS HTTP ${res.statusCode}`;
    } else {
      this.lastError = null;
    }
    return res;
  }

  async getResource() {
    return this.request('GET', '/rest/system/resource', null, 6000);
  }

  async ensureProfile(profileName, rateLimit) {
    const found = await this.request('GET', `/rest/ip/hotspot/user/profile?name=${encodeURIComponent(profileName)}`);
    if (!found.ok) return { ok: false, step: 'profile-lookup', error: found.error || `HTTP ${found.statusCode}` };
    const existing = Array.isArray(found.data) ? found.data : (found.data ? [found.data] : []);
    if (existing.length > 0) return { ok: true, step: 'profile-exists', id: existing[0]['.id'] };

    const created = await this.request('POST', '/rest/ip/hotspot/user/profile', {
      name: profileName,
      'rate-limit': formatRosRateLimit(rateLimit),
      'shared-users': '1'
    });
    if (!created.ok) return { ok: false, step: 'profile-create', error: created.error || `HTTP ${created.statusCode}` };
    return { ok: true, step: 'profile-created', id: created.data && created.data['.id'] };
  }

  async listBy(resourcePath, filterKey, filterValue) {
    const res = await this.request('GET', `${resourcePath}?${filterKey}=${encodeURIComponent(filterValue)}`);
    if (!res.ok) return { ok: false, error: res.error || `HTTP ${res.statusCode}`, items: [] };
    const items = Array.isArray(res.data) ? res.data : (res.data ? [res.data] : []);
    return { ok: true, items };
  }

  async removeItemById(resourcePath, id) {
    return this.request('DELETE', `${resourcePath}/${encodeURIComponent(id)}`);
  }

  async removeUsersForMac(mac) {
    if (!mac) return { ok: true, removed: 0 };
    const list = await this.listBy('/rest/ip/hotspot/user', 'mac-address', mac);
    let removed = 0;
    for (const item of list.items) {
      if (item['.id']) {
        const res = await this.removeItemById('/rest/ip/hotspot/user', item['.id']);
        if (res.ok) removed++;
      }
    }
    return { ok: list.ok, removed, error: list.error };
  }

  async removeUserByName(name) {
    if (!name) return { ok: true, removed: 0 };
    const list = await this.listBy('/rest/ip/hotspot/user', 'name', name);
    let removed = 0;
    for (const item of list.items) {
      if (item['.id']) {
        const res = await this.removeItemById('/rest/ip/hotspot/user', item['.id']);
        if (res.ok) removed++;
      }
    }
    return { ok: list.ok, removed, error: list.error };
  }

  async kickActiveSessions(mac, username) {
    let kicked = 0;
    const filters = [];
    if (mac) filters.push(['mac-address', mac]);
    if (username) filters.push(['user', username]);
    for (const [key, value] of filters) {
      const list = await this.listBy('/rest/ip/hotspot/active', key, value);
      for (const item of list.items) {
        if (item['.id']) {
          const res = await this.removeItemById('/rest/ip/hotspot/active', item['.id']);
          if (res.ok) kicked++;
        }
      }
    }
    return { ok: true, kicked };
  }

  async addBypassBinding(mac, ip, comment) {
    if (!mac) return { ok: false, error: 'MAC address required for bypass binding' };
    const existing = await this.listBy('/rest/ip/hotspot/ip-binding', 'mac-address', mac);
    for (const item of existing.items) {
      if (item['.id']) await this.removeItemById('/rest/ip/hotspot/ip-binding', item['.id']);
    }
    const body = {
      'mac-address': mac,
      type: 'bypassed',
      comment: comment || 'AirPulse paid access',
      disabled: 'false'
    };
    if (ip) body.address = ip;
    const res = await this.request('POST', '/rest/ip/hotspot/ip-binding', body);
    return { ok: res.ok, id: res.data && res.data['.id'], error: res.error || (res.ok ? null : `HTTP ${res.statusCode}`) };
  }

  async removeBypassBindings(mac) {
    const list = await this.listBy('/rest/ip/hotspot/ip-binding', 'mac-address', mac);
    let removed = 0;
    for (const item of list.items) {
      if (item['.id'] && item.type !== 'regular') {
        const res = await this.removeItemById('/rest/ip/hotspot/ip-binding', item['.id']);
        if (res.ok) removed++;
      }
    }
    return { ok: true, removed };
  }

  /**
   * Create/refresh a hotspot user for the paying device.
   * The portal then submits the RouterOS login form with username/password.
   */
  async authorize({ mac, ip, username, password, profile, rateLimit, durationSeconds, comment, grantMode }) {
    const steps = [];
    const mode = grantMode || this.cfg.grantMode || 'user';

    if (mode === 'bypass' || mode === 'both') {
      const binding = await this.addBypassBinding(mac, ip, comment);
      steps.push({ step: 'ip-binding-bypass', ...binding });
    }

    if (mode === 'user' || mode === 'both') {
      if (!username) {
        steps.push({ step: 'hotspot-user', ok: false, error: 'Voucher username missing' });
      } else {
        const profileResult = await this.ensureProfile(profile, rateLimit);
        steps.push({ step: 'profile', ...profileResult });

        await this.removeUserByName(username);
        await this.removeUsersForMac(mac);
        await this.kickActiveSessions(mac, username);

        const userBody = {
          name: username,
          password: password || username,
          profile,
          'limit-uptime': formatRosDuration(durationSeconds),
          comment: comment || 'AirPulse paid hotspot pass',
          disabled: 'false'
        };
        if (mac) userBody['mac-address'] = mac;

        const created = await this.request('POST', '/rest/ip/hotspot/user', userBody);
        steps.push({
          step: 'hotspot-user-create',
          ok: created.ok,
          id: created.data && created.data['.id'],
          error: created.error || (created.ok ? null : `HTTP ${created.statusCode}`)
        });
      }
    }

    const failed = steps.filter(s => s.ok === false);
    return {
      ok: failed.length === 0,
      method: `RouterOS REST (${mode})`,
      host: this.cfg.host,
      steps,
      error: failed.length ? failed.map(s => `${s.step}: ${s.error}`).join('; ') : null
    };
  }

  async revoke({ mac, username }) {
    const steps = [];
    if (username) {
      const byName = await this.removeUserByName(username);
      steps.push({ step: 'remove-user', ...byName });
    }
    if (mac) {
      const byMac = await this.removeUsersForMac(mac);
      steps.push({ step: 'remove-user-by-mac', ...byMac });
      const bindings = await this.removeBypassBindings(mac);
      steps.push({ step: 'remove-bindings', ...bindings });
    }
    const kicked = await this.kickActiveSessions(mac, username);
    steps.push({ step: 'kick-active', ...kicked });
    return { ok: steps.every(s => s.ok !== false), steps };
  }
}

function routerClient(cfg = appConfig.router) {
  return new RouterOSClient(cfg);
}

// --------------------------------------------------------------------------
// 6b. Router-initiated sync ("pull" mode)
//     Render cannot reach a private 192.168.x.x router, so the router fetches a
//     plain RouterOS script and imports it. No JSON parsing on the router.
// --------------------------------------------------------------------------
function rosEscape(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 180);
}

function pullTokenStatus(req, parsedUrl) {
  const expected = appConfig.router.pullToken || '';
  if (!expected) return { ok: false, configured: false };
  const provided = String(
    parsedUrl.query.token ||
    req.headers['x-router-token'] ||
    ''
  );
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  return { ok, configured: true };
}

function leaseRouterComment(lease) {
  return `AirPulse ${lease.paymentRef}`;
}

function buildProvisionScript() {
  const now = Date.now();
  const lines = [];
  lines.push(`# AirPulse provision sync ${new Date(now).toISOString()}`);
  lines.push(':log info "AirPulse: importing paid hotspot passes"');

  const profiles = new Set();
  let emitted = 0;

  for (const lease of activeDevices) {
    if (lease.status !== 'active') continue;
    if (!lease.mac || !lease.voucherPin) continue;
    if (!lease.expiresAt || lease.expiresAt <= now) continue;
    if (lease.routerRevoked) continue;
    if (lease.routerEmittedAt && now - lease.routerEmittedAt < 5 * 60 * 1000) continue;

    const plan = getPlan(lease.planId);
    const remaining = Math.max(60, Math.ceil((lease.expiresAt - now) / 1000));
    const name = String(lease.voucherPin).toUpperCase().replace(/[^A-Z0-9-]/g, '');
    const profile = plan.profile;
    const comment = leaseRouterComment(lease);

    // The profile must exist before the user references it.
    if (!profiles.has(profile)) {
      profiles.add(profile);
      lines.push(
        `:if ([:len [/ip hotspot user profile find name="${rosEscape(profile)}"]] = 0) do={` +
        ` /ip hotspot user profile add name="${rosEscape(profile)}" rate-limit="${rosEscape(plan.speed)}" shared-users=1 comment="AirPulse auto" }`
      );
    }

    lines.push(`# pass ${lease.paymentRef} -> ${name} (${profile})`);
    lines.push(`:if ([:len [/ip hotspot user find name="${rosEscape(name)}"]] = 0) do={`);
    lines.push(
      `  /ip hotspot user add name="${rosEscape(name)}" password="${rosEscape(lease.voucherPin)}" ` +
      `profile="${rosEscape(profile)}" limit-uptime=${formatRosDuration(remaining)} ` +
      `mac-address=${rosEscape(lease.mac)} comment="${rosEscape(comment)}" disabled=no`
    );
    lines.push('}');

    if (appConfig.router.grantMode === 'bypass' || appConfig.router.grantMode === 'both') {
      lines.push(`:if ([:len [/ip hotspot ip-binding find comment="${rosEscape(comment)}"]] = 0) do={`);
      lines.push(
        `  /ip hotspot ip-binding add mac-address=${rosEscape(lease.mac)} type=bypassed ` +
        `comment="${rosEscape(comment)}" disabled=no`
      );
      lines.push('}');
    }

    lease.routerEmittedAt = now;
    lease.routerSync = { ok: true, mode: 'pull', pending: true, emittedAt: new Date(now).toISOString() };
    emitted++;
  }

  lines.push(`:log info "AirPulse: ${emitted} pass(es) emitted"`);
  if (emitted > 0) {
    writeJsonFile(DEVICES_FILE, activeDevices);
    writeJsonFile(PAYMENTS_FILE, paymentRecords);
  }
  return { script: lines.join('\n') + '\n', emitted };
}

function buildRevokeScript() {
  const now = Date.now();
  const lines = [];
  lines.push(`# AirPulse revoke sync ${new Date(now).toISOString()}`);
  lines.push(':log info "AirPulse: importing expired passes"');
  let revoked = 0;

  for (const lease of activeDevices) {
    const expired = lease.expiresAt && lease.expiresAt <= now;
    const inactive = ['expired', 'disconnected', 'payment_failed'].includes(lease.status);
    if (!expired && !inactive) continue;
    if (lease.routerRevoked) continue;

    if (lease.voucherPin) {
      const name = String(lease.voucherPin).toUpperCase().replace(/[^A-Z0-9-]/g, '');
      const comment = leaseRouterComment(lease);
      lines.push(`# revoke ${lease.paymentRef} -> ${name}`);
      lines.push(`/ip hotspot user remove [find where name="${rosEscape(name)}"]`);
      lines.push(`/ip hotspot user remove [find where comment="${rosEscape(comment)}"]`);
      lines.push(`/ip hotspot active remove [find where user="${rosEscape(name)}"]`);
      if (lease.mac) lines.push(`/ip hotspot active remove [find where mac-address=${rosEscape(lease.mac)}]`);
      lines.push(`/ip hotspot ip-binding remove [find where comment="${rosEscape(comment)}"]`);
    }

    lease.routerRevoked = true;
    lease.routerRevokedAt = new Date(now).toISOString();
    lease.revokeSync = { ok: true, mode: 'pull', pending: true };
    revoked++;
  }

  lines.push(`:log info "AirPulse: ${revoked} pass(es) revoked"`);
  if (revoked > 0) {
    writeJsonFile(DEVICES_FILE, activeDevices);
    const changedRecords = paymentRecords.filter(r => activeDevices.some(d => d.paymentRef === r.id && d.routerRevoked));
    for (const record of changedRecords) record.deviceAuthorized = false;
    writeJsonFile(PAYMENTS_FILE, paymentRecords);
  }
  return { script: lines.join('\n') + '\n', revoked };
}

// --------------------------------------------------------------------------
// 7. Helpers
// --------------------------------------------------------------------------
function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', appConfig.server.corsOrigin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Admin-Token, Idempotency-Key');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
}

function sendJson(res, statusCode, data) {
  setCorsHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function parseJsonBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > limit) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function formatPhoneNumber(phone) {
  if (!phone) return '';
  let cleaned = String(phone).replace(/[^0-9]/g, '');
  if (cleaned.startsWith('0')) cleaned = '254' + cleaned.slice(1);
  else if (cleaned.startsWith('7') || cleaned.startsWith('1')) cleaned = '254' + cleaned;
  else if (cleaned.startsWith('2540')) cleaned = '254' + cleaned.slice(4);
  return cleaned;
}

function isValidKenyanMsisdn(phone) {
  return /^254(7|1)\d{8}$/.test(phone);
}

function maskPhone(phone) {
  if (!phone || phone.length < 6) return 'unknown';
  return `${phone.slice(0, 4)}****${phone.slice(-2)}`;
}

function normalizeMac(mac) {
  if (!mac) return '';
  const cleaned = String(mac).trim().toUpperCase().replace(/-/g, ':');
  return /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(cleaned) ? cleaned : '';
}

function isValidIp(ip) {
  return typeof ip === 'string' && /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(n => Number(n) >= 0 && Number(n) <= 255);
}

function generateVoucherPin() {
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = 'AP-';
  for (let i = 0; i < 5; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
  return code;
}

function generatePaymentRef() {
  const rand = crypto.randomInt(10000000, 99999999);
  return `AP${rand}`;
}

function getRequestBaseUrl(req) {
  if (appConfig.server.publicBaseUrl) return appConfig.server.publicBaseUrl.replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0] || (req.socket.encrypted ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0];
  return `${proto}://${host}`;
}

function resolveCallbackUrl(req) {
  const configured = appConfig.provider === 'tuma'
    ? appConfig.tuma.callbackUrl
    : appConfig.provider === 'daraja'
      ? appConfig.daraja.callbackUrl
      : '';
  return configured || `${getRequestBaseUrl(req)}/api/payments/callback`;
}

function buildCallbackUrlWithToken(req) {
  const base = resolveCallbackUrl(req);
  if (appConfig.provider !== 'daraja' || !appConfig.daraja.callbackToken) return base;
  const joiner = base.includes('?') ? '&' : '?';
  return `${base}${joiner}token=${encodeURIComponent(appConfig.daraja.callbackToken)}`;
}

function checkAdmin(req) {
  const expected = appConfig.server.adminToken;
  if (!expected) return { ok: true, enforced: false };
  const header = String(req.headers['x-admin-token'] || '');
  const auth = String(req.headers.authorization || '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : '';
  return { ok: header === expected || bearer === expected, enforced: true };
}

function requireAdmin(req, res) {
  const result = checkAdmin(req);
  if (result.ok) return true;
  sendJson(res, 401, { success: false, error: 'Admin authentication required. Send X-Admin-Token or Authorization: Bearer <ADMIN_TOKEN>.' });
  return false;
}

function safeConfigView() {
  const d = appConfig.daraja;
  const t = appConfig.tuma;
  return {
    gatewayMode: appConfig.gatewayMode,
    provider: appConfig.provider,
    daraja: {
      environment: d.environment,
      businessShortCode: d.businessShortCode,
      transactionType: d.transactionType,
      callbackUrl: d.callbackUrl,
      accountReference: d.accountReference,
      consumerKeyMasked: d.consumerKey ? `••••••••${d.consumerKey.slice(-4)}` : '',
      consumerSecretMasked: d.consumerSecret ? '••••••••' : '',
      passkeyMasked: d.passkey ? '••••••••' : '',
      configured: isDarajaConfigured()
    },
    tuma: {
      email: t.email,
      merchantId: t.merchantId,
      endpoint: t.endpoint,
      environment: t.environment,
      callbackUrl: t.callbackUrl,
      apiKeyMasked: t.apiKey ? `••••••••${t.apiKey.slice(-4)}` : '',
      configured: isTumaConfigured()
    },
    settlement: { ...appConfig.settlement },
    router: {
      host: appConfig.router.host,
      restPort: appConfig.router.restPort,
      useHttps: appConfig.router.useHttps,
      username: appConfig.router.username,
      hotspotServer: appConfig.router.hotspotServer,
      grantMode: appConfig.router.grantMode,
      syncMode: appConfig.router.syncMode,
      pullTokenSet: Boolean(appConfig.router.pullToken),
      passwordSet: Boolean(appConfig.router.password)
    }
  };
}

function publicConfigView(req) {
  const isSimulator = appConfig.provider === 'simulator';
  const configured = isSimulator
    ? appConfig.gatewayMode === 'test'
    : appConfig.provider === 'daraja'
      ? isDarajaConfigured()
      : isTumaConfigured();
  return {
    success: true,
    provider: appConfig.provider,
    gatewayMode: appConfig.gatewayMode,
    environment: appConfig.provider === 'daraja' ? appConfig.daraja.environment : appConfig.tuma.environment,
    configured,
    settlement: {
      bankName: appConfig.settlement.bankName,
      accountName: appConfig.settlement.accountName,
      accountNumber: appConfig.settlement.accountNumber ? `••••${appConfig.settlement.accountNumber.slice(-4)}` : '',
      paybill: appConfig.daraja.businessShortCode || appConfig.tuma.merchantId || ''
    },
    router: {
      host: appConfig.router.host,
      hotspotServer: appConfig.router.hotspotServer,
      grantMode: appConfig.router.grantMode,
      syncMode: appConfig.router.syncMode,
      pullEnabled: Boolean(appConfig.router.pullToken)
    },
    callbackUrl: resolveCallbackUrl(req),
    plans: Object.values(PLAN_DEFINITIONS).map(p => ({
      id: p.id, title: p.title, price: p.price, durationSeconds: p.durationSeconds, speed: p.speed
    }))
  };
}

// --------------------------------------------------------------------------
// 8. Rate limiting (protect STK Push from abuse)
// --------------------------------------------------------------------------
const rateBuckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, remaining: max - 1 };
  }
  if (bucket.count >= max) return { ok: false, retryAfterMs: bucket.resetAt - now };
  bucket.count++;
  return { ok: true, remaining: max - bucket.count };
}
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) if (now > bucket.resetAt) rateBuckets.delete(key);
  for (const [key, at] of lastStkQueryAt) if (now - at > 30 * 60 * 1000) lastStkQueryAt.delete(key);
  for (const [key, ref] of idempotencyKeys) {
    const record = paymentRecords.find(r => r.id === ref);
    if (!record || now - new Date(record.date).getTime() > 60 * 60 * 1000) idempotencyKeys.delete(key);
  }
}, 5 * 60 * 1000).unref();

// --------------------------------------------------------------------------
// 9. Payment lifecycle
// --------------------------------------------------------------------------
function findRecord({ ref, checkoutId, merchantRequestId, paymentId, accountReference }) {
  return paymentRecords.find(r =>
    (ref && r.id === ref) ||
    (checkoutId && (r.checkoutId === checkoutId || (r.tuma && r.tuma.checkoutId === checkoutId))) ||
    (merchantRequestId && r.merchantRequestId === merchantRequestId) ||
    (paymentId && r.tumaPaymentId === paymentId) ||
    (accountReference && r.id === accountReference)
  ) || null;
}

function getPlan(planId) {
  return PLAN_DEFINITIONS[planId] || PLAN_DEFINITIONS['plan-3h'];
}

function upsertLease(record, extra = {}) {
  const lease = {
    mac: record.mac,
    ip: record.ip,
    phone: record.phone,
    plan: record.planTitle,
    planId: record.planId,
    durationSeconds: record.durationSeconds,
    startTime: record.completedAt ? new Date(record.completedAt).getTime() : Date.now(),
    expiresAt: (record.completedAt ? new Date(record.completedAt).getTime() : Date.now()) + record.durationSeconds * 1000,
    gateway: record.gatewayHost,
    status: 'active',
    paymentRef: record.id,
    voucherPin: record.voucherPin,
    username: record.voucherPin,
    dataUsedMb: '0.0',
    deviceAuthorized: Boolean(record.deviceAuthorized),
    routerSync: record.routerSync || null,
    ...extra
  };
  activeDevices = activeDevices.filter(d => d.mac !== lease.mac && d.paymentRef !== lease.paymentRef);
  activeDevices.unshift(lease);
  writeJsonFile(DEVICES_FILE, activeDevices);
  return lease;
}

async function grantInternetAccess(record) {
  if (!record.mac) {
    record.deviceAuthorized = false;
    record.routerSync = { ok: false, skipped: true, error: 'No device MAC address was supplied by the portal' };
    return record.routerSync;
  }

  // Cloud deployments (Render) cannot reach 192.168.x.x. In pull mode the
  // router imports /api/router/provision.rsc on a scheduler instead.
  if (appConfig.router.syncMode === 'pull' && appConfig.router.pullToken) {
    record.deviceAuthorized = false;
    record.routerSync = {
      ok: true,
      mode: 'pull',
      pending: true,
      message: 'Router will import this pass on its next sync (10-60s).'
    };
    return record.routerSync;
  }

  const plan = getPlan(record.planId);
  const client = routerClient({
    ...appConfig.router,
    host: record.gatewayHost || appConfig.router.host
  });

  let result = await client.authorize({
    mac: record.mac,
    ip: record.ip,
    username: record.voucherPin,
    password: record.voucherPin,
    profile: plan.profile,
    rateLimit: plan.speed,
    durationSeconds: record.durationSeconds,
    comment: `AirPulse ${plan.title} | ${record.id} | expires ${new Date(Date.now() + record.durationSeconds * 1000).toISOString()}`,
    grantMode: appConfig.router.grantMode
  });

  // One retry covers a transient RouterOS reboot / slow REST startup.
  if (!result.ok) {
    await new Promise(r => setTimeout(r, 1200));
    const retry = await client.authorize({
      mac: record.mac,
      ip: record.ip,
      username: record.voucherPin,
      password: record.voucherPin,
      profile: plan.profile,
      rateLimit: plan.speed,
      durationSeconds: record.durationSeconds,
      comment: `AirPulse ${plan.title} | ${record.id} | retry`,
      grantMode: appConfig.router.grantMode
    });
    result = { ...retry, retried: true, firstAttemptError: result.error };
  }

  record.deviceAuthorized = result.ok;
  record.routerSync = result;
  return result;
}

async function completePayment(record, { receipt, amount, source }) {
  if (!record) return null;
  if (record.status === 'Completed') return record;

  if (amount !== undefined && Number(amount) + 0.01 < Number(record.amount)) {
    record.status = 'Failed';
    record.error = `Amount mismatch: expected KES ${record.amount}, received KES ${amount}`;
    record.updatedAt = new Date().toISOString();
    writeJsonFile(PAYMENTS_FILE, paymentRecords);
    return record;
  }

  record.status = 'Completed';
  record.completedAt = new Date().toISOString();
  record.updatedAt = record.completedAt;
  record.providerReceipt = receipt || record.providerReceipt || '';
  record.confirmedBy = source || 'callback';

  await grantInternetAccess(record);
  upsertLease(record);

  writeJsonFile(PAYMENTS_FILE, paymentRecords);
  console.log(`[payment] COMPLETED ${record.id} ${maskPhone(record.phone)} KES ${record.amount} router=${record.deviceAuthorized ? 'OK' : 'FAILED'}`);
  return record;
}

function failPayment(record, { reason, resultCode }) {
  if (!record || record.status === 'Completed') return record;
  record.status = 'Failed';
  record.error = reason || 'Payment failed';
  record.resultCode = resultCode !== undefined ? resultCode : record.resultCode;
  record.updatedAt = new Date().toISOString();
  const lease = activeDevices.find(d => d.paymentRef === record.id);
  if (lease) lease.status = 'payment_failed';
  writeJsonFile(PAYMENTS_FILE, paymentRecords);
  writeJsonFile(DEVICES_FILE, activeDevices);
  console.log(`[payment] FAILED ${record.id} ${maskPhone(record.phone)}: ${record.error}`);
  return record;
}

async function refreshPendingPayment(record) {
  if (!record || record.status !== 'Pending') return record;
  if (appConfig.provider !== 'daraja' || !record.checkoutId) return record;

  const last = lastStkQueryAt.get(record.checkoutId) || 0;
  if (Date.now() - last < 5000) return record;
  lastStkQueryAt.set(record.checkoutId, Date.now());

  const query = await darajaStkQuery(record.checkoutId);
  if (query.status === 'completed') {
    await completePayment(record, { receipt: query.receipt, amount: query.amount, source: 'stk-query' });
  } else if (query.status === 'failed') {
    failPayment(record, { reason: query.error, resultCode: query.resultCode });
  }
  return record;
}

async function expireLeases() {
  const now = Date.now();
  let changed = false;
  for (const device of activeDevices) {
    if (device.status === 'active' && device.expiresAt && device.expiresAt < now) {
      device.status = 'expired';
      device.expiredAt = new Date().toISOString();
      changed = true;
      try {
        if (appConfig.router.syncMode === 'pull' && appConfig.router.pullToken) {
          device.revokeSync = { ok: true, mode: 'pull', pending: true };
        } else {
          const client = routerClient({ ...appConfig.router, host: device.gateway || appConfig.router.host });
          const result = await client.revoke({ mac: device.mac, username: device.username || device.voucherPin });
          device.revokeSync = result;
        }
      } catch (e) {
        device.revokeSync = { ok: false, error: e.message };
      }
      const record = paymentRecords.find(r => r.id === device.paymentRef);
      if (record) record.deviceAuthorized = false;
      console.log(`[lease] expired ${device.mac} ${device.paymentRef}`);
    }
  }
  if (changed) {
    writeJsonFile(DEVICES_FILE, activeDevices);
    writeJsonFile(PAYMENTS_FILE, paymentRecords);
  }
}

const expirySweeper = setInterval(() => {
  expireLeases().catch(err => console.error('[lease] sweeper error:', err.message));
}, 30 * 1000);
expirySweeper.unref();

// --------------------------------------------------------------------------
// 11. Router diagnostics
// --------------------------------------------------------------------------
function probeTcpPort(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const startTime = process.hrtime();
    const socket = new net.Socket();
    let settled = false;
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      if (settled) return;
      settled = true;
      const diff = process.hrtime(startTime);
      const latencyMs = Math.round(diff[0] * 1000 + diff[1] / 1e6);
      socket.destroy();
      resolve({ reachable: true, latencyMs });
    });
    socket.on('timeout', () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reachable: false, error: `Connection timed out (${timeoutMs}ms)` });
    });
    socket.on('error', (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reachable: false, error: err.message || 'Connection refused or unreachable' });
    });
    socket.connect(port, host);
  });
}

function isPrivateHost(host) {
  const h = String(host || '').toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}

// --------------------------------------------------------------------------
// 12. HTTP server
// --------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  // ---------------- Public health & config ----------------
  if (pathname === '/api/health') {
    sendJson(res, 200, {
      status: 'online',
      server: 'AirPulse Hotspot Engine v3.0',
      provider: appConfig.provider,
      environment: appConfig.provider === 'daraja' ? appConfig.daraja.environment : appConfig.tuma.environment,
      tumaConfigured: isTumaConfigured(),
      darajaConfigured: isDarajaConfigured(),
      routerConfigured: Boolean(appConfig.router.host && appConfig.router.username),
      routerSyncMode: appConfig.router.syncMode,
      routerPullEnabled: Boolean(appConfig.router.pullToken),
      gatewayMode: appConfig.gatewayMode,
      platform: process.env.RENDER ? 'render' : 'node',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString()
    });
    return;
  }

  if (pathname === '/api/public/config' && req.method === 'GET') {
    sendJson(res, 200, publicConfigView(req));
    return;
  }

  if (pathname === '/api/plans' && req.method === 'GET') {
    sendJson(res, 200, { success: true, currency: 'KES', plans: Object.values(PLAN_DEFINITIONS) });
    return;
  }

  // ---------------- Router-initiated sync (Render -> LAN bridge) ----------------
  if ((pathname === '/api/router/provision.rsc' || pathname === '/api/router/revoke.rsc') && req.method === 'GET') {
    const auth = pullTokenStatus(req, parsedUrl);
    if (!auth.configured) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('# AirPulse pull sync is disabled: set ROUTER_PULL_TOKEN on the server.\n');
      return;
    }
    if (!auth.ok) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('# Forbidden: invalid router token.\n');
      return;
    }
    const result = pathname === '/api/router/provision.rsc' ? buildProvisionScript() : buildRevokeScript();
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(result.script);
    return;
  }

  // ---------------- Router diagnostics ----------------
  if (pathname === '/api/router/test') {
    let targetHost = appConfig.router.host;
    let targetPort = appConfig.router.apiPort;
    let restPort = appConfig.router.restPort;
    let useHttps = appConfig.router.useHttps;
    let username = appConfig.router.username;
    let password = appConfig.router.password;

    if (req.method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        if (body.host) targetHost = String(body.host).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        if (body.port) targetPort = parseInt(body.port, 10);
        if (body.httpPort) restPort = parseInt(body.httpPort, 10);
        if (body.restPort) restPort = parseInt(body.restPort, 10);
        if (body.useHttps !== undefined) useHttps = Boolean(body.useHttps);
        if (body.username) username = body.username;
        if (body.password !== undefined) password = body.password;
      } catch (e) { /* keep defaults */ }
    } else {
      if (parsedUrl.query.host) targetHost = String(parsedUrl.query.host).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (parsedUrl.query.port) targetPort = parseInt(parsedUrl.query.port, 10);
    }

    if (!isPrivateHost(targetHost)) {
      const admin = checkAdmin(req);
      if (admin.enforced && !admin.ok) {
        sendJson(res, 401, { success: false, error: 'Admin token required to probe a public host.' });
        return;
      }
    }

    const apiProbe = await probeTcpPort(targetHost, targetPort, 2500);
    const restProbe = await probeTcpPort(targetHost, restPort, 2500);
    const client = new RouterOSClient({
      host: targetHost,
      restPort,
      useHttps,
      verifyTls: false,
      username,
      password,
      hotspotServer: appConfig.router.hotspotServer,
      grantMode: appConfig.router.grantMode
    });
    const resource = restProbe.reachable ? await client.getResource() : { ok: false, error: restProbe.error };
    const resourceData = resource.ok && resource.data && !Array.isArray(resource.data) ? resource.data : {};

    const isReachable = apiProbe.reachable || restProbe.reachable;
    const localClients = activeDevices.filter(d => d.gateway === targetHost || d.gatewayIp === targetHost);

    sendJson(res, 200, {
      success: isReachable,
      host: targetHost,
      port: targetPort,
      restPort,
      reachable: isReachable,
      latencyMs: apiProbe.latencyMs || restProbe.latencyMs || null,
      apiPortOpen: apiProbe.reachable,
      restPortOpen: restProbe.reachable,
      restApiAvailable: Boolean(resource.ok),
      rosVersion: resourceData.version || (resource.ok ? 'RouterOS v7' : null),
      boardName: resourceData['board-name'] || null,
      cpuLoad: resourceData['cpu-load'] !== undefined ? `${resourceData['cpu-load']}%` : null,
      uptime: resourceData.uptime || null,
      activeHotspotClients: localClients.length,
      message: !isReachable
        ? `Unable to connect to ${targetHost} (API :${targetPort}, REST :${restPort}): ${apiProbe.error || restProbe.error || 'unreachable'}`
        : resource.ok
          ? `RouterOS REST API online at ${targetHost}:${restPort} (${resource.latencyMs}ms)`
          : `Host reachable but RouterOS REST failed: ${resource.error || `HTTP ${resource.statusCode}`}. Enable www (port ${restPort}) and check credentials.`,
      timestamp: new Date().toISOString()
    });
    return;
  }

  // ---------------- Payment config (admin) ----------------
  if (pathname === '/api/payments/config') {
    if (req.method === 'GET') {
      if (!requireAdmin(req, res)) return;
      sendJson(res, 200, safeConfigView());
      return;
    }
    if (req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      try {
        const body = await parseJsonBody(req);
        if (body.gatewayMode) appConfig.gatewayMode = body.gatewayMode;
        if (body.provider) appConfig.provider = body.provider;
        if (body.daraja && typeof body.daraja === 'object') {
          for (const key of ['environment', 'consumerKey', 'consumerSecret', 'businessShortCode', 'passkey', 'transactionType', 'callbackUrl', 'callbackToken', 'accountReference']) {
            if (body.daraja[key] !== undefined && body.daraja[key] !== '') appConfig.daraja[key] = body.daraja[key];
          }
        }
        if (body.tuma && typeof body.tuma === 'object') {
          for (const key of ['email', 'apiKey', 'merchantId', 'endpoint', 'environment', 'callbackUrl', 'account']) {
            if (body.tuma[key] !== undefined && body.tuma[key] !== '') appConfig.tuma[key] = body.tuma[key];
          }
        }
        if (body.settlement && typeof body.settlement === 'object') {
          for (const key of ['bankName', 'accountNumber', 'accountName', 'bankCode', 'autoSettle']) {
            if (body.settlement[key] !== undefined) appConfig.settlement[key] = body.settlement[key];
          }
        }
        if (body.router && typeof body.router === 'object') {
          for (const key of ['host', 'restPort', 'useHttps', 'verifyTls', 'username', 'password', 'hotspotServer', 'grantMode', 'syncMode', 'pullToken', 'apiPort']) {
            if (body.router[key] !== undefined && body.router[key] !== '') appConfig.router[key] = body.router[key];
          }
        }
        appConfig = applyEnvOverrides(appConfig);
        writeJsonFile(CONFIG_FILE, appConfig);
        darajaTokenCache.token = null;
        darajaTokenCache.expiresAt = 0;
        tumaTokenCache.token = null;
        tumaTokenCache.expiresAt = 0;
        sendJson(res, 200, { success: true, message: 'Configuration updated.', config: safeConfigView() });
      } catch (err) {
        sendJson(res, 400, { success: false, error: err.message });
      }
      return;
    }
  }

  // ---------------- Payment readiness test (admin) ----------------
  if (pathname === '/api/payments/test-config') {
    if (!requireAdmin(req, res)) return;

    const provider = appConfig.provider;
    const startedAt = Date.now();
    const tumaToken = provider === 'tuma' ? await getTumaToken(true) : { ok: false, error: 'Tuma is not the active provider' };
    const darajaToken = provider === 'daraja' ? await getDarajaToken(true) : { ok: false, error: 'Daraja is not the active provider' };
    let routerResource;
    if (appConfig.router.syncMode === 'pull' && appConfig.router.pullToken) {
      routerResource = { ok: true, pull: true, data: null };
    } else {
      const client = routerClient();
      routerResource = await client.getResource();
    }

    const ready = provider === 'tuma' ? tumaToken.ok : provider === 'daraja' ? darajaToken.ok : appConfig.gatewayMode === 'test';
    const providerLabel = provider === 'tuma' ? 'Tuma M-Pesa STK Push' : provider === 'daraja' ? 'Safaricom Daraja M-Pesa Express' : 'Payment simulator';
    const endpoint = provider === 'tuma' ? tumaBaseUrl() : provider === 'daraja' ? darajaBaseUrl() : 'simulator';
    const providerError = provider === 'tuma' ? tumaToken.error : provider === 'daraja' ? darajaToken.error : null;

    sendJson(res, 200, {
      success: ready,
      provider: providerLabel,
      providerId: provider,
      environment: provider === 'daraja' ? appConfig.daraja.environment : appConfig.tuma.environment,
      shortcode: appConfig.daraja.businessShortCode || null,
      merchantId: appConfig.tuma.merchantId || null,
      tumaEmail: appConfig.tuma.email || null,
      endpoint,
      callbackUrl: resolveCallbackUrl(req),
      callbackTokenSet: Boolean(appConfig.daraja.callbackToken),
      settlementBank: appConfig.settlement.bankName || null,
      settlementAccount: appConfig.settlement.accountNumber ? `••••${appConfig.settlement.accountNumber.slice(-4)}` : null,
      latencyMs: Date.now() - startedAt,
      readyToProcess: ready,
      tuma: {
        ok: tumaToken.ok,
        error: tumaToken.error || null,
        tokenCached: Boolean(tumaToken.cached),
        configured: isTumaConfigured()
      },
      daraja: {
        ok: darajaToken.ok,
        error: darajaToken.error || null,
        tokenCached: Boolean(darajaToken.cached),
        configured: isDarajaConfigured()
      },
      router: {
        host: appConfig.router.host,
        mode: appConfig.router.syncMode,
        ok: Boolean(routerResource.ok),
        pull: Boolean(routerResource.pull),
        error: routerResource.pull
          ? null
          : routerResource.error || (routerResource.ok ? null : `HTTP ${routerResource.statusCode}`),
        rosVersion: routerResource.ok && routerResource.data ? routerResource.data.version : null
      },
      message: ready
        ? provider === 'tuma'
          ? `Tuma ${appConfig.tuma.environment} authenticated as ${appConfig.tuma.email}. STK Push is ready.`
          : `Daraja ${appConfig.daraja.environment} token acquired. STK Push can be sent from shortcode ${appConfig.daraja.businessShortCode}.`
        : `Payment provider is not ready: ${providerError}. Configure the credentials for ${provider} on the server.`
    });
    return;
  }

  // ---------------- Initiate payment ----------------
  if (pathname === '/api/payments/initiate' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);

      // Idempotency support (portal may retry on flaky mobile networks).
      const idemKey = String(req.headers['idempotency-key'] || body.idempotencyKey || '');
      if (idemKey && idempotencyKeys.has(idemKey)) {
        const existing = findRecord({ ref: idempotencyKeys.get(idemKey) });
        if (existing) {
          sendJson(res, 200, { success: true, replay: true, status: existing.status.toUpperCase(), paymentRef: existing.id, checkoutId: existing.checkoutId, voucherPin: existing.voucherPin });
          return;
        }
      }

      const rawPhone = body.phone || '';
      const plan = getPlan(body.planId || 'plan-3h');
      const phone = formatPhoneNumber(rawPhone);
      const mac = normalizeMac(body.mac);
      const ip = isValidIp(body.ip) ? body.ip : '';
      const gatewayHost = String(body.gatewayHost || appConfig.router.host).trim();

      if (!isValidKenyanMsisdn(phone)) {
        sendJson(res, 400, { success: false, code: 'INVALID_PHONE', error: 'Enter a valid Kenyan mobile number, e.g. 0712 345 678.' });
        return;
      }

      if (!mac && !appConfig.allowUnidentifiedDevices && appConfig.gatewayMode !== 'test') {
        sendJson(res, 400, {
          success: false,
          code: 'DEVICE_NOT_IDENTIFIED',
          error: 'Device MAC address was not detected. Open this portal from the MikroTik hotspot login page (or add ?mac=AA:BB:CC:DD:EE:FF) so internet access can be granted after payment.'
        });
        return;
      }

      const phoneLimit = rateLimit(`phone:${phone}`, 3, 10 * 60 * 1000);
      if (!phoneLimit.ok) {
        sendJson(res, 429, { success: false, error: 'Too many payment attempts for this number. Please wait a few minutes.' });
        return;
      }
      const ipLimit = rateLimit(`ip:${req.socket.remoteAddress || 'unknown'}`, 12, 10 * 60 * 1000);
      if (!ipLimit.ok) {
        sendJson(res, 429, { success: false, error: 'Too many payment attempts from this device. Please wait a few minutes.' });
        return;
      }

      const paymentRef = generatePaymentRef();
      const voucherPin = generateVoucherPin();
      const callbackUrl = buildCallbackUrlWithToken(req);

      const record = {
        id: paymentRef,
        name: `M-Pesa Client (${phone.slice(-9)})`,
        phone: `+${phone}`,
        amount: plan.price,
        currency: 'KES',
        planId: plan.id,
        planTitle: plan.title,
        plan: `${plan.title} — KES ${plan.price}`,
        durationSeconds: plan.durationSeconds,
        mac: mac || '',
        ip: ip || '',
        gatewayHost,
        channel: appConfig.provider === 'daraja' ? 'M-Pesa STK Push (Daraja)' : appConfig.provider === 'simulator' ? 'Test Simulator' : 'Tuma STK Push',
        status: 'Pending',
        date: new Date().toISOString(),
        voucherPin,
        deviceAuthorized: false,
        provider: appConfig.provider,
        checkoutId: null,
        merchantRequestId: null,
        bank: appConfig.settlement.bankName || '',
        account: appConfig.settlement.accountNumber || '',
        paybill: appConfig.daraja.businessShortCode || appConfig.tuma.merchantId || '',
        error: null
      };

      let providerResult;

      if (appConfig.provider === 'daraja') {
        if (!isDarajaConfigured()) {
          sendJson(res, 503, {
            success: false,
            code: 'PAYMENT_NOT_CONFIGURED',
            error: 'Live M-Pesa is not configured yet. Set DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET, DARAJA_SHORTCODE and DARAJA_PASSKEY on the server.'
          });
          return;
        }
        if (!/^https:\/\//i.test(callbackUrl)) {
          sendJson(res, 503, {
            success: false,
            code: 'CALLBACK_NOT_HTTPS',
            error: `Daraja requires an HTTPS callback URL. Current value: ${callbackUrl}. Set PUBLIC_BASE_URL or DARAJA_CALLBACK_URL to your public HTTPS address.`
          });
          return;
        }

        const stk = await darajaStkPush({
          phone,
          amount: plan.price,
          accountReference: paymentRef,
          description: `Hotspot ${plan.id}`,
          callbackUrl
        });

        if (!stk.ok) {
          sendJson(res, 502, {
            success: false,
            code: stk.code || 'STK_FAILED',
            status: 'FAILED',
            paymentRef,
            error: stk.error || 'Daraja STK Push failed'
          });
          return;
        }

        record.checkoutId = stk.checkoutId;
        record.merchantRequestId = stk.merchantRequestId;
        record.checkoutRequestId = stk.checkoutId;
        record.darajaRequest = { accountReference: paymentRef, callbackUrl, transactionType: appConfig.daraja.transactionType };
        providerResult = stk;
      } else if (appConfig.provider === 'tuma') {
        if (!isTumaConfigured()) {
          sendJson(res, 503, {
            success: false,
            code: 'PAYMENT_NOT_CONFIGURED',
            error: 'Tuma is not configured yet. Set TUMA_EMAIL and TUMA_API_KEY on the server (Render environment variables).'
          });
          return;
        }
        if (!/^https:\/\//i.test(callbackUrl)) {
          sendJson(res, 503, {
            success: false,
            code: 'CALLBACK_NOT_HTTPS',
            error: `Tuma requires an HTTPS callback URL. Current value: ${callbackUrl}. Set PUBLIC_BASE_URL, or deploy on Render so RENDER_EXTERNAL_URL is used automatically.`
          });
          return;
        }

        const stk = await tumaStkPush({
          phone,
          amount: plan.price,
          description: `AirPulse ${plan.title} (${paymentRef})`,
          callbackUrl,
          account: appConfig.tuma.account
        });

        if (!stk.ok) {
          sendJson(res, 502, {
            success: false,
            code: stk.code || 'STK_FAILED',
            status: 'FAILED',
            paymentRef,
            error: stk.error || 'Tuma STK Push failed'
          });
          return;
        }

        record.checkoutId = stk.checkoutId;
        record.merchantRequestId = stk.merchantRequestId || '';
        record.checkoutRequestId = stk.checkoutId;
        record.tumaPaymentId = stk.paymentId || '';
        record.tuma = {
          checkoutId: stk.checkoutId,
          merchantRequestId: stk.merchantRequestId || '',
          paymentId: stk.paymentId || '',
          callbackUrl
        };
        providerResult = stk;
      } else if (appConfig.provider === 'simulator') {
        if (appConfig.gatewayMode !== 'test' && !envBool('ALLOW_SIMULATOR', false)) {
          sendJson(res, 403, { success: false, code: 'SIMULATOR_DISABLED', error: 'The payment simulator is disabled outside test mode.' });
          return;
        }
        record.checkoutId = `SIM-${paymentRef}`;
        record.merchantRequestId = record.checkoutId;
        providerResult = { ok: true, simulated: true, checkoutId: record.checkoutId };
      } else {
        sendJson(res, 500, { success: false, error: `Unknown payment provider: ${appConfig.provider}` });
        return;
      }

      paymentRecords.unshift(record);
      writeJsonFile(PAYMENTS_FILE, paymentRecords);
      pendingCheckouts.set(String(record.checkoutId), { paymentRef: record.id });
      if (idemKey) idempotencyKeys.set(idemKey, record.id);

      if (appConfig.provider === 'simulator') {
        await completePayment(record, { receipt: `SIM${Date.now().toString().slice(-8)}`, amount: plan.price, source: 'simulator' });
        sendJson(res, 200, {
          success: true,
          status: 'COMPLETED',
          paymentRef: record.id,
          checkoutId: record.checkoutId,
          voucherPin: record.voucherPin,
          phone: `+${phone}`,
          plan: plan.title,
          amount: plan.price,
          currency: 'KES',
          channel: record.channel,
          durationSeconds: plan.durationSeconds,
          deviceConnected: Boolean(record.deviceAuthorized),
          routerSync: record.routerSync,
          message: 'Test payment completed. Router provisioning was attempted.'
        });
        return;
      }

      sendJson(res, 200, {
        success: true,
        status: 'PENDING',
        paymentRef: record.id,
        checkoutId: record.checkoutId,
        merchantRequestId: record.merchantRequestId,
        phone: `+${phone}`,
        plan: plan.title,
        amount: plan.price,
        currency: 'KES',
        channel: record.channel,
        durationSeconds: plan.durationSeconds,
        bank: record.bank,
        account: record.account,
        paybill: record.paybill,
        deviceConnected: false,
        message: providerResult.customerMessage || `STK Push sent to +${phone}. Enter your M-Pesa PIN to complete the payment.`
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // ---------------- Payment status (polled by portal) ----------------
  if (pathname === '/api/payments/status' && req.method === 'GET') {
    const ref = String(parsedUrl.query.ref || parsedUrl.query.paymentRef || '');
    const checkoutId = String(parsedUrl.query.checkoutId || '');
    let record = findRecord({ ref, checkoutId });

    if (!record) {
      sendJson(res, 404, { success: false, error: 'Payment not found' });
      return;
    }

    if (record.status === 'Pending') {
      try { await refreshPendingPayment(record); } catch (e) { /* keep pending */ }
    }

    const device = activeDevices.find(d => d.paymentRef === record.id || (record.mac && d.mac === record.mac)) || null;
    const admin = checkAdmin(req);
    const publicDevice = device
      ? {
          plan: device.plan,
          durationSeconds: device.durationSeconds,
          expiresAt: device.expiresAt,
          status: device.status,
          voucherPin: device.voucherPin,
          deviceAuthorized: device.deviceAuthorized
        }
      : null;
    const publicRecord = {
      id: record.id,
      status: record.status,
      planId: record.planId,
      planTitle: record.planTitle,
      amount: record.amount,
      currency: record.currency,
      durationSeconds: record.durationSeconds,
      providerReceipt: record.providerReceipt || null,
      error: record.error || null,
      date: record.date,
      completedAt: record.completedAt || null
    };
    sendJson(res, 200, {
      success: true,
      status: record.status,
      paymentRef: record.id,
      checkoutId: record.checkoutId,
      providerReceipt: record.providerReceipt || null,
      deviceAuthorized: Boolean(record.deviceAuthorized),
      routerProvisioned: Boolean(device && device.routerEmittedAt),
      routerPending: Boolean(
        appConfig.router.syncMode === 'pull' &&
        record.status === 'Completed' &&
        !(device && device.routerEmittedAt)
      ),
      routerSyncMode: appConfig.router.syncMode,
      routerSync: admin.ok ? record.routerSync || null : null,
      voucherPin: record.status === 'Completed' ? record.voucherPin : null,
      device: publicDevice,
      record: admin.ok ? record : publicRecord
    });
    return;
  }

  // ---------------- Tuma / Daraja callback webhook ----------------
  if (pathname === '/api/payments/callback' && req.method === 'POST') {
    try {
      // The shared callback token is a Daraja-only extra (Tuma does not echo it).
      if (appConfig.provider === 'daraja' && appConfig.daraja.callbackToken) {
        if (String(parsedUrl.query.token || '') !== appConfig.daraja.callbackToken) {
          console.warn('[callback] rejected: bad callback token');
          sendJson(res, 401, { ResultCode: 1, ResultDesc: 'Invalid callback token' });
          return;
        }
      }

      const body = await parseJsonBody(req);
      const stk = body && body.Body && body.Body.stkCallback;

      const paymentId = String(body.payment_id || body.paymentId || '');
      const checkoutId = String(
        (stk && stk.CheckoutRequestID) ||
        body.checkout_request_id || body.checkoutRequestId || body.checkoutId ||
        body.transactionId || body.reference || body.paymentRef || ''
      );
      const merchantRequestId = String(
        (stk && stk.MerchantRequestID) ||
        body.merchant_request_id || body.merchantRequestId || ''
      );
      const accountReference = String(body.reference || body.paymentRef || (stk && stk.AccountReference) || '');
      const receipt = String(
        (stk && stk.CallbackMetadata && (stk.CallbackMetadata.Item || []).find(i => i.Name === 'MpesaReceiptNumber')?.Value) ||
        body.mpesa_receipt_number || body.mpesaReceiptNumber || body.receipt || ''
      );
      const amountItem = stk && stk.CallbackMetadata && (stk.CallbackMetadata.Item || []).find(i => i.Name === 'Amount');
      const amount = amountItem ? Number(amountItem.Value) : (body.amount !== undefined ? Number(body.amount) : undefined);

      const rawStatus = String(body.status || body.state || '').toLowerCase();
      const resultCode = stk
        ? Number(stk.ResultCode)
        : body.result_code !== undefined
          ? Number(body.result_code)
          : body.resultCode !== undefined
            ? Number(body.resultCode)
            : undefined;

      let success;
      if (rawStatus) {
        success = ['completed', 'success', 'paid', 'confirmed'].includes(rawStatus);
      } else {
        success = resultCode === 0;
      }
      const pending = ['pending', 'processing', 'initiated'].includes(rawStatus);

      const record = findRecord({ checkoutId, merchantRequestId, paymentId, accountReference });

      console.log(
        `[callback] provider=${appConfig.provider} status=${rawStatus || '-'} checkout=${checkoutId || '-'} code=${resultCode ?? '-'} amount=${amount ?? '-'} receipt=${receipt || '-'}`
      );

      if (record && pending) {
        record.providerStatus = rawStatus;
        record.updatedAt = new Date().toISOString();
        writeJsonFile(PAYMENTS_FILE, paymentRecords);
      } else if (record && success) {
        if (paymentId) record.tumaPaymentId = paymentId;
        record.providerStatus = rawStatus || 'completed';
        await completePayment(record, { receipt, amount, source: 'callback' });
      } else if (record) {
        const reason =
          body.failure_reason ||
          body.message ||
          body.result_desc ||
          (stk && stk.ResultDesc) ||
          'Payment was not completed';
        failPayment(record, { reason, resultCode });
      }

      // Tuma expects HTTP 200; Daraja expects a ResultCode envelope. Returning
      // both keys keeps either webhook implementation happy.
      sendJson(res, 200, { success: true, ResultCode: 0, ResultDesc: 'Accepted', message: 'Callback received' });
    } catch (err) {
      console.error('[callback] error:', err.message);
      sendJson(res, 200, { success: true, ResultCode: 0, ResultDesc: 'Accepted' });
    }
    return;
  }

  // ---------------- Device authorization ----------------
  if (pathname === '/api/devices/connect' && req.method === 'POST') {
    try {
      const admin = checkAdmin(req);
      if (admin.enforced && !admin.ok) {
        sendJson(res, 401, { success: false, error: 'Admin token required.' });
        return;
      }
      const body = await parseJsonBody(req);
      const mac = normalizeMac(body.mac);
      const voucherPin = String(body.voucherPin || '').trim().toUpperCase();
      if (!mac) {
        sendJson(res, 400, { success: false, error: 'Invalid MAC address.' });
        return;
      }

      // A portal-side voucher redeem is only honoured when it matches a paid,
      // unexpired transaction (an admin token can create ad-hoc leases).
      let plan = getPlan(body.planId || 'plan-3h');
      let durationSeconds = parseInt(body.durationSeconds, 10) || plan.durationSeconds;
      let paymentRef = body.paymentRef || '';
      if (!admin.ok) {
        const paid = paymentRecords.find(r => r.voucherPin === voucherPin && r.status === 'Completed');
        if (!paid) {
          sendJson(res, 403, { success: false, error: 'Voucher not recognised or payment not completed.' });
          return;
        }
        plan = getPlan(paid.planId);
        durationSeconds = paid.durationSeconds;
        paymentRef = paid.id;
      }

      const record = {
        id: paymentRef || `AP-CON-${crypto.randomInt(100000, 999999)}`,
        planId: plan.id,
        planTitle: body.planTitle || plan.title,
        phone: body.phone || 'Direct Connect',
        durationSeconds,
        mac,
        ip: isValidIp(body.ip) ? body.ip : '',
        gatewayHost: body.gatewayHost || appConfig.router.host,
        voucherPin: voucherPin || generateVoucherPin(),
        status: 'Completed',
        completedAt: new Date().toISOString(),
        deviceAuthorized: false
      };
      await grantInternetAccess(record);
      upsertLease(record);

      sendJson(res, 200, {
        success: true,
        authorized: Boolean(record.deviceAuthorized),
        pendingProvisioning: Boolean(record.routerSync && record.routerSync.pending),
        voucherPin: record.voucherPin,
        device: activeDevices[0],
        routerSync: record.routerSync
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // ---------------- Active devices ----------------
  if (pathname === '/api/devices/active' && req.method === 'GET') {
    if (!requireAdmin(req, res)) return;
    await expireLeases();
    sendJson(res, 200, { success: true, count: activeDevices.length, devices: activeDevices });
    return;
  }

  // ---------------- Disconnect device ----------------
  if (pathname === '/api/devices/disconnect' && req.method === 'POST') {
    if (!requireAdmin(req, res)) return;
    try {
      const body = await parseJsonBody(req);
      const mac = normalizeMac(body.mac);
      const device = activeDevices.find(d => d.mac === mac);
      if (!device) {
        sendJson(res, 404, { success: false, error: `Device ${mac || '(missing)'} not found.` });
        return;
      }
      const client = routerClient({ ...appConfig.router, host: device.gateway || appConfig.router.host });
      const revoke = await client.revoke({ mac: device.mac, username: device.username || device.voucherPin });
      activeDevices = activeDevices.filter(d => d.mac !== mac);
      writeJsonFile(DEVICES_FILE, activeDevices);
      const record = paymentRecords.find(r => r.id === device.paymentRef);
      if (record) record.deviceAuthorized = false;
      writeJsonFile(PAYMENTS_FILE, paymentRecords);
      sendJson(res, 200, { success: true, message: `Device ${mac} disconnected.`, revoke });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // ---------------- Payment ledger ----------------
  if (pathname === '/api/payments/records' && req.method === 'GET') {
    if (!requireAdmin(req, res)) return;
    sendJson(res, 200, { success: true, count: paymentRecords.length, records: paymentRecords });
    return;
  }

  // ---------------- Static files ----------------
  for (const blocked of BLOCKED_STATIC) {
    if (blocked.test(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
  }

  let safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
  if (safePath === '/' || safePath === '\\') safePath = '/index.html';
  let filePath = path.join(__dirname, safePath);

  // Prevent path traversal outside the project directory.
  if (!filePath.startsWith(__dirname + path.sep) && filePath !== path.join(__dirname, 'index.html')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }

  if (!path.extname(filePath) && fs.existsSync(filePath + '.html')) filePath += '.html';

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>404 Not Found</h1><p>The requested file does not exist on this server.</p>');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': stats.size,
      'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache'
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const d = appConfig.daraja;
  const t = appConfig.tuma;
  console.log('=======================================================');
  console.log(' AirPulse Hotspot & M-Pesa Gateway Server');
  console.log(` Port:          ${PORT}`);
  console.log(` Local URL:     http://localhost:${PORT}`);
  console.log(` Provider:      ${appConfig.provider} (${appConfig.gatewayMode})`);
  if (appConfig.provider === 'tuma') {
    console.log(` Tuma:          ${isTumaConfigured() ? `${t.environment} ${t.email}` : 'NOT CONFIGURED — set TUMA_EMAIL and TUMA_API_KEY'}`);
  } else if (appConfig.provider === 'daraja') {
    console.log(` Daraja:        ${isDarajaConfigured() ? `${d.environment} shortcode ${d.businessShortCode}` : 'NOT CONFIGURED — set DARAJA_* in .env'}`);
  }
  console.log(` RouterOS REST: ${appConfig.router.host}:${appConfig.router.restPort} (${appConfig.router.grantMode}, ${appConfig.router.syncMode})`);
  if (appConfig.router.syncMode === 'pull') {
    console.log(` Router pull:   ${appConfig.router.pullToken ? 'enabled at /api/router/provision.rsc' : 'DISABLED — set ROUTER_PULL_TOKEN'}`);
  }
  console.log(` Callback URL:  ${resolveCallbackUrl({ headers: {}, socket: {} })}`);
  if (process.env.RENDER) console.log(` Render URL:    ${process.env.RENDER_EXTERNAL_URL || '(not set)'}`);
  console.log('=======================================================');
  if (appConfig.provider === 'tuma' && !isTumaConfigured()) {
    console.log('[warn] Live payments are disabled until TUMA_EMAIL and TUMA_API_KEY are set.');
  }
  if (appConfig.provider === 'daraja' && !isDarajaConfigured()) {
    console.log('[warn] Live payments are disabled until Daraja credentials are set.');
  }
  if (!appConfig.router.password) {
    console.log('[warn] ROUTER_PASSWORD is empty. RouterOS REST calls will likely return 401.');
  }
  if (!appConfig.server.adminToken) {
    console.log('[warn] ADMIN_TOKEN is empty. Operator APIs are unprotected; set it before going live.');
  }
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});

module.exports = server;
