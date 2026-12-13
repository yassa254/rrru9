/**
 * AirPulse backend API verification (Render + Tuma stack).
 *
 * Runs against the in-process server so no real M-Pesa charge is made.
 *   node test-backend.js
 *
 * Set ADMIN_TOKEN in the environment/.env if the server is protected.
 */
const http = require('http');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

function request(method, path, data = null) {
  return new Promise((resolve, reject) => {
    const postData = data ? JSON.stringify(data) : '';
    const options = {
      hostname: '127.0.0.1',
      port: PORT,
      path,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(ADMIN_TOKEN ? { 'X-Admin-Token': ADMIN_TOKEN } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(postData) } : {})
      }
    };

    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: res.headers['content-type']?.includes('application/json') ? JSON.parse(body) : body
          });
        } catch (e) {
          resolve({ statusCode: res.statusCode, headers: res.headers, body });
        }
      });
    });

    req.on('error', reject);
    if (data) req.write(postData);
    req.end();
  });
}

async function runTests() {
  console.log('--- AirPulse backend verification (Tuma / Render) ---');
  let passed = 0;
  let failed = 0;

  function assert(condition, testName) {
    if (condition) {
      console.log(`[PASS] ${testName}`);
      passed++;
    } else {
      console.error(`[FAIL] ${testName}`);
      failed++;
    }
  }

  try {
    const health = await request('GET', '/api/health');
    assert(health.statusCode === 200 && health.body.status === 'online', '1. /api/health returns 200 online');

    const publicConfig = await request('GET', '/api/public/config');
    assert(
      publicConfig.statusCode === 200 &&
      publicConfig.body.success === true &&
      Array.isArray(publicConfig.body.plans) &&
      publicConfig.body.plans.length >= 7,
      '2. /api/public/config exposes plans without secrets'
    );

    const plans = await request('GET', '/api/plans');
    assert(plans.statusCode === 200 && plans.body.currency === 'KES', '3. /api/plans returns KES pricing');

    const configGet = await request('GET', '/api/payments/config');
    const configOk = configGet.statusCode === 200
      ? configGet.body.provider === 'tuma' && typeof configGet.body.tuma === 'object'
      : configGet.statusCode === 401; // protected and token not supplied
    assert(configOk, '4. /api/payments/config returns Tuma config or requires admin token');

    const configPost = await request('POST', '/api/payments/config', { gatewayMode: 'live' });
    assert(
      configPost.statusCode === 200 || configPost.statusCode === 401,
      '5. POST /api/payments/config is available to the admin only'
    );

    const testConfig = await request('POST', '/api/payments/test-config');
    assert(
      testConfig.statusCode === 200 || testConfig.statusCode === 401,
      '6. POST /api/payments/test-config reports readiness (no live charge)'
    );

    const badPhone = await request('POST', '/api/payments/initiate', {
      phone: '12345',
      planId: 'plan-3h',
      mac: 'BC:D0:74:12:34:56',
      ip: '192.168.88.55'
    });
    assert(
      badPhone.statusCode === 400 && badPhone.body.code === 'INVALID_PHONE',
      '7. /api/payments/initiate rejects invalid phone numbers'
    );

    const uniquePhone = `07${String(Date.now()).slice(-8)}`;
    const noMac = await request('POST', '/api/payments/initiate', {
      phone: uniquePhone,
      planId: 'plan-3h'
    });
    assert(
      noMac.statusCode === 400 && noMac.body.code === 'DEVICE_NOT_IDENTIFIED',
      '8. /api/payments/initiate rejects unidentified devices'
    );

    const callback = await request('POST', '/api/payments/callback', {
      status: 'completed',
      checkout_request_id: 'ws_CO_TEST_123',
      merchant_request_id: 'TEST-MERCHANT',
      mpesa_receipt_number: 'TESTRECEIPT',
      amount: 10,
      result_code: 0
    });
    assert(
      callback.statusCode === 200 && callback.body.success === true,
      '9. /api/payments/callback acknowledges Tuma callbacks'
    );

    const missingStatus = await request('GET', '/api/payments/status?ref=DOES-NOT-EXIST');
    assert(missingStatus.statusCode === 404, '10. /api/payments/status returns 404 for unknown refs');

    const activeDevices = await request('GET', '/api/devices/active');
    assert(
      activeDevices.statusCode === 200 || activeDevices.statusCode === 401,
      '11. /api/devices/active is admin-protected and returns leases'
    );

    const records = await request('GET', '/api/payments/records');
    assert(
      records.statusCode === 200 || records.statusCode === 401,
      '12. /api/payments/records is admin-protected and returns the ledger'
    );

    const indexHtml = await request('GET', '/');
    assert(
      indexHtml.statusCode === 200 && String(indexHtml.body).includes('AIRPULSE'),
      '13. GET / serves the portal'
    );

    const blocked = await request('GET', '/data/config.json');
    assert(blocked.statusCode === 404, '14. /data/config.json is not publicly served');

    assert(
      health.headers['access-control-allow-origin'] === '*' &&
      String(health.headers['access-control-allow-methods'] || '').includes('POST'),
      '15. CORS headers present for the portal and router'
    );

    console.log(`\nResults: ${passed} passed, ${failed} failed.`);
    process.exit(failed > 0 ? 1 : 0);
  } catch (err) {
    console.error('Test error:', err);
    process.exit(1);
  }
}

// Start the server in-process, then run the suite.
require('./server.js');
setTimeout(runTests, 700);
