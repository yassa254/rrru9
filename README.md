# AirPulse Hotspot — Live Deployment & MikroTik Gateway Pack

Mobile-first, high-density captive portal and hotspot operator management suite. Engineered for instant M-Pesa STK push payments, voucher redemption, automated RouterOS gateway authentication, and real-time testing across physical MikroTik devices.

---

## What's New

1. **KES 10 for 3 Hours Starter Pass (`plan-3h`)**:
   - Ultra-popular entry-level package for quick surfing and mobile users.
   - Profile `3h-pass` with 5M / 5M bandwidth limit and 3-hour keepalive timeout.
   - Integrated across the client portal, voucher generators, database ledger, and MikroTik provisioning scripts.

2. **Ultra-Responsive Small Device Engine (320px - 430px)**:
   - Sized to fit even the smallest Android devices (320px - 360px) and compact iPhones (iPhone SE 1st/2nd/3rd gen, iPhone 12/13 Mini, iPhone 6/7/8).
   - Ergonomic 1-column mobile card list on screens $\le$ 380px with full thumb-reach tap targets ($\ge$ 40-44px).
   - Dynamic 2-column layout on standard phones with auto-spanning VIP card.
   - iOS Safe Area Inset support (`env(safe-area-inset-*)`) for iPhone notch and home indicator bar.
   - Dynamic viewport sizing (`100dvh`) to prevent modal clipping when the mobile keyboard appears.
   - Font sizes set to 16px on inputs to eliminate iOS Safari auto-zoom.

3. **Real-Time Backend Gateway & Payment Processing Engine (`server.js`)**:
   - Zero-dependency Node.js server with live REST API for real M-Pesa STK push via Tuma (or Safaricom Daraja directly).
   - Endpoint `/api/payments/initiate` sends a real STK prompt and authorizes the device on RouterOS after the callback.
   - Endpoint `/api/payments/callback` accepts Tuma snake_case payloads and Daraja `stkCallback` envelopes.
   - Endpoint `/api/router/provision.rsc` lets a Render-hosted backend drive a LAN router in **pull mode** (no inbound ports, no VPN).
   - Endpoint `/api/router/test` performs backend TCP socket diagnostics and RouterOS v7 REST health probes.

4. **Dedicated `hotspot/` Folder for MikroTik**:
   - Ready-to-deploy, self-contained `hotspot/` directory containing only client-facing files.
   - Zero administrative exposure: keeps `dashboard.html`, `devices.html`, and `database.html` safe on your operator site.

5. **Render Deployment Ready**:
   - `render.yaml` blueprint with health checks, Tuma-first defaults, and prompted secrets.
   - `RENDER_EXTERNAL_URL` is used automatically to build the HTTPS payment callback.
   - Use the `starter` plan: free instances sleep and can miss callbacks.

6. **Router-Initiated Sync for Cloud Backends**:
   - The router downloads `provision.rsc` / `revoke.rsc` every 30 seconds using `ROUTER_PULL_TOKEN`.
   - Works when the backend is on Render and the MikroTik is behind a private LAN IP.
   - The portal waits for router confirmation before submitting the hotspot login.

---

## Packages & Pricing Matrix

| Pass ID | Name | Price (KES) | Duration | Speed Limit | RouterOS Profile |
| --- | --- | --- | --- | --- | --- |
| `plan-3h` | **3 Hours Starter** | **KES 10** | **3 Hours** | **5M / 5M** | `3h-pass` |
| `plan-12h` | 12 Hours Pass | KES 20 | 12 Hours | 10M / 10M | `12h-pass` |
| `plan-24h` | 24 Hours Pass | KES 30 | 24 Hours | 15M / 15M | `24h-pass` |
| `plan-2d` | 2 Days Pass | KES 50 | 48 Hours | 20M / 20M | `2d-pass` |
| `plan-5d` | 5 Days Pass | KES 100 | 120 Hours | 25M / 25M | `5d-pass` |
| `plan-7d` | 7 Days Pro Pass | KES 200 | 168 Hours | 30M / 30M | `7d-pass` |
| `plan-monthly` | Monthly Unlimited | KES 700 | 720 Hours | 50M / 50M | `monthly-vip` |

---

## Directory Structure

```text
pot/
├── server.js                 # Zero-dependency Node backend (Tuma/Daraja + RouterOS)
├── config.js                 # Same-origin runtime config for the root portal
├── render.yaml               # Render Blueprint (web service + env vars)
├── .env.example              # Every supported environment variable
├── test-backend.js           # API smoke tests (no live charge)
├── index.html                # Public portal entrypoint & preview
├── login.html                # Captive portal login
├── alogin.html               # Post-authentication redirect
├── status.html               # Active session status
├── logout.html               # Logged-out confirmation
├── error.html                # Gateway error page
├── rlogin.html               # Already logged in redirect
├── style.css                 # Responsive stylesheet (320px to 4K)
├── script.js                 # Portal engine & MikroTik CHAP handler
├── md5.js                    # HTTP-CHAP encryption module
├── admin-login.html          # Operator gate
├── dashboard.html/.js/.css   # Analytics, payments & voucher creation
├── devices.html/.js/.css     # MikroTik fleet provisioning & live test
├── database.html/.js/.css    # M-Pesa transaction ledger
├── data/                     # Runtime JSON store (never web-served)
│   ├── config.json
│   ├── payments.json
│   └── devices.json
└── hotspot/                  # Clean folder for router upload
    ├── login.html
    ├── config.js             # AIRPULSE_API_BASE -> Render URL
    ├── alogin.html
    ├── status.html
    ├── logout.html
    ├── error.html
    ├── rlogin.html
    ├── style.css
    ├── script.js
    ├── md5.js
    └── README.md
```

