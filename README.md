# Stock Manager

Mobile-first stock manager. Open it on your phone, photograph an item (hoodie, T-shirt, …), scan its barcode or type the details in by hand, and keep track of how many you have.

This is the **base** of the system. Everything here works end to end; see the roadmap for what comes next.

## What works now

- **Take a photo** with the phone's rear camera (or pick one from the gallery). Photos are shrunk on the phone before upload.
- **Barcode scanning**: live camera scan (EAN/UPC/Code 128/QR and more), or photograph the barcode. If a photo of an item happens to show its barcode, it is filled in automatically.
- **Manual entry** for anything without a barcode: name, category/type, size, colour, SKU, quantity, notes.
- **Scan to find**: scanning a known barcode opens the item; an unknown one starts a new item with the barcode pre-filled.
- **Stock tracking**: +1 / −1 / ± any amount with an optional reason. Every change is stored in a history. Stock can't go below 0.
- Search, category filter, edit, delete.
- Installable on the home screen (PWA).

## Run it

Requires **Node 22.13+** (uses the built-in SQLite, so there is nothing to compile).

```bash
npm install
npm start          # http://localhost:3000
npm test
```

Data lives in `./data` (SQLite database + `uploads/` photos). Override with `DATA_DIR=/path`. Port with `PORT=…`. Back up that folder.

### Using it on a phone (HTTPS needed for the live camera)

Browsers only allow live camera scanning on **HTTPS** (or `localhost`). Taking a photo with the "Take photo" button works over plain HTTP, but the live barcode scanner does not (the app falls back to "photograph the barcode"). Options:

- **Quick test:** run an HTTPS tunnel to your computer, e.g. `cloudflared tunnel --url http://localhost:3000`, and open the URL it prints on your phone.
- **Real use:** deploy to any host that gives you HTTPS and a persistent disk for `DATA_DIR` (Fly.io, Railway, a small VPS behind Caddy, …).

Then use *Add to Home Screen* to install it.

## Layout

```
server.js        starts the server
src/app.js       REST API (Express) + photo upload
src/db.js        SQLite schema
public/          the phone UI (plain HTML/CSS/JS, no build step)
test/            API tests (npm test)
```

### API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/items?q=&category=` | list / search |
| POST | `/api/items` | create (multipart: fields + optional `photo`) |
| GET | `/api/items/:id` | item + stock history |
| PATCH | `/api/items/:id` | edit fields / replace photo |
| POST | `/api/items/:id/adjust` | `{ "delta": -2, "reason": "Sold" }` |
| DELETE | `/api/items/:id` | delete |
| GET | `/api/items/barcode/:code` | look up by barcode |
| GET | `/api/categories` | distinct categories |

## Not built yet (roadmap)

There is **no login yet**: anyone who can reach the server can read and change stock. Don't expose it publicly until auth is added.

1. Users and login, roles (owner / staff)
2. Variants (one hoodie → sizes × colours) and multiple locations
3. Low-stock alerts and reorder levels
4. Suppliers, purchase orders, sales/orders
5. Reports and CSV export, printable barcode/QR labels
6. Auto-identify the item type from the photo
