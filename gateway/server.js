// HTTP entry point for the Go gateway (deployed on Render, see render.yaml).
// Env: PORT (set by Render), GATEWAY_SECRET (shared with the Cloudflare Worker).
// Logs status and timing only, never Goo IDs or response bodies (autofill
// returns spectators' personal details).

import { createServer } from 'node:http';
import { createGoGateway } from './gateway.js';

const port = Number(process.env.PORT) || 10000;
const secret = process.env.GATEWAY_SECRET || '';
if (secret.length < 16) console.warn('GATEWAY_SECRET missing or short: every /go request will be refused');

const gateway = createGoGateway({ secret: secret.length >= 16 ? secret : '' });

const server = createServer(async (req, res) => {
  const started = Date.now();
  let out;
  try {
    out = await gateway.handle({ method: req.method, path: req.url, headers: req.headers });
  } catch {
    out = { status: 500, headers: { 'content-type': 'application/json' }, body: '{"error":"internal"}' };
  }
  res.writeHead(out.status, out.headers);
  res.end(out.body);
  const source = String(req.url).split('/')[2] || '-';
  if (req.url !== '/healthz') console.log(`${req.method} ${source} ${out.status} ${Date.now() - started}ms`);
});

server.listen(port, () => console.log(`go gateway on :${port}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
