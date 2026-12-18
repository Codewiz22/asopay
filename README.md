# AsoPay

**Collect aso-ebi money without the wahala.**

Zura Hackathon (Beta Edition) · Fintech and payments track

![AsoPay](public/og.png)

## The problem

At a Nigerian wedding, birthday or burial, the celebrant's family picks one fabric, the *aso-ebi*, and friends buy it so everyone wears the same colours. Someone has to collect that money. Today that person:

- shares one bank account number in five WhatsApp groups
- gets hundreds of transfer screenshots, many with no name in the narration
- keeps a notebook or spreadsheet of who paid, who paid half, and who only promised
- hands out fabric from a shop or a car boot, and argues with people who say "I already collected"
- can't tell the vendor how many yards to buy until the last minute

Money gets lost, friendships get tested, and the organiser loses weeks to it.

## What AsoPay does

The organiser makes one link in about two minutes. Guests open it, pick a package, pay and get a ticket with a pickup code.

**For guests** (`/e/<event>`)
- See the fabric, the packages and prices, and the payment deadline
- Pick quantities (for example, Fabric + Gele ×1 and Cap ×2), and choose pickup or doorstep delivery
- Pay in full, in 2 or 3 parts before the deadline, or **any amount they choose** (₦500 up to what they owe), then pay the rest from their ticket
- Pay online with Paystack, or by bank transfer: copy the account number, upload the screenshot, tap "I have sent it"
- Get a ticket page with a QR code and a 6-letter pickup code. The code stays hidden until they have paid in full
- Save the ticket to their own WhatsApp so they never lose it

**For the organiser** (`/a/<event>`)
- Log in with their WhatsApp number and a password, on any phone. One login holds all their events
- Money collected against money ordered, and a forecast to the deadline
- Transfers to confirm: see the screenshot, then confirm or reject in one tap
- Instalments: part-paid guests and late parts are flagged, with a WhatsApp reminder that already contains the amount due and their personal ticket link
- Record cash payments and part payments
- **Pickup mode:** scan the guest's QR code with the phone camera (or type the code) and tap "Hand over fabric". AsoPay refuses to hand over twice, and refuses to hand over to someone who hasn't paid in full
- "Tell your vendor": how many of each package were paid for and the total yards to buy, ready to copy into a message
- Close orders, change the deadline and pickup details, export everything to CSV

## Try it

A demo wedding with 38 guests is built in. Some guests have paid, some owe, some are waiting for confirmation.

Live at **https://asopayapp.vercel.app**

- Guest page: `/e/tola-and-dami`
- Organiser dashboard: `/a/tola-and-dami`, log in with the demo account: number `0803 000 0000`, password `demo2026`

Anything is fine to try in the demo, and "Reset demo" puts it back.

## How it works

```
Guest  ──► /e/<event>  ──► POST /api/events/:slug/orders ──► Paystack checkout
                                                               │
                         /o/<event>/<id>  ◄── verify + webhook ┘
                         (ticket + QR, unlocks when paid)

Organiser ─► /a/<event>  ─► confirm transfers · record cash · scan QR · hand over
```

- **Server:** a single Node.js file (`server.js`) with no dependencies. Node 20 or newer.
- **Payments:** Paystack Transactions API. Checkout is created on the server, verified on return, and also confirmed by the Paystack webhook (HMAC SHA512 signature checked). If no Paystack key is set, AsoPay runs in a clearly labelled demo mode where no money moves.
- **Prices are never trusted from the browser.** The server works out every total from the event's packages.
- **Order status comes from the payments.** An order is unpaid, part paid, checking (a transfer screenshot is waiting) or paid. Collection is recorded separately and can only happen once, after full payment.
- **Organiser access:** a random key per event, shown once when the event is made. Only its SHA-256 hash is stored, and it is compared in constant time. Organiser accounts (WhatsApp number + password) hold those keys; passwords are hashed with scrypt and logins are rate limited per IP and per number.
- **Instalments and custom amounts:** the server builds each plan (part 1 today, the last part on the deadline) and checks every custom amount against the balance. Part payments only work when the organiser has instalments switched on.
- **Guest tickets** use a separate random token in the link, so one guest can't open another guest's ticket.
- **Storage:** one JSON file per event, written atomically, with a lock per event so two payments can't overwrite each other.
- **Other protections:** rate limits, same-origin checks on every write, image type checks on uploads, and no path traversal in static files.
- **Front end:** plain HTML, CSS and JavaScript modules. Each event is themed in its own colours. If the organiser doesn't upload a fabric photo, AsoPay draws an original ankara-style print from the event's colours.
- **Link previews:** guest links shared on WhatsApp or X show the event name, starting price and fabric.

