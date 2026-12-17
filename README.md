# Grocery Shopping

Home Assistant tools for our groceries: pantry tracking (Grocy), Ocado deliveries in, and building the next Ocado basket.

## Add-ons

| Add-on | What it does |
|---|---|
| [Ocado Basket](ocado_basket/DOCS.md) | Searches Ocado and fills or edits the Ocado basket over a small HTTP API. It can't book slots or check out. You do those in the Ocado app. |

## Install

In Home Assistant go to **Settings > Add-ons > Add-on Store > ⋮ > Repositories** and add `https://github.com/loafwatch/grocery-shopping`. The add-ons then show up in the store. See each add-on's docs for setup.

## Important

The Ocado add-on wraps [open-supermarkets](https://github.com/abracadabra50/uk-grocery-cli), an unofficial tool built on Ocado's internal website API. Ocado's terms forbid automated access, so use it at your own risk. It logs in with your own email, password and emailed code, using Ocado's normal login page. It does not solve captchas or get around bot checks. If Ocado shows one, it stops and asks you to log in yourself.
