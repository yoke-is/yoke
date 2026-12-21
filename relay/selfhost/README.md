# Yoke server

The same server Yoke hosts at yoke.is, packaged to run on your own machine with
[workerd](https://github.com/cloudflare/workerd), the open-source Workers runtime. No Cloudflare account
is needed. It needs Node.js 20.12 or later.

Once, in this folder: `npm install` (it fetches workerd for this machine), then
`cp yoke-server.env.example yoke-server.env && chmod 600 yoke-server.env` and fill in your Clerk
instance's settings there. Then, to run it:

```sh
node yoke-server.mjs
```

It refuses to start until the four Clerk settings are filled in, listens only on `127.0.0.1:8787`
until `YOKE_LISTEN` says otherwise, and won't listen on another address over plain HTTP: set
`YOKE_TLS_CERT` and `YOKE_TLS_KEY`, or run it behind a reverse proxy that serves HTTPS. Projects are
kept in `./data` (`YOKE_DATA`), which survives restarts; stop the server before backing it up.

Rate limits are counted in the server's memory and reset when it restarts. Limits per client address
need a proxy you trust to overwrite `CF-Connecting-IP` with the client's address (`YOKE_TRUST_PROXY=1`);
without one, all clients share one limit ten times as high. Limits per person always apply. Yoke's hosted extras
(credits, Memory, Google natural voice, preview deploys) are off on a server you run.
