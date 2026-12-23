# Sash Afrique 5th Anniversary Spin & Win: Setup Guide

**Live address:** https://spin.sashafrique.com  ·  **Staff dashboard:** https://spin.sashafrique.com/admin.html
**Campaign closes automatically:** 12 January 2027, 23:59 Ghana time (after that, no new vouchers can be won; winners can still look up their code).

## How it fits together

| Piece | What it is | Where it lives |
|---|---|---|
| `index.html` | The Spin & Win page participants open | GitHub Pages → spin.sashafrique.com |
| `admin.html` | Staff dashboard (check, redeem, cancel, export, settings) | Same site, password-protected by the backend |
| `Code.gs` | Backend: OTP, one voucher per verified number, redemption, audit log | Google Apps Script, bound to the campaign Google Sheet |
| Google Sheet | The database: Vouchers, Otps, Audit, Events, Settings tabs | Your Google Drive |

The browser never decides the prize. Every voucher is created by `Code.gs` after OTP verification, and the Sheet holds one row per verified number.

## Step 1: Backend (about 10 minutes)

1. Open the Google Sheet **"Sash Afrique Spin & Win 2027 (database)"** in Drive (or create a new blank Sheet).
2. **Extensions → Apps Script.** Delete the sample code and paste the whole of `Code.gs`. Save.
3. In the editor's function dropdown choose **setup** → **Run**. Approve the permissions. This creates the five tabs and default settings.
4. **Project Settings (gear) → Script Properties → Add:**
   - `ADMIN_PASSWORD`: strong password for admins (can change settings, cancel, export)
   - `STAFF_PASSWORD`: different password for Achiever Support (check and redeem only)
   - `TOKEN_SECRET`: already created by setup; leave it
   - SMS provider key (Step 3), e.g. `ARKESEL_API_KEY`
   - `CHECKOUT_API_KEY`: a long random value for the sashafrique.com checkout (see CHECKOUT_API.md)
5. **Deploy → New deployment → Web app.** Execute as: **Me**. Who has access: **Anyone**. Deploy and copy the **/exec URL**.
6. Later code changes: **Deploy → Manage deployments → Edit → Version: New version.** This keeps the same /exec URL.

## Step 2: Connect the pages

In both `index.html` and `admin.html`, replace `PASTE_YOUR_APPS_SCRIPT_EXEC_URL_HERE` with the /exec URL, then push.

## Step 3: SMS codes (OTP)

The campaign starts in **development mode**: no SMS is sent and the code appears on screen with a yellow "DEVELOPMENT MODE" bar. **Never launch publicly in development mode.**

To go live, open an account with one Ghana SMS provider, register the sender ID (e.g. `SashAfrique`, max 11 characters), then:

| Provider | Script Property to add | Setting `otp_mode` |
|---|---|---|
| Arkesel | `ARKESEL_API_KEY` | `arkesel` |
| Hubtel | `HUBTEL_CLIENT_ID`, `HUBTEL_CLIENT_SECRET` | `hubtel` |
| mNotify | `MNOTIFY_API_KEY` | `mnotify` |

Change `otp_mode` in the dashboard under **Campaign settings**, then test with your own phone before sharing the link. Check the provider's current API documentation when you set up the account; if their endpoint has changed, `sendOtp_` in `Code.gs` is the only function to update. Budget: one SMS per code request (participants can request at most 5 per hour).

## Step 4: Domain

1. GitHub repo `sashafrique-spin`: Settings → Pages → Deploy from branch `main`, folder `/`. The `CNAME` file already says `spin.sashafrique.com`.
2. At your domain registrar (Namecheap), add a **CNAME record**: Host `spin` → Value `sashafrique4-website1.github.io`.
3. Wait for DNS, then tick **Enforce HTTPS** in GitHub Pages.

## Step 5: Before you share the link (from the brief)

- [ ] Campaign start date/time (`campaign_start`, blank = open immediately)
- [ ] Voucher expiry (`voucher_expiry`, currently 12 Jan 2027 23:59, same as campaign end)
- [ ] Eligible products/orders (`terms_eligible`), minimum order (`terms_min_order`), refunds (`terms_refunds`)
- [x] Channels: website only (approved). Codes are redeemed at sashafrique.com checkout via CHECKOUT_API.md
- [ ] Confirm the three recommended terms already filled in (subtotal before delivery, no combining, non-transferable)
- [ ] Whether it stacks with the bulk discount (5% for 30–70 sashes, 7% for 71+)
- [ ] `whatsapp_number` and `privacy_url`
- [ ] OTP provider live and tested; `otp_mode` is **not** `dev`
- [ ] Privacy notice reviewed (Ghana Data Protection Act)
- [ ] Only then make the QR code, from the final tested URL

Blank terms are hidden from the public page, so nothing unapproved is shown.

## What protects the campaign

- Phone OTP before any spin; codes expire (5 min), are single-use and stored hashed
- 5 wrong codes → 30-minute lock; 60s between requests; 5 requests/hour per number; per-device and global rate limits
- One voucher per verified number, enforced on the server inside a lock (Ghana number formats like 024…, +233…, 233… count as the same number)
- Unpredictable codes like `SA5-7KQM-2XRB` (no 0/O/1/I/L)
- A voucher can be redeemed once, needs an order reference, and is rejected if expired or cancelled
- Every issue, redemption, cancellation, login and setting change goes to the **Audit** tab with the staff member's name
- The 5% reward is fixed in code and cannot be changed from the dashboard
- No secrets in the web pages; passwords and API keys live only in Script Properties

**Honest limits:** OTP proves control of a phone number, not one person. Someone with two SIMs can win twice. Watch the dashboard for patterns and cancel suspicious vouchers with a reason. Apps Script cannot see visitor IP addresses, so rate limits use phone number and device instead. If you see bot traffic, add Cloudflare Turnstile (free) to the request-code step.

## Tests

`node --test test.js` runs 21 automated checks (including website checkout redemption): duplicate numbers, repeated spins, expired/single-use OTPs, brute force lockout, resend limits, voucher reuse, expired/cancelled vouchers, pause/close, automatic close after 12 Jan, admin access, audit records and safe CSV export.
`node devserver.js` runs the whole site locally with a throwaway in-memory database (staff password `staff-dev`, admin `admin-dev`).

## Data

Participant data stays in your Google Sheet. Share it only with people who need it, keep it for `retention_days` (default 365), then delete the rows. If someone asks to see or correct their data, search their number in the Vouchers tab.
