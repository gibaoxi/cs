# Prisma HTTP CONNECT Proxy

This project exposes one authenticated HTTP proxy listener on `0.0.0.0:3000`.

## Supported proxy modes

- HTTP forward proxy for ordinary `http://` URLs.
- HTTP `CONNECT` tunnel for HTTPS, TLS, and other TCP-over-CONNECT client traffic.
- Basic proxy authentication using `SERVICE_USER` and `SERVICE_PASS`.
- Visiting `/`, `/index.html`, or `/status` in a browser displays the camouflage/status page.
- The status page retains the GeoIP lookup, service counters, uptime, and recent log display.

## Port

The application binds **only** to port `3000`. It intentionally ignores `PORT` and `LINK_PORT` and does not create listeners on any other port.

## Environment variables

Set these in Prisma Compute:

- `SERVICE_USER`: proxy username. Default: `gibaoxi`.
- `SERVICE_PASS`: proxy password. Default: `252624`.

Change both defaults before exposing the service publicly.

## Build and deploy

```bash
bun install --frozen-lockfile
bun run build
npx prisma deploy
```

GitHub Actions deployment is also retained.

The build creates:

```text
dist/
├── server.mjs
└── proxy.cjs
```

The Composer node adapter ships the complete `dist` directory so `server.mjs` can resolve `./proxy.cjs`.

## NekoBox

Add a manual proxy:

- Type: HTTP
- Server: the host/endpoint supplied by Prisma
- Port: `3000`
- Username: `SERVICE_USER`
- Password: `SERVICE_PASS`

Do not enter `https://` in the server hostname field.

## Platform ingress limitation

The application implements the standard HTTP `CONNECT` method. Whether the public Prisma HTTP ingress forwards `CONNECT` and keeps the tunnel bidirectional is controlled by the platform ingress, not this application. After deployment, test an HTTPS destination through NekoBox. A working camouflage page alone does not prove that `CONNECT` tunneling is supported by the public endpoint.
