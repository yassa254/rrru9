/**
 * AirPulse portal runtime configuration.
 * This file is served by the Node server, so the API is same-origin.
 * Override only if the portal is hosted separately from the payment server.
 */
window.AIRPULSE_API_BASE = window.AIRPULSE_API_BASE || '';

// Automatically submit the RouterOS login form after a successful payment.
// Set to false to require the "Start Browsing" button.
window.AIRPULSE_AUTO_CONNECT = true;
