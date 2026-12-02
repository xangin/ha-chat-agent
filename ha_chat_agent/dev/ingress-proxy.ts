// DEVELOPMENT ONLY. Imitates the HA Supervisor Ingress proxy on a laptop:
// forwards :8098 -> 127.0.0.1:8099 and injects the X-Remote-User-* headers.
// Run the server with HCA_TRUSTED_PEERS=127.0.0.1. Never used in the image.
import http from 'node:http';
import net from 'node:net';

const TARGET = { host: '127.0.0.1', port: Number(process.env.HCA_PORT ?? 8099) };
const LISTEN = Number(process.env.PROXY_PORT ?? 8098);
const USER = { id: process.env.DEV_USER_ID ?? 'devuser0001', name: 'dev', display: 'Dev User' };

function inject(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const h: http.OutgoingHttpHeaders = { ...headers };
  for (const k of Object.keys(h)) if (k.startsWith('x-remote-user-')) delete h[k]; // like the Supervisor
  h['x-remote-user-id'] = USER.id;
  h['x-remote-user-name'] = USER.name;
  h['x-remote-user-display-name'] = USER.display;
  return h;
}

const server = http.createServer((req, res) => {
  const up = http.request({ ...TARGET, method: req.method, path: req.url, headers: inject(req.headers) }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on('error', () => {
    res.writeHead(502);
    res.end('upstream unavailable');
  });
  req.pipe(up);
});

server.on('upgrade', (req, socket, head) => {
  const up = net.connect(TARGET.port, TARGET.host, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [k, v] of Object.entries(inject(req.headers))) if (v !== undefined) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});

server.listen(LISTEN, '127.0.0.1', () => console.log(`dev ingress proxy on http://127.0.0.1:${LISTEN} -> ${TARGET.host}:${TARGET.port}`));
