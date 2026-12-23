# Changelog

## 0.2.7

- Every line in the add-on's Log tab starts with the local date and time. Cookie expiry times in the log are local too.

## 0.2.6

- Every button on the sidebar page now says what it's doing straight away and shows the result: "Still logged in", "The session had expired", "Couldn't reach Ocado", "Code sent", and how a login ended.
- A short line explains what Check session and Log in to Ocado now do.
- Press Enter in the code box to send it.

## 0.2.5

- When the code isn't in the email text that comes with Home Assistant's IMAP event, fetch the whole email with the IMAP integration's `imap.fetch` action and look there.
- Log a preview of a code email that couldn't be read, with every digit hidden, to help fix the reader.

## 0.2.4

- Wait up to 25 minutes for the login code (Ocado's codes last 30), up from 10.

## 0.2.3

- If Home Assistant cut off the code email (its IMAP integration passes on 2,048 characters by default), the sidebar page now says so and how to fix it. Docs now include raising "Max message size".
- Test for the wording of Ocado's code email.

## 0.2.2

- The sidebar page shows the login steps as they happen, a countdown for entering the code, whether it's watching your email for the code, and a "What's happened" list (including emails that arrived and why they were skipped).
- Reads codes written as spaced digits ("4 8 2 9 1 3").

## 0.2.1

- Fix: Google's invisible reCAPTCHA badge on Ocado's login page was mistaken for a bot check, so logins stopped before they started. Only a visible puzzle now counts.
- Follow Ocado's new login page (sso.ocado.com).
- When a login stops, the sidebar page shows why and a picture of what Ocado showed.
- Before a basket call, confirm the login if it hasn't been confirmed in the last 6 hours. Logged out, Ocado quietly gives you a guest trolley, so changes could otherwise land there.

## 0.2.0

- Logs itself back in to Ocado when the session expires, with the emailed code read through Home Assistant's IMAP integration or typed into a phone notification. Stops and notifies you on a captcha or bot check.
- Basket changes made while logged out are queued and sent after the next login.
- Saves the refreshed cookies Ocado sends back, so using the add-on keeps the session alive.
- New Ocado page in the sidebar and a `sensor.ocado_basket_login` sensor.
- Fixes product image links (`https://www.ocado.com[object Object]`).
- Light traffic: no frequent polling, a configurable number of session checks a week (default 2).

## 0.1.0

- First version: search, favourites and basket editing through a small HTTP API, with a cookie import for login.
