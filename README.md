# Undrop

Calls that don't drop when the server does.

Live page: https://undrop.vercel.app

Undrop is a small voice-calling system where a live call survives the crash of
the media server carrying it.

## What it will do

- Carry two-party voice calls over WebRTC through a C++ media server.
- Notice when a media server crashes in the middle of a call.
- Move the live call to a healthy media server so the conversation continues.
- Coordinate servers with Redis and Kafka so another one can take over a call.
- Run the whole system locally with Docker.

## Status: in development

Nothing here is usable yet. This repository currently holds the project
skeleton and the landing page in `site/`.

## License

MIT. See [LICENSE](LICENSE).
