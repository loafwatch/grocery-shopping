# Ocado Basket

This add-on runs [open-supermarkets](https://github.com/abracadabra50/uk-grocery-cli), pinned to commit `6140a9e` (v3.0.0, 4 Nov 2026), as a small HTTP API inside Home Assistant.

**It can:** search products, list favourites, read the basket, add, change or remove basket items, and log itself back in to Ocado when the session expires.
**It can't:** book a delivery slot or check out. You always do those yourself in the Ocado app or on the website.

The basket it edits is your real Ocado trolley, the same one you see in the app.

## Install

1. Go to **Settings > Add-ons > Add-on Store**, open the menu (top right) and choose **Repositories**.
2. Add `https://github.com/loafwatch/grocery-shopping` and close the dialog.
3. Find **Ocado Basket** in the store and install it. Home Assistant builds it on your machine, which takes a few minutes. Leave **Start on boot** and **Show in sidebar** on.
4. On the **Info** tab, note the add-on's **Hostname** (something like `xxxxxxxx-ocado-basket`). You need it for the API address below.

## Set up

On the add-on's **Configuration** tab:

| Option | What to put |
|---|---|
| API token | A long random string (a password generator is fine). |
| Ocado email | The email you log in to Ocado with. |
| Ocado password | Your Ocado password. It is stored on your Home Assistant machine only. |
| Notify service | Your phone, for example `mobile_app_my_phone`. To find the name, go to **Developer tools > Actions** and type `notify.mobile_app`. Leave empty to get Home Assistant notifications only. |
| Session checks per week | How often it checks the login when you're not using it. Default 2. 0 turns the checks off. |

Save and restart the add-on. It logs in on its own and Ocado emails a code (see below).

### Reading the login code automatically (optional)

Ocado emails a 6-digit code at every login. Home Assistant can read it from a mailbox so you don't have to type it.

1. Use a Gmail account for this, with Ocado's emails forwarded to it. Outlook, Hotmail and Live mailboxes can't be read this way any more, because Microsoft turned off password logins for email apps.
2. In that Gmail account, turn on **2-Step Verification**, then create an **app password** (Google Account > Security > App passwords).
3. In Home Assistant go to **Settings > Devices & services > Add integration > IMAP**. Server `imap.gmail.com`, port `993`, the Gmail address as the username, and the app password as the password.
4. Open the new IMAP integration's **Configure** and set **Max message size** to `30000`. By default Home Assistant passes on only the first 2,048 characters of each email, which can cut the code off a forwarded email.

That's all. The add-on listens for new emails while a login is waiting and picks the code out of any Ocado email. Without this, you'll get a phone notification with a reply box to type the code into.

## How the automatic login works

- The add-on only talks to Ocado when you use it, before sending queued changes, and on the scheduled checks. There is no frequent polling. Before a basket call it confirms the login if that hasn't been done in the last 6 hours, because a logged-out session quietly gets a guest trolley.
- When it finds the session has gone, it opens Ocado's login page in a hidden browser and enters your email and password.
- Ocado emails a code. The add-on takes the first one it gets from: the email (if IMAP is set up), a reply to the phone notification, or the **Ocado** page in the sidebar.
- It saves the new session and sends any basket changes that were waiting.

**It stops and asks you** if Ocado shows a captcha or bot check, if the password is wrong, if no code arrives within 25 minutes, or if Ocado's login page has changed. You get a "Ocado needs you to log in" notification, and automatic logins pause for 24 hours. The add-on never solves captchas or disguises itself.

The sidebar page then shows the reason and a picture of the page Ocado showed. Ocado's login page always carries Google's invisible reCAPTCHA; that on its own doesn't stop the add-on, only a puzzle you'd have to solve does.

To log in by hand, open **Ocado** in the sidebar and press **Log in to Ocado now**. If that also hits a bot check, use the cookie import below.

## The Ocado page in the sidebar

It shows the login state, a **Log in to Ocado now** button, a box for the code when one is needed, the basket changes waiting to be sent, and how long the last session lasted.

Home Assistant also gets a sensor, `sensor.ocado_basket_login`, with the state *Logged in*, *Logged out*, *Logging in*, *Waiting for code* or *Needs you*. Its attributes include the number of queued changes.

## Changes made while logged out

Adds, changes and removes made while the session is down are not lost. They are saved and sent to Ocado in order after the next login. Each one is turned into a target quantity before it is sent, so a retry never adds an item twice. If Ocado doesn't take a change (for example the product is unavailable), you get one notification listing them.

While logged out, `/basket` returns the last known trolley with `"stale": true`, the waiting changes, and what the trolley will look like once they're sent. Search and favourites need Ocado, so they return HTTP 503 until the login is back.

## Log in by cookie import (fallback)

Use this only if the automatic login keeps hitting a bot check.

1. On your PC, install the **Cookie-Editor** extension in Firefox, Chrome or Edge.
2. Log in at ocado.com as normal, including the emailed code.
3. While you're on ocado.com, open Cookie-Editor and choose **Export > JSON**. That copies the cookies.
4. Paste them into a new file called `ocado-cookies.json` and save it in the add-on's config folder: the folder ending in `_ocado_basket` inside the `addon_configs` share (Samba or Studio Code Server).
5. Restart the add-on. The log should say `Imported N cookies`. The add-on then **deletes** `ocado-cookies.json` and keeps the session in its own private storage.

## API

Every request needs the header `Authorization: Bearer <api_token>`. From inside Home Assistant the address is `http://<hostname>:7876`, using the hostname from the Info tab. The port is not opened on your network unless you set one on the **Network** tab, and there's no need to.

| Call | What it does |
|---|---|
| `GET /health` | Checks that it's running, with the login state. Doesn't contact Ocado. |
| `GET /status` | Login state, queued changes and session details. Doesn't contact Ocado. |
| `GET /search?q=milk&limit=5` | Searches products. Each result has a `product_uid` (a long UUID) |
| `GET /favourites` · `GET /fav-search?q=milk` | Your Ocado favourites |
| `GET /basket` | The current trolley with prices |
| `GET /add?id=<product id>&qty=1` | Adds that many to the trolley |
| `GET /update?id=<item id>&qty=3` | Sets a line's quantity |
| `GET /remove?id=<item id>` | Removes a line from the trolley |
| `GET /login` | Starts a login now |
| `GET /code?code=123456` | Passes a login code to a waiting login |

`add`, `update` and `remove` answer `200` when the change went straight to Ocado and `202` with `"queued": true` when it was saved to send after the next login. For Ocado, a basket line's `item_id` is the same as the product id, so either works for `update` and `remove`.

## Trial (throwaway account, no order)

A basket never turns into an order on its own. Orders only happen at checkout, and this add-on can't check out. So a trial costs nothing and delivers nothing.

1. Put the throwaway account's email and password on the Configuration tab and restart.
2. Answer the code (automatically or on your phone) and check that the sidebar page says **Logged in**.
3. Add and remove an item with the API (or a test automation) and watch the trolley in the Ocado app.

If the trial works, switch the Configuration tab to the main household account and restart.
