# Putting Undrop on one public machine

This is a plan. **It has not been carried out on a real machine.** What was
checked on a developer's computer is listed at the end. Everything else is
marked as not verified.

The goal: the page at `https://undrop.vercel.app` talks to a real Undrop
system, so that anyone can join a call from two devices, crash a media
server and watch the call go on.

## What it needs

One small Linux machine with:

- a public IPv4 address,
- TCP ports 80 and 443 open (the page, the WebSocket, and the certificate),
- UDP ports 40001, 40002 and 40003 open (the audio),
- about 1 GB of memory. All eight containers together use far less, but
  building the images needs more for a short time.

## What it costs

The software costs nothing: Docker, Caddy, the certificate from Let's
Encrypt and the `sslip.io` name are all free. The only thing that can cost
money is the machine.

Many "free hosting" offers do not fit, because they only pass web traffic
on to a container. Undrop also needs three UDP ports of its own for the
audio. It needs a real virtual machine with a public address. Some cloud
providers have a free tier with such a machine. Their terms change, so
read them before signing up. None was tried for this project.

## What it adds to the system

```
browser  --https, wss-->  Caddy (80, 443)  -->  web (nginx)  -->  signaling, coordinator
browser  --audio over UDP 40001 to 40003-->  media-1, media-2, media-3
```

- **TLS.** A page served over https may only open `wss://` WebSockets.
  [Caddy](https://caddyserver.com) sits in front, gets a free certificate
  from Let's Encrypt by itself, and renews it. See `deploy/Caddyfile`.
- **The audio ports** are published on all addresses instead of only on
  `127.0.0.1`, and the media servers tell browsers the machine's public
  address (`ADVERTISED_IPS`). Audio does not pass through Caddy. WebRTC
  encrypts it by itself.
- **Limits**, so that a stranger cannot use the machine up. They are in
  `deploy/public.env.example`:

  | Setting | Value | What it stops |
  |---|---|---|
  | `MAX_ROOMS` | 4 | More than four calls at once. A fifth room is refused with a message. |
  | `MAX_CALL_SECONDS` | 300 | A call that never ends. After five minutes both people are told and the call is closed. |
  | `MAX_CLIENTS` | 24 | More than 24 browser tabs connected to signaling at once. |
  | `ALLOWED_ORIGINS` | the two pages | Other websites using this machine through their visitors' browsers. |
  | built in | 64 KB | Oversized messages to signaling. |
  | built in | 60 seconds | A connection to signaling that never joins a room. |
  | built in | 2 and 12 seconds | The crash button: one crash every two seconds, and none of a media server that started less than twelve seconds ago. |

  These are limits against waste, not a security system. A program that is
  not a browser can pretend to be any page, and someone determined can
  keep the four call slots busy. For a demonstration that is acceptable.
  There are no user accounts and nothing is stored.

## Steps

Replace `203.0.113.7` with the machine's public address everywhere.

1. **Get a machine.** Any provider works. Use an Ubuntu 24.04 image on an
   x86-64 machine. Note its public IPv4 address.

2. **Open the ports** in the provider's firewall (often called a security
   list or security group): TCP 80, TCP 443 and UDP 40001 to 40003, from
   anywhere. Leave TCP 22 open for yourself.

3. **Log in and install Docker.**

   ```
   ssh ubuntu@203.0.113.7
   sudo apt-get update
   sudo apt-get install -y docker.io docker-compose-v2 git
   ```

4. **Give the build some room.** On a machine with 1 GB of memory, add
   swap first:

   ```
   sudo fallocate -l 2G /swapfile
   sudo chmod 600 /swapfile
   sudo mkswap /swapfile
   sudo swapon /swapfile
   ```

5. **Get the code and write the settings.**

   ```
   git clone https://github.com/gativarshney/undrop.git
   cd undrop
   cp deploy/public.env.example deploy/public.env
   nano deploy/public.env
   ```

   Fill in two lines:

   ```
   ADVERTISED_IPS=203.0.113.7
   PUBLIC_HOST=203-0-113-7.sslip.io
   ```

   `sslip.io` is a free service that needs no account: any name of the
   form `203-0-113-7.sslip.io` points to the address written in it. A
   domain of your own works the same way.

6. **Start it.**

   ```
   sudo docker compose --env-file deploy/public.env -f docker-compose.yml -f deploy/docker-compose.public.yml up -d --build --wait
   ```

   The first start builds the C++ media server, which takes a while on a
   small machine. Not measured.

7. **Check it.**

   ```
   curl https://203-0-113-7.sslip.io/api/state
   ```

   It should answer with three media servers, all `"up":true`, and the
   limits. Then open `https://203-0-113-7.sslip.io/` in a browser. The page
   must say "Live" above the drawing.

8. **Point the public page at it.** On your own computer, in
   `site/static/config.js`:

   ```
   window.UNDROP_BACKEND = "wss://203-0-113-7.sslip.io/ws";
   ```

   Commit and push. The site rebuilds by itself, and from then on it shows
   the real controls instead of the simulation.

9. **Try a real call** from two different devices on two different
   networks, for example a laptop on Wi-Fi and a phone on mobile data. Then
   press the crash button.

To stop everything: the command of step 6 with `down` instead of
`up -d --build --wait`. To take the public page back to the simulation:
set `UNDROP_BACKEND` to `""` again and push.

## If something does not work

- **The certificate does not arrive.** Caddy needs ports 80 and 443
  reachable from the internet and the name pointing to this machine. Look
  at `sudo docker compose logs caddy`. Let's Encrypt also limits how many
  certificates it gives out per week under one shared name. If the log
  says so for `sslip.io`, use another free name service or a domain of
  your own, and put that name in `PUBLIC_HOST`.
- **The page joins but stays on "Connecting".** The audio ports are not
  reachable. Check the provider's firewall for UDP 40001 to 40003, and
  check that `ADVERTISED_IPS` is the public address. Some images also have
  a firewall on the machine itself. Docker normally opens its published
  ports there by itself.
- **It works on Wi-Fi but not on some company or campus network.** That
  network blocks UDP to unusual ports. Undrop has no fallback for that
  (no TURN server).

## What was checked, and what was not

Checked on a developer's computer:

- The limits of the coordinator: unit tests in
  `coordinator/src/coordinator.test.ts`.
- The two compose files start together with Caddy in front, with
  `PUBLIC_HOST=localhost`, where Caddy uses a certificate it signs itself,
  and with small limits (1 call, 20 seconds, 3 connections). Through
  Caddy, once, by hand:
  - the page loads over https and says "Live",
  - `/api/state` answers with the limits and the cross-origin header,
  - a WebSocket from an allowed page is accepted, one from another page
    is refused with 403,
  - two browser tabs hold a call with a standby, and audio arrives,
  - a second room is refused while the first is running,
  - the call is ended after 20 seconds and both pages say why,
  - a fourth connection is refused,
  - a connection that never joins a room is closed after 60 seconds.
- These checks were done by hand. They are not part of the automated
  tests.

Not verified:

- Anything on a real machine with a real address: the certificate from
  Let's Encrypt, the provider's firewall, audio across the internet, and
  how the machine's own firewall treats Docker's ports.
- The public page on its own address using this backend from end to end.
  Only the header that allows it was checked.
- Whether 1 GB of memory with swap is enough to build, and how long it
  takes.
- Callers behind strict firewalls.
- How the measured silences change with real network delay.