## Run it locally

```bash
node server.js
# open http://localhost:5330
```

Optional settings, in the environment or a `.env.local` file:

| Variable | What it does |
|---|---|
| `PAYSTACK_SECRET_KEY` | Turns on real Paystack checkout (use an `sk_test_` key for test mode) |
| `PUBLIC_URL` | The site's public address, used for payment return links and link previews |
| `RECEIPT_EMAIL` | Inbox for Paystack receipts (guests aren't asked for an email). Without it, receipts go to a reserved address that receives no mail |
| `PORT` / `HOST` | Where to listen (default `127.0.0.1:5330`) |
| `DATA_DIR` | Where event files are saved (default `./data`) |
| `ALLOWED_ORIGINS` | Extra sites allowed to call the API, comma separated |

For the Paystack webhook, set the webhook URL in your Paystack dashboard to `https://<your-site>/api/pay/webhook`.

Tests (start their own server on port 5399 with a temporary data folder):

```bash
node test/api.test.mjs
```

## What's next

- A proper database instead of JSON files, and Paystack live mode for real events
- Automatic WhatsApp reminders (WhatsApp Business API) instead of tap-to-send
- Paystack split payments, so the vendor is paid directly from the collection
- Group and family orders: one person pays for several guests
- Several pickup points and helpers, each with their own scan link
- Beyond weddings: owambe, burials, church harvests, naming ceremonies, reunions

## Built during the hackathon

All of AsoPay's code was written during the Zura Hackathon (7–20 December 2026).

**Credits**
- [Paystack](https://paystack.com/docs/api/) for online payments
- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT) for ticket QR codes
- [jsQR](https://github.com/cozmo/jsQR) (Apache 2.0) for scanning QR codes with the camera
- [Geist](https://fonts.google.com/specimen/Geist) font by Vercel, from Google Fonts (OFL)
- Landing page photos from Pexels (free [Pexels licence](https://www.pexels.com/license/)), colour-graded and cropped: [hero](https://www.pexels.com/photo/elegant-woman-in-traditional-pink-dress-31712572/), [crowd](https://www.pexels.com/photo/nigerian-cultural-festival-crowd-in-lagos-36808348/), [transfers](https://www.pexels.com/photo/elegant-woman-in-traditional-red-dress-40152341/), [pickup](https://www.pexels.com/photo/women-in-red-stylish-asoebi-traditional-dresses-with-gele-12118377/), [create](https://www.pexels.com/photo/elegant-african-woman-in-traditional-attire-outdoors-34587294/), and the three steps ([1](https://www.pexels.com/photo/elegant-nigerian-woman-in-traditional-attire-10275242/), [2](https://www.pexels.com/photo/elegant-woman-in-traditional-blue-attire-30695815/), [3](https://www.pexels.com/photo/elegant-nigerian-woman-in-traditional-attire-33918721/))
- Landing page layout inspired by a "Solv." finance concept shot on Pinterest
- Claude (Anthropic), through Claude Code, was used as an AI coding assistant for building, testing and design
- Demo video: voiceover with [edge-tts](https://github.com/rany2/edge-tts), screen recording with [Puppeteer](https://pptr.dev/), editing with [FFmpeg](https://ffmpeg.org/); the background music was synthesized in code
