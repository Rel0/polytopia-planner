# Sync between a player's own devices

The app can link two devices (Menu › Games › Sync): device A shows a QR code / link, device B opens it, and from then on
every change of that game reaches the other device within about a second.

- Everything is encrypted on the device (XSalsa20-Poly1305, `vendor/sync/nacl-fast.min.js`). The key is only in the
  QR code / link (`#sync=…`, the part after `#` never reaches a server). The room id is derived from the key by a hash,
  so the server cannot get the key from it.
- `server.py` keeps only the latest encrypted state and screenshot of each room and wakes up waiting devices (long poll).
- A room is deleted 2 days after its last change. The games stay on the devices; a device that finds its room gone
  uploads its game again (the link keeps working).
- Limits: 1 MB state, 6 MB screenshot, 2 GB in total, 60 requests / min per address (nginx). No IP address, no cookie,
  no request log.

Setup on the VPS: `sh server/sync/install.sh`. Local test: `python3 serve.py 8766` starts this service too and passes
`/api/sync/` on to it.
