# Looking at a call's packets

> There are three media servers. This guide watches `media-1`, which carries
> the first call on an idle system, on its UDP port 40001. For `media-2` or
> `media-3`, use `undrop-media-2-1` with port 40002, or `undrop-media-3-1`
> with port 40003.

This shows how to record the packets of one call and what to look for.
Everything described here was seen in a real capture of this project on
Windows 11 with Docker Desktop, on 24 December 2026. Addresses and port
numbers will be different on your machine.

## Why not just capture on a network card

The browser and the media server are on the same computer. The audio goes
from the browser to `127.0.0.1:40001`, into Docker's virtual network, and to
the container. It never touches the Wi-Fi or Ethernet card, so a normal
Wireshark capture on that card shows nothing.

The method below records from inside the media server's own network instead.
It was tested. Capturing on Windows itself with the Npcap loopback adapter
may also work, but that was not tested here.

## Step 1: record

Start the system (`docker compose up --build`). Then, in PowerShell, in any
folder where you want the capture file:

```
docker run --rm --net container:undrop-media-1-1 -v "${PWD}:/out" alpine:3.22 sh -c "apk add -q tcpdump && timeout 45 tcpdump -ni eth0 -w /out/call.pcap udp port 40001"
```

What this does:

- `--net container:undrop-media-1-1` starts a small helper container
  that shares the media server's network. It sees every packet the media
  server sends and receives.
- `tcpdump ... udp port 40001` records only the media port.
- `timeout 45` stops after 45 seconds and leaves `call.pcap` in your folder.

While it runs, open `http://localhost:8080` in two tabs, join the same room
in both, talk for a while, press Mute for a few seconds, then leave.

## Step 2: open the file

Open `call.pcap` in Wireshark. Three kinds of packet are recognised at once:
STUN, DTLS and RTCP. The audio packets are shown only as "UDP", because
Wireshark cannot know that they are RTP.

To see them as RTP: right-click one of the UDP packets, choose
**Decode As...**, and set the port 40001 to **RTP**.

Useful display filters:

| Filter | Shows |
|---|---|
| `stun` | The ICE connectivity checks |
| `dtls` | The key exchange |
| `rtp` | The audio packets (after Decode As) |
| `rtcp` | The report packets |
| `rtp.ssrc == 0x1234abcd` | One audio stream only |

## Step 3: what you should see, in order

### 1. STUN binding requests (ICE)

```
172.18.0.1 -> 172.18.0.2   STUN  Binding Request user: FUHh:K77Q
172.18.0.2 -> 172.18.0.1   STUN  Binding Success Response XOR-MAPPED-ADDRESS: 172.18.0.1:57992
172.18.0.2 -> 172.18.0.1   STUN  Binding Request user: K77Q:FUHh
172.18.0.1 -> 172.18.0.2   STUN  Binding Success Response XOR-MAPPED-ADDRESS: 127.0.0.1:40001
```

- `172.18.0.2` is the media server's container. `172.18.0.1` is Docker's
  gateway: it is how packets that the browser sent to `127.0.0.1:40001`
  appear inside the container.
- `user: FUHh:K77Q` is the two ICE usernames from the SDP, joined. The media
  server uses this to know which call a packet on the shared port belongs to.
- Each side asks "can you hear me?" and the other answers. The answer
  contains the address the question came from.
- These requests repeat every few seconds for the whole call. That is how
  each side knows the other is still there.

### 2. The DTLS handshake

```
172.18.0.1 -> 172.18.0.2   DTLSv1.2  Client Hello
172.18.0.2 -> 172.18.0.1   DTLSv1.2  Server Hello, Certificate, Server Key Exchange, Certificate Request, Server Hello Done
172.18.0.1 -> 172.18.0.2   DTLSv1.2  Certificate, Client Key Exchange, Certificate Verify, Change Cipher Spec, Encrypted Handshake Message
172.18.0.2 -> 172.18.0.1   DTLSv1.2  Change Cipher Spec, Encrypted Handshake Message
```

- The browser is the DTLS client and the media server is the DTLS server.
  The answer SDP says so with `a=setup:active`.
- The Client Hello is larger than one packet, so it arrives in two pieces.
- Open the Server Hello and look for the extension `use_srtp`. In the capture
  it named the profile `SRTP_AEAD_AES_256_GCM`. This is the moment the two
  sides agree how the audio will be encrypted.
- In the capture, the whole handshake was finished 54 milliseconds after the
  first STUN packet. That is one measurement on one machine with nothing else
  going on, not a general result.

### 3. SRTP: the audio

After Decode As RTP:

```
192.168.x.x -> 172.18.0.2    RTP  PT=DynamicRTP-Type-111, SSRC=0xA301108A, Seq=21100, Time=957755609
172.18.0.2  -> 192.168.x.x   RTP  PT=DynamicRTP-Type-111, SSRC=0x04EA3E79, Seq=21100, Time=957755609
```

These two lines are one audio packet arriving from one tab and leaving to
the other, 0.3 milliseconds later. Things to check:

- **PT=111** is Opus, as agreed in the SDP.
- **The SSRC changed.** `0xA301108A` was chosen by the sending browser.
  `0x04EA3E79` is the number the media server promised the receiving browser
  in its SDP offer (`a=ssrc:` line, written there in decimal). This is
  `RtpRewriter` at work.
- **Seq goes up by 1** and **Time goes up by 960** from packet to packet. 960
  ticks of a 48000 Hz clock is 20 milliseconds.
- **One packet every 20 ms** in each direction.
- **Size.** In the capture an audio packet was 151 bytes on the wire while
  the tone was playing and 73 bytes while the tab was muted. A muted tab keeps
  sending packets. They only get smaller.
- **The address changes after the first packets.** The first few audio
  packets come from `172.18.0.1` (through the published port). Then they come
  from your PC's own network address. ICE found a second working path and
  moved to it. `docs/EXPLAIN.md` explains why.

### 4. SRTCP: the reports

```
192.168.x.x -> 172.18.0.2    RTCP  Sender Report
172.18.0.2  -> 192.168.x.x   RTCP  Receiver Report      (0.3 ms later)
192.168.x.x -> 172.18.0.2    RTCP  Receiver Report
```

- The browser sends a Sender Report every few seconds. The media server
  answers each one with a Receiver Report straight away.
- The browser also sends Receiver Reports about the audio it receives.
- No Sender Report ever goes from the media server to a browser. The media
  server does not forward them. This is a known limit, written down in
  `docs/DECISIONS.md`.

## What you can read and what you cannot

| You can read | Why |
|---|---|
| IP addresses and ports | They are needed to deliver the packet |
| STUN messages, with the ICE usernames | STUN is signed but not encrypted |
| The DTLS handshake: certificates, the chosen cipher, the SRTP profile | A handshake has to start in the open |
| The RTP header: payload type, sequence number, timestamp, SSRC | SRTP leaves the header readable |
| Packet sizes and timing | Nothing hides those |

| You cannot read | Why |
|---|---|
| The audio itself | The RTP payload is encrypted with keys from the DTLS handshake |
| The numbers inside RTCP reports | SRTCP encrypts everything after the first 8 bytes |
| The keys | They are never sent. Both sides compute them |

Wireshark still shows fields such as "packet count" inside an RTCP report.
Those bytes are encrypted, so the values it shows are meaningless. In the
capture Wireshark even marked one RTCP packet as malformed for this reason.

A point worth understanding: someone who can see these packets cannot hear
the call, but can tell that a call is happening, how long it lasts, and from
the packet sizes even when a person is muted.
