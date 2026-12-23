# Using Spin & Win codes at sashafrique.com checkout

Spin & Win codes (format `SA5-XXXX-XXXX`) give **5% off**. Each code works **once**, **only on website orders**, and only with the phone number the winner verified by SMS. The website checkout must check and use the code through the Spin & Win backend.

**Call these from the website's server, never from the browser.** The API key must stay secret.

- **Endpoint:** `https://script.google.com/macros/s/AKfycbzFag1hc50gTn32IdAP3gL6tSGoL_orYVx0UC2QkaXClzxgW_D37_1I9KkNfRnq0_KC/exec`
- **Method:** `POST`, header `Content-Type: text/plain;charset=utf-8`, body is JSON. Follow redirects (Apps Script answers through a 302).
- **Key:** `CHECKOUT_API_KEY`, a long random value set in Apps Script → Project Settings → Script Properties. Sent to you separately. Never put it in website code that runs in the browser, and never commit it to GitHub.

## 1. Check the code (when the customer taps "Apply")

```json
{ "action": "checkoutValidate", "api_key": "…", "code": "SA5-7KQM-2XRB", "phone": "0241234567" }
```

Valid → `{ "ok": true, "valid": true, "discount_pct": 5, "code": "SA5-7KQM-2XRB", "first_name": "Ama", "expires_at": "2027-01-12T23:59:59Z" }`

Show 5% off the product subtotal (before delivery). This call does **not** use the code.

## 2. Use the code (only when the order is confirmed or paid)

```json
{ "action": "checkoutRedeem", "api_key": "…", "code": "SA5-7KQM-2XRB", "order_ref": "2205", "phone": "0241234567", "subtotal": "450.00" }
```

Success → `{ "ok": true, "redeemed": true, "discount_pct": 5, "order_ref": "2205" }`

Calling again with the **same** code and **same** `order_ref` is safe (returns `"already": true`), so retries after a timeout won't fail. A different `order_ref` is rejected.

## Errors (`ok: false`): show `message` to the customer

| `error` | Meaning |
|---|---|
| `invalid_code` | No such code, or it was cancelled |
| `already_used` | Code already used on another order |
| `expired` | Past the voucher expiry |
| `phone_mismatch` | Phone at checkout isn't the verified number |
| `bad_phone` | Phone number not valid |
| `order_ref_required` | Redeem called without an order reference |
| `bad_api_key` / `not_configured` | Server setup problem: check the key |
| `rate_limited` | Too many tries; wait and retry |

Phone formats `024…`, `+233 24…` and `233 24…` are all treated as the same number. The code is case-insensitive.
