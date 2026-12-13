/**
 * AirPulse portal runtime configuration for the MikroTik hotspot folder.
 *
 * Set this to the public HTTPS URL of the AirPulse backend (Render):
 *   window.AIRPULSE_API_BASE = 'https://airpulse-hotspot.onrender.com';
 *
 * For a backend running on the same LAN as the router (server.js on a PC):
 *   window.AIRPULSE_API_BASE = 'http://192.168.88.10:3000';
 *
 * The router itself cannot run Node.js, so payment requests must leave the
 * router and reach this address. Remember to add the same host to the hotspot
 * walled garden (the provisioning script does this).
 */
window.AIRPULSE_API_BASE = 'https://airpulse-hotspot.onrender.com';

// Automatically submit the RouterOS login form after a successful payment.
// In pull mode the portal waits for the router to import the pass first.
window.AIRPULSE_AUTO_CONNECT = true;
