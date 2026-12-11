# skinguess-prices

Lowest Steam Community Market prices for every CS2 skin, per wear, for [SKINGUESS](https://skinguess.eu).

- `scripts/fetch_prices.mjs` reads the redesigned Steam Community Market search. The previous
  `/market/search/render/` endpoint began returning 404 after Valve's November 2026 migration.
  It uses the new Search action with a structured POST fallback, and only attempts the
  legacy endpoint with the Steam opt-out cookie as a last resort. The collector saves
  the cursor across runs, resets invalid positions, and never skips a failed page.
  Steam quotes are stored in USD cents **including Steam and publisher fees**.
  Old values remain available until Steam returns replacement prices. Runs with no
  usable prices now **fail** and do not overwrite the `prices` branch.
- `.github/workflows/prices.yml` runs every 2 hours (and on demand or on collector changes) and force-pushes the
  result as a single commit to the **`prices`** branch, so the history does not grow.
- The site reads `https://raw.githubusercontent.com/Meemzeh/skinguess-prices/prices/prices.json`.

`prices.json`: `{ updated, next, total, currency: "USD", usdPerEur, rateDate, usd: { "<skin>": [FN, MW, FT, WW, BS] }, sv: { ...Souvenir } }`,
prices in US cents, `null` when nobody is selling that wear. `usdPerEur` is the daily euro rate of the European
Central Bank (1 EUR = x USD); the site shows the prices in euro with it. StatTrak is not included and Steam does not split
Doppler phases.

If GitHub ever pauses the schedule (it does that after 60 days without activity), turn it back on in the
Actions tab. Steam has no official market API; this uses its public search results and can break if Steam
changes them.

The tests cover Steam's new JSON format, fee calculation, corrupt cursors, fallback requests,
and failure behaviour. A push runs a short live smoke test before publishing; scheduled runs
continue for up to 45 minutes. **Success means real new prices were retrieved**, not just an ECB update.

The collector requests **each of the five exterior wear categories separately**. Steam's new grouped
search otherwise returns only one market result per skin and misses the other wears. The
`nextWear` + `next` cursor remembers both the wear and the offset; `lastComplete` records
when a full five-wear pass finishes.
