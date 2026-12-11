# skinguess-prices

Lowest Steam Community Market prices for every CS2 skin, per wear, for [SKINGUESS](https://skinguess.eu).

Steam rebuilt its Community Market in November 2026. The old `/market/search/render/`
endpoint began returning HTTP 404, and the new grouped search exposes just one
representative wear for a skin. Using that representative for every wear would be wrong.

The collector now requests **exact individual market names** (e.g.
`AK-47 | Redline (Field-Tested)`) from Steam's `/market/orderbook` endpoint.
It returns integer **USD cents including buyer fees**. Steam's
`/market/priceoverview/` is the fallback; its USD price is parsed precisely.
Neither route uses a skin group's unrelated minimum-price representative.

`scripts/skin-manifest.json` contains the 1,954 skins and valid wear combinations
from the SKINGUESS game dataset (data.js blob `7115d569bc1bc7e28d7d1b766b129a5149ad2fe0`).
This covers 10,451 normal/Souvenir wear combinations, including items that had
no price in the previous cache. Not every variant has active Market listings.
The manifest must be regenerated when the game's skin catalog changes.

The collector schedules at most **two parallel workers** and spaces Steam requests
by **2.5 seconds globally** (including retries and fallback calls). When Steam
responds HTTP 429 or 503 it increases a shared cooldown, with a maximum
of two minutes, so workers do not hammer an unavailable server.

Every successful batch retains previously saved quotes and checkpoints the
`next` cursor plus `failedIndexes` for any temporarily unavailable variants.
Failed variants get retried in subsequent runs without blocking thousands of
other skins. Several consecutive errors trip a circuit breaker. The
`lastBatch` summary records checked/quoted/unlisted/failed counts.
`lastComplete` is set only after **all** wear combinations have been checked
and the retry queue is empty. The `prices` branch retains a compact `prices.json`
with `usd`/`sv` arrays `[FN, MW, FT, WW, BS]` and the ECB `usdPerEur` rate.
The website reads
`https://raw.githubusercontent.com/Meemzeh/skinguess-prices/prices/prices.json`.

The workflow runs every two hours, with a short test on code pushes. Requests are deliberately throttled to be polite to Steam; one full scan may
require multiple scheduled runs. HTTP failures keep old quotes and are tracked
in the retry queue. Runs with no new usable prices **fail**, instead of
silently republishing stale data.

Run local tests: `node --test tests/fetch_prices.test.mjs`.
