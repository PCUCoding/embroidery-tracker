# Embroidery Tracker

Phone app for tracking how long each order has been at the embroidery vendor.

**Flow:** To drop off → At embroidery → Pick up → To ship → Shipped.
Everyone on the team sees the same live list (it refreshes every few seconds).

## Install on a phone

Open the app's web address in Chrome (Android) or Safari (iPhone), then:

- **Android / Chrome:** menu (⋮) → **Install app** (or **Add to Home screen**).
- **iPhone / Safari:** Share → **Add to Home Screen**.

The first time it opens, enter the **team code** and pick your role. The camera button reads the
**SH number printed on the picking slip** (it also reads barcodes).

## How it's built

- `index.html`, `manifest.webmanifest`, `sw.js`, icons: the app (plain HTML/JS, hosted on GitHub Pages).
- `config.js`: the address of the server that holds the shared order list.
- `worker/`: the server, a small Cloudflare Worker + D1 database. It checks a **team code** on every request.
  The code is stored as a Worker secret named `TEAM_CODE` and is not in this repository.
  - `worker/schema.sql`: the one table it uses.
  - `worker/test.mjs`: tests (`node worker/test.mjs`, Node 22+).

## Deploying the server yourself

1. `wrangler d1 create embroidery-tracker`, then put the id in `worker/wrangler.toml`.
2. `wrangler d1 execute embroidery-tracker --remote --file worker/schema.sql`
3. `cd worker && wrangler deploy`
4. `wrangler secret put TEAM_CODE`
5. Put the Worker's address in `config.js`.

## Customer names from Sage 300

The Customer and PO on each order are the shipment's bill-to name and PO number (`OESHIH.BILNAME`, `PONUMBER`) from Sage. Sage runs on the
office server, which the app can't reach, so `sage-sync/sage-sync.ps1` runs on an always-on office
computer every 5 minutes and posts new or changed names to `/api/sage-sync`, using the read-only
`AccessRO` login. The server checks the `SYNC_KEY` secret. Setup steps are at the top of the script.
If Sage has no name for an SH number, the Customer can be typed in the app instead.
