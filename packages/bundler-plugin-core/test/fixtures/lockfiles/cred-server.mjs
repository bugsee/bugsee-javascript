// A tiny private registry for the credential fixtures: `@private/priv` and one loose tarball, both requiring the
// fake token (HTTP Basic `deploy:FAKE-TOKEN-0123456789` or `Authorization: Bearer FAKE-TOKEN-0123456789`).
// node cred-server.mjs <dir holding priv-1.0.0.tgz and tb-1.0.0.tgz> [port]
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir, port = '47123'] = process.argv.slice(2);
const TOKEN = 'FAKE-TOKEN-0123456789';
const base = `http://127.0.0.1:${port}`;
const ok = (h) => h === `Bearer ${TOKEN}` || h === `Basic ${Buffer.from(`deploy:${TOKEN}`).toString('base64')}`;
const tgz = (f) => readFileSync(join(dir, f));
const packument = () => {
  const data = tgz('priv-1.0.0.tgz');
  return {
    name: '@private/priv', 'dist-tags': { latest: '1.0.0' },
    versions: { '1.0.0': { name: '@private/priv', version: '1.0.0', dist: {
      tarball: `${base}/@private/priv/-/priv-1.0.0.tgz`,
      shasum: createHash('sha1').update(data).digest('hex'),
      integrity: `sha512-${createHash('sha512').update(data).digest('base64')}` } } },
  };
};
createServer((req, res) => {
  if (!ok(req.headers.authorization)) { res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }); return res.end(); }
  const url = decodeURIComponent(req.url);
  if (url === '/@private/priv') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(packument())); }
  if (url === '/@private/priv/-/priv-1.0.0.tgz') { res.writeHead(200); return res.end(tgz('priv-1.0.0.tgz')); }
  if (url === '/tb-1.0.0.tgz') { res.writeHead(200); return res.end(tgz('tb-1.0.0.tgz')); }
  res.writeHead(404); res.end();
}).listen(Number(port), '127.0.0.1');
