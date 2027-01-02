# Run your own Yoke server

Yoke's server is open source, like the app. yoke.is runs it for you, paid for with credits. You can also
run it yourself, on a machine you control, with no Cloudflare account. This page covers how.

You don't need any server to use Yoke alone. Local projects, your own agents, the Board and chat all run
on your Mac. A server is for sharing a project with other people and for signing in.

## What you need

- A machine that people can reach over HTTPS, such as a small Linux VM or a Mac. It needs Node.js 20.12 or later.
- A domain name for it, such as `yoke.example.com`, with a TLS certificate. Let's Encrypt works.
- Your own [Clerk](https://clerk.com) instance for sign-in. Clerk's free plan is enough to start.

## Install

Each [release](https://github.com/yoke-is/yoke/releases) carries the server as
`yoke-server-<version>.tar.gz`, with its SHA-256 in `yoke-server-<version>.tar.gz.sha256`. GitHub
builds both from the release's tag a few minutes after the release is published. A release whose
page doesn't list them is older than this download: take a newer one, or build it yourself as below.
Put the release's number, without the `v`, in the first line, then download both and check the tarball:

```sh
VERSION=1.2.3
curl -fLO "https://github.com/yoke-is/yoke/releases/download/v$VERSION/yoke-server-$VERSION.tar.gz"
curl -fLO "https://github.com/yoke-is/yoke/releases/download/v$VERSION/yoke-server-$VERSION.tar.gz.sha256"
shasum -a 256 -c "yoke-server-$VERSION.tar.gz.sha256"
```

The last line prints the tarball's name and `OK`. The checksum shows that the download arrived
whole and matches what the release lists. It doesn't show who built it: both files come from the
same release page.

To build the tarball yourself instead, from a checkout of this repository: install Rust with the
`wasm32-unknown-unknown` target, run `npm ci` once in `relay/`, then `npm run package:selfhost`. It
writes `relay/dist-selfhost/yoke-server-<version>.tar.gz`.

Unpack it on the server, install its one dependency (workerd, the open-source Workers runtime), and
copy the example settings:

```sh
tar -xzf yoke-server-*.tar.gz && cd yoke-server
npm install
cp yoke-server.env.example yoke-server.env && chmod 600 yoke-server.env
```

Fill in `yoke-server.env` (next section), then start it:

```sh
node yoke-server.mjs
```

It runs in the foreground. To keep it running, start it from systemd, launchd or another supervisor.
`node yoke-server.mjs --print-config` shows the workerd config it would run, without starting anything.

The server refuses to start, with a message naming the fix, when:

- a sign-in setting is missing;
- `yoke-server.env` can be read by other users on the machine;
- it would listen on an address other machines can reach over plain HTTP.

## Sign-in

Your server signs people in with your own Clerk instance, not Yoke's. In the Clerk dashboard:

1. Create an application, and turn on **Organizations**. Yoke shares a project within an organization.
2. Under **OAuth applications**, add one for the Yoke app. Make it public, with PKCE required, and make
   `http://127.0.0.1/callback` its only redirect URL. Its client id is your `CLERK_AUDIENCE`.
3. From **API keys**, copy the Frontend API URL, the secret key and the publishable key.

Then set these in `yoke-server.env`:

| Setting | What it is |
|---|---|
| `CLERK_ISSUER` | The Frontend API URL, `https://...` |
| `CLERK_AUDIENCE` | The OAuth application's client id |
| `CLERK_SECRET_KEY` | The secret key, `sk_...`. Keep it in this file only. |
| `CLERK_PUBLISHABLE_KEY` | The publishable key, `pk_...`, for the sign-in page |

## The public address and HTTPS

Sign-in tokens go with every request, so anyone reaching the server from another machine must use
HTTPS. The server listens on `127.0.0.1:8787` until you change `YOKE_LISTEN`, and it won't listen
anywhere else over plain HTTP. Choose one of these setups:

- **A reverse proxy (recommended).** Run Caddy, nginx or similar on the same machine. Have it serve your
  domain over HTTPS and forward to `127.0.0.1:8787`. Set `YOKE_TRUST_PROXY=1`, and have the proxy
  *overwrite* `CF-Connecting-IP` with the client's address and `X-Forwarded-Proto` with `https`, never
  pass through what a client sent. The server's rate limits per address count what that header says.
  Have it pass on the client's `Host` too: once `NODE_SERVER_ORIGIN` is set (below), a request for any
  other host gets 421. Caddy does this by default; nginx doesn't, so add `proxy_set_header Host $host;`
  there. With Caddy:

  ```
  yoke.example.com {
    reverse_proxy 127.0.0.1:8787 {
      header_up CF-Connecting-IP {remote_host}
      header_up X-Forwarded-Proto {scheme}
    }
  }
  ```

- **HTTPS from the server itself.** Set `YOKE_TLS_CERT` and `YOKE_TLS_KEY` to your certificate chain and
  private key (PEM files), and `YOKE_LISTEN` to the address to serve, such as `0.0.0.0:443`. Restart
  the server when the certificate is renewed.

Also set `NODE_SERVER_ORIGIN` to your public address, such as `https://yoke.example.com`. Paired Macs
sign their connections to that address, and with it set the server answers a request for any other
address with 421. Behind a proxy, have it pass the client's `Host` on, as Caddy does by default. A
check from the machine itself must name that address too: `curl http://127.0.0.1:8787/api/health`
gets 421, while `curl -H 'Host: yoke.example.com' http://127.0.0.1:8787/api/health` is answered.

## Where projects are kept, and backups

Everything the server keeps is in one folder: `./data` next to `yoke-server.mjs`, or the folder
`YOKE_DATA` names. It holds the rooms, each shared project's log, the mailboxes and the paired Macs, as
SQLite files. That includes projects moved to the server, in plain text. It also holds
`signup-mailbox.key`, which the server makes the first time it starts unless `SIGNUP_MAILBOX_KEY` is
set: it names the records of which email mailboxes already had their sign-up credits, and with a new
key those records are forgotten. Keep the folder readable only by the user that runs the server. The
server warns at start when others can read it.

To back up, stop the server, copy the folder, and start the server again. To restore, stop the
server, put the copy back in place, and start it.

Rate-limit counts are kept in memory and start over when the server restarts.

## Point the Yoke app at your server

There is no Settings choice for this yet. Do this on each Mac that uses your server, the Owner's and
every invited person's alike.

Before you switch servers, in either direction:

- In Settings, under Shared projects, use Stop sharing on each project you host that you want to share
  on the new server or take off the old one. Include projects where you only shared a link to an item,
  such as a task. This disconnects everyone in the project and ends its links.
- Sign out of Yoke.

Then:

1. Tell Yoke your Clerk instance and your server's address. In Terminal, with your own values:

   ```sh
   launchctl setenv YOKE_CLERK_ISSUER https://your-instance.clerk.accounts.dev
   launchctl setenv YOKE_CLERK_CLIENT_ID your-oauth-client-id
   launchctl setenv YOKE_RELAY https://yoke.example.com
   ```

   The first two are your server's `CLERK_ISSUER` and `CLERK_AUDIENCE`. Set both: with only one,
   Yoke won't sign in. All three last until you log out or restart the Mac. To keep them, run them
   from a login item.

   After a restart without a login item, set them again, quit Yoke, open it and sign in, then end your
   old session in your Clerk dashboard.

2. Quit Yoke and open it again, then sign in.

New shares, sign-in and invites then go to your server. An invited person's Yoke goes only to Yoke's
own servers or the one it is set to, so everyone you invite needs the same three settings.

A project you don't stop sharing stays on the old server, with its links. While this Mac uses another
server, one you host keeps working here but stops syncing with the people in it, and one you joined can't
be used here.

To go back to yoke.is, stop sharing and sign out as above, remove the login item if you made one, run
`launchctl unsetenv` for each of the three names, quit Yoke, open it and sign in.

## What works differently on your own server

Some of what yoke.is offers depends on accounts only Yoke holds. On your own server:

| Feature | On your server | What the app shows |
|---|---|---|
| Credits | Each person who signs in starts with the 100 credits every new account gets. Your server can't add more. | Their balance as usual. Read-aloud stops once their credits run out. |
| Memory | Yoke's server can't hand out Memory keys. | Memory uses a Sparkle key that person saved in an earlier version. Without one, it says "Memory is paused. Check your credits and try again shortly." |
| Email invites | Off, unless you set `RESEND_API_KEY` to your own [Resend](https://resend.com) key and `INVITE_FROM` to a sender on a domain verified there. The owner of the invited address is let in without Admit only once `CLERK_DOMAIN_ISSUERS` (below) is set; until then everyone waits for it. | With no key, Email invite says it couldn't email the invite and offers Copy invite link, which the Owner sends. |
| Sharing with an email domain | Off, unless you set `CLERK_DOMAIN_ISSUERS` to your `CLERK_ISSUER`, once that is a production Clerk instance. | The Share dialog says "Sharing with a domain isn't set up on this server. Invite people by email instead." |
| Preview deploys | Off. They publish to Yoke's Cloudflare account. | Deploy preview says "Deploys are open to invited people only for now." |
| Google natural voice | Off. It uses Yoke's Google account. | Read-aloud uses the Mac's own voice, as when the option is off. |
| Video calls | Off, unless you run a [call server](#video-calls). No version of the app has a Call button yet. | No Call button. |
| Push to an iPhone | Off, unless you set `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC` and `APNS_KEY` for an iOS app you build and sign yourself. | Nothing is pushed. |

Everything else works as it does on yoke.is: rooms and sharing, the project server, paired Macs, shared
item links and the web join page. The server serves the join page itself, so invite links are on your
address.

## Video calls

Yoke's server doesn't carry a call's sound and picture. It decides who may be in a call, and a
[LiveKit](https://github.com/livekit/livekit) server that you run carries it. The Yoke app has no Call
button yet, so there is nothing to gain by setting this up today.

1. Run LiveKit 1.14 or later, at a public address that serves `wss://`. Your Yoke server has to reach that
   address too: it won't connect to a private one.
2. In LiveKit's config, turn off making rooms for whoever joins one:

   ```yaml
   room:
     auto_create: false
   ```

   This is required. When someone is removed from a project, Yoke deletes the call's room and moves
   everyone else to a new one, so the removed person's pass opens nothing. With automatic rooms on, that
   pass would open the old room again. Yoke checks before it offers calls. If the setting is still on, calls
   stay off and the server's log says why.
3. In `yoke-server.env`, set `LIVEKIT_URL` to the address (`wss://calls.example.com`), and
   `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` to a key and secret from LiveKit's `keys`. Then restart the
   server. Calls are off unless all three are set.

As a second safeguard, LiveKit 1.14 can also cancel passes, with its `token_revocation` setting. Yoke doesn't
rely on it.

The call server sees each person's network address, when they joined and for how long, under a random name
that is new for each call. It never sees a Yoke account's id or name, or the key a call is encrypted with. In a
project kept on your Yoke server, that server makes the key, so whoever runs both servers could open a call.

Some things take a while to reach a call:

- Removing someone in Yoke moves the call at once. Someone who is out of the team, or whose account is gone
  from Clerk, is noticed after about 5 to 6 minutes, and not while Clerk is down.
- A pass lets someone in for about 3 minutes: the 2 it is made for, and 60 seconds more that LiveKit allows.
  Whoever holds it can use it again in that time, until the call moves to a new room.
- Signing out, or a sign-in that runs out, doesn't end a call someone is already in.
- If LiveKit can't delete a call's old room, that room stays open to old passes until it can. Yoke keeps
  trying, and it is gone up to 5 minutes after LiveKit recovers.

Before you change or blank `LIVEKIT_URL`, `LIVEKIT_API_KEY` or `LIVEKIT_API_SECRET`, end any calls that are on.
While one is blank Yoke can't delete a room, so someone you remove can stay in the call. It deletes the room up to
5 minutes after all three are set again. It can never delete a room on a server it no longer uses.

## Updating

Download and check the new release's tarball, or build it, as in Install, unpack it over the old folder (your `yoke-server.env` and `data/` stay), run
`npm install` again, and restart the server. Back up `data/` first.