---

## 1. Deploy the backend on Render

The backend is what talks to Tuma and decides who gets internet. It must be
reachable over HTTPS so Tuma can post payment callbacks.

1. Push this folder to a GitHub repository.
2. In Render: **New → Blueprint**, select the repo. `render.yaml` is detected.
3. Fill in the prompted secrets:

| Variable | Where to get it |
| --- | --- |
| `TUMA_EMAIL` | Email registered on `merchant.tuma.co.ke` |
| `TUMA_API_KEY` | Tuma dashboard → Developer → Generate API key (after IPRS verification) |
| `ADMIN_TOKEN` | Generate: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"` |
| `ROUTER_PULL_TOKEN` | Any long random string; the router script uses the same value |

4. Deploy. Render sets `RENDER_EXTERNAL_URL`, so the callback URL becomes
   `https://<service>.onrender.com/api/payments/callback` automatically.
   The blueprint also mounts a 1 GB persistent disk at `/var/data` (`DATA_DIR`)
   so the payment ledger and active passes survive restarts and deploys.

> **Free tier warning:** Render free instances sleep after ~15 minutes idle and
> can miss Tuma callbacks. Use the `starter` plan (already set in
> `render.yaml`) for live money.

Verify the deployment:

```bash
curl https://<service>.onrender.com/api/health
```

`provider` should be `tuma` and `tumaConfigured` should be `true`.

---

## 2. Connect Tuma (live M-Pesa)

1. Complete IPRS identity verification and add your bank/settlement account in
   the Tuma merchant dashboard.
2. Generate an API key under **Developer**.
3. Put `TUMA_EMAIL`, `TUMA_API_KEY`, `PAYMENT_PROVIDER=tuma` on Render (or in
   `.env` locally). `TUMA_ENDPOINT` defaults to `https://api.tuma.co.ke`.
4. Open the operator dashboard → **Payment API Config**, choose **Tuma**, enter
   the business email, API key and your `ADMIN_TOKEN`, then **Save** and
   **Test API Connection**.

A green test means: Tuma JWT acquired *and* the router link is reachable.

### Optional: direct Safaricom Daraja

Set `PAYMENT_PROVIDER=daraja` and fill `DARAJA_CONSUMER_KEY`,
`DARAJA_CONSUMER_SECRET`, `DARAJA_SHORTCODE`, `DARAJA_PASSKEY`. The callback is
`/api/payments/callback`; set `DARAJA_CALLBACK_TOKEN` and append
`?token=<value>` to the URL registered with Safaricom.

---

## 3. Provision the MikroTik router

> Render cannot reach `192.168.x.x` on your LAN. Use **pull mode**: the router
> downloads a RouterOS script from Render every 30 seconds and imports it.

1. Upload the `hotspot/` folder to **WinBox → Files → hotspot**.
2. Edit `hotspot/config.js` and point `AIRPULSE_API_BASE` at your Render URL:
   ```js
   window.AIRPULSE_API_BASE = 'https://<service>.onrender.com';
   ```
3. Paste the provisioning script from **Dashboard → Devices → Provisioning
   Script** into the router terminal. Replace `RENDER_HOST`, `PULL_TOKEN`
   (same as `ROUTER_PULL_TOKEN`) and `API_PASS` first.
4. Set `ROUTER_SYNC_MODE=pull` and `ROUTER_PULL_TOKEN` on Render (already the
   default in `render.yaml`).
5. Connect a phone to the hotspot Wi-Fi and open the portal. `login-by` must
   include `http-pap`, and the walled garden must allow the Render host and
   `api.tuma.co.ke` (both included in the script).

Flow after a successful payment:

1. Tuma posts to `/api/payments/callback`.
2. The backend marks the payment `Completed` and creates a lease with a voucher
   PIN equal to the hotspot username.
3. The router scheduler imports `provision.rsc`, creating the hotspot user with
   the plan's profile and `limit-uptime`.
4. The portal waits for `routerProvisioned`, then submits the MikroTik login form
   and the phone is online.

---

## 4. Run locally

```bash
copy .env.example .env      # then fill TUMA_* and ROUTER_*
node server.js              # http://localhost:3000
node test-backend.js        # API smoke tests
```

Set `GATEWAY_MODE=test` and `PAYMENT_PROVIDER=simulator` only for demos — no
money moves and no Tuma credentials are required.

---

## 5. Testing with a real phone

1. Upload the files from `hotspot/` to the router and set the API base.
2. Connect a phone to the MikroTik Wi-Fi SSID.
3. The captive portal opens automatically.
4. Choose the **KES 10 / 3 Hours** pass and enter a Safaricom number.
5. Approve the STK prompt on the phone.
6. Tuma callback → lease → router pull sync → automatic hotspot login.

If the router is not yet provisioned, the success screen explains that the pass
is still activating and offers a **Start Browsing** button.

### Troubleshooting

| Symptom | Check |
| --- | --- |
| `PAYMENT_NOT_CONFIGURED` | `TUMA_EMAIL` / `TUMA_API_KEY` missing or wrong |
| `IPRS_VERIFICATION_REQUIRED` | Finish identity verification in Tuma |
| Callback never arrives | Render service asleep, wrong `TUMA_CALLBACK_URL`, or non-HTTPS URL |
| Payment completed, no internet | Router scheduler logs, `ROUTER_PULL_TOKEN` mismatch, walled garden blocking Render |
| `DEVICE_NOT_IDENTIFIED` | The portal did not receive `?mac=$(mac)&ip=$(ip)` from the hotspot redirect |

