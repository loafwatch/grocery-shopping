# Changelog

## 0.2.0

- Logs itself back in to Ocado when the session expires, with the emailed code read through Home Assistant's IMAP integration or typed into a phone notification. Stops and notifies you on a captcha or bot check.
- Basket changes made while logged out are queued and sent after the next login.
- Saves the refreshed cookies Ocado sends back, so using the add-on keeps the session alive.
- New Ocado page in the sidebar and a `sensor.ocado_basket_login` sensor.
- Fixes product image links (`https://www.ocado.com[object Object]`).
- Light traffic: no frequent polling, a configurable number of session checks a week (default 2).

## 0.1.0

- First version: search, favourites and basket editing through a small HTTP API, with a cookie import for login.
