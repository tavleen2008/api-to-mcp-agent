import http from 'node:http';
import net from 'node:net';

const PORT = Number(process.env.PROXY_PORT || 3128);
const allowedHosts = new Set(
  (process.env.ALLOWED_HOST || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);

function isAllowed(hostname) {
  if (!hostname) return false;
  return allowedHosts.has(hostname.toLowerCase());
}

const server = http.createServer((req, res) => {
  try {
    const target = new URL(req.url || '');
    if (!isAllowed(target.hostname)) {
      console.error(`[egress-proxy] BLOCKED HTTP ${req.method} ${target.hostname}`);
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`Forbidden: ${target.hostname} is not in ALLOWED_HOST\n`);
      return;
    }

    const proxyReq = http.request(
      target,
      { method: req.method, headers: req.headers },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Bad Gateway: ${err.message}\n`);
    });
    req.pipe(proxyReq);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end(`Bad Request: ${err.message}\n`);
  }
});

server.on('connect', (req, clientSocket, head) => {
  const [host, portStr] = (req.url || '').split(':');
  const port = Number(portStr) || 443;

  if (!isAllowed(host)) {
    console.error(`[egress-proxy] BLOCKED CONNECT ${host}:${port}`);
    clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const upstream = net.connect(port, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  upstream.on('error', (err) => {
    console.error(`[egress-proxy] CONNECT error to ${host}:${port}: ${err.message}`);
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    clientSocket.destroy();
  });

  clientSocket.on('error', () => upstream.destroy());
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `[egress-proxy] Listening on :${PORT} | ALLOWED_HOST=${[...allowedHosts].join(',') || '(none)'}`
  );
});

