# Ocado Basket

This add-on runs [open-supermarkets](https://github.com/abracadabra50/uk-grocery-cli), pinned to commit `6140a9e` (v3.0.0, 4 Nov 2026), as a small HTTP API inside Home Assistant.

**It can:** search products, list favourites, read the basket, and add, change or remove basket items.
**It can't:** book a delivery slot or check out. You always do those yourself in the Ocado app or on the website.

The basket it edits is your real Ocado trolley, the same one you see in the app.

## Install

1. Go to **Settings > Add-ons > Add-on Store**, open the menu (top right) and choose **Repositories**.
2. Add `https://github.com/loafwatch/grocery-shopping` and close the dialog.
3. Find **Ocado Basket** in the store and install it. Home Assistant builds it on your machine, which takes a few minutes. Leave **Start on boot** on.
4. On the **Configuration** tab, set `api_token` to a long random string (a password generator is fine). Save.
5. On the **Info** tab, note the add-on's **Hostname** (something like `xxxxxxxx-ocado-basket`). You need it for the API address below.

## Log in to Ocado (cookie import)

The add-on never sees your password. It reuses the session from a login you did yourself.

1. On your PC, install the **Cookie-Editor** extension in Chrome or Edge.
2. Log in at ocado.com as normal, including the emailed code.
3. While you're on ocado.com, open Cookie-Editor and choose **Export > JSON**. That copies the cookies.
4. Paste them into a new file called `ocado-cookies.json` and save it in the add-on's config folder: the folder ending in `_ocado_basket` inside the `addon_configs` share (Samba or Studio Code Server).
5. Restart the add-on. The log should say `Imported N cookies`. The add-on then **deletes** `ocado-cookies.json` and keeps the session in its own private storage.

To switch accounts (for example from the trial account to the main one), repeat these steps while logged in as the other account.

If calls start failing with "AWS WAF challenge or expired session", the session has expired. Repeat the steps above to log in again.

## API

Every request needs the header `Authorization: Bearer <api_token>`. From inside Home Assistant the address is `http://<hostname>:7876`, using the hostname from the Info tab. The port is not opened on your network unless you set one on the **Network** tab, and there's no need to.

| Call | What it does |
|---|---|
| `GET /health` | Checks that it's running. Doesn't contact Ocado. |
| `GET /search?q=milk&limit=5` | Searches products. Each result has an `id` (a long UUID) |
| `GET /favourites` · `GET /fav-search?q=milk` | Your Ocado favourites |
| `GET /basket` | Shows the current trolley with prices |
| `GET /add?id=<product id>&qty=1` | Adds that many to the trolley |
| `GET /update?id=<item id>&qty=3` | Sets a line's quantity |
| `GET /remove?id=<item id>` | Removes a line from the trolley |

For Ocado, a basket line's `item_id` is the same as the product id, so either works for `update` and `remove`.

## Trial (throwaway account, no order)

A basket never turns into an order on its own. Orders only happen at checkout, and this add-on can't check out. So the trial below costs nothing and delivers nothing.

1. Create a free Ocado account with your postcode. You don't need to add a payment card.
2. Do the cookie import above while logged into that account.
3. Open the **Terminal & SSH** add-on and run the commands below, replacing `TOKEN` and `HOSTNAME`:

```bash
T="Authorization: Bearer TOKEN"; A=http://HOSTNAME:7876
curl -s -H "$T" "$A/health"
curl -s -H "$T" "$A/search?q=cucumber&limit=3"          # note one product "id"
curl -s -H "$T" "$A/add?id=PRODUCT_ID&qty=1"
curl -s -H "$T" "$A/basket"                              # shows the item with its "item_id"
curl -s -H "$T" "$A/remove?id=PRODUCT_ID"
curl -s -H "$T" "$A/basket"                              # should be empty again
```

4. Check the Ocado app at each step. You should see the cucumber appear in the trolley and then disappear.
5. Over the next few days, run `curl -s -H "$T" "$A/basket"` once a day. This tells us how long a session lasts before it needs a fresh cookie import.

If the trial works, switch to the main household account using the cookie import steps.
