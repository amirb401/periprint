// Tiny static HTTPS server for testing on a phone over the LAN.
// Web Bluetooth needs a secure context; HTTPS (even self-signed) qualifies once
// you accept the certificate warning on the device.
//   node serve-https.mjs        -> https://<lan-ip>:8443
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { extname, normalize, join } from 'node:path';

const ROOT = process.cwd();
const PORT = 8443;
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.ico': 'image/x-icon', '.map': 'application/json',
};

const [key, cert] = await Promise.all([
  readFile(join(ROOT, '.devcert/key.pem')),
  readFile(join(ROOT, '.devcert/cert.pem')),
]);

https.createServer({ key, cert }, async (req, res) => {
  try {
    let urlPath = decodeURIComponent(new URL(req.url, 'https://x').pathname);
    if (urlPath === '/' || urlPath.endsWith('/')) urlPath += 'index.html';
    // prevent path traversal
    const filePath = normalize(join(ROOT, urlPath));
    if (!filePath.startsWith(ROOT)) { res.writeHead(403).end('Forbidden'); return; }
    const body = await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store', // always fresh during testing
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  }
}).listen(PORT, '0.0.0.0', () => {
  console.log(`Serving ${ROOT}`);
  console.log(`  https://10.100.102.9:${PORT}   (phone, same Wi-Fi)`);
  console.log(`  https://localhost:${PORT}      (this PC)`);
});
