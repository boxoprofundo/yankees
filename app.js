/*
 * NYY Ticket Aggregator — orchestration and rendering.
 *
 * 1. Pull every remaining Yankees home game from the free MLB Stats API
 *    (statsapi.mlb.com, keyless and CORS-enabled).
 * 2. Ask each marketplace adapter (providers.js) for quotes at the chosen
 *    block size, and merge in prices collected out-of-browser by the scraper.
 * 3. Aggregate: for every stadium section, the single cheapest block across
 *    the games in scope and all marketplaces.
 *
 * Two search scopes share the same machinery: "all" (every remaining home
 * game) and "specific" (only the games ticked in the picker).
 */

(function () {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const TEAM_ID = 147; // New York Yankees
  const SETTINGS_KEY = "ytf-settings";
  const PRICE_HISTORY_KEY = "ytf-price-history"; // { "qty|section": price } from last run

  const state = {
    games: null,          // all remaining home games
    picked: null,         // Set of gamePk chosen in the specific-games picker
    sectionRows: [],
    // Ordered list of sort criteria, most-significant first. Clicking a header
    // makes that column primary and pushes the previous keys down as
    // tiebreakers, so an earlier sort is retained when you sort on a second
    // column. Index 0 is the primary sort. Default: the Rank column, whose
    // values are the custom seating order (deck/infield-outfield buckets, then
    // home-plate distance) — so the initial sort arrow shows on Rank.
    sortKeys: [{ key: "rank", asc: true }],
    gameSort: { key: "date", asc: true }, // per-game table sort
    gameCtx: null,
    lastQty: 2,
    // Section-table filters (empty = show all). Persist across re-searches.
    filters: { levels: new Set(), locs: new Set(), minPrice: null, maxPrice: null, minRank: null, maxRank: null },
  };

  /* ------------------------------ settings ------------------------------ */

  function loadSettings() {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
    } catch {
      return {};
    }
  }

  function saveSettings() {
    const prev = loadSettings();
    const s = {
      // No longer entered in the UI — Ticketmaster discovery is keyless via the
      // published event map. A key already in storage is kept so a maintainer's
      // runs can keep that map fresh; it's just never surfaced or required.
      tmKey: prev.tmKey || "",
      sgClientId: $("#sg-client").value.trim(),
      promoCode: $("#tm-promo").value.trim(),
      ghToken: $("#gh-token").value.trim(),
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
    syncRefreshVisibility();
    const note = $("#settings-saved");
    note.hidden = false;
    setTimeout(() => (note.hidden = true), 2500);
    return s;
  }

  // Scraping new data only works with an access key, so the "Scrape new data"
  // checkbox is for the data-maintainer, not visitors. Hide it unless a key is
  // present — a new device then just shows the latest collected prices.
  function syncRefreshVisibility() {
    const show = !!loadSettings().ghToken;
    $$(".scrape-toggle").forEach((b) => (b.hidden = !show));
  }

  // "Last collection: 11/30/2026 at 4:40 AM" under the Search row. cachedAt is
  // the newest fetchedAt across every collected file, so it reflects the most
  // recent scrape of any source.
  function fmtStamp(d) {
    const p = {};
    for (const x of new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      month: "numeric", day: "numeric", year: "numeric",
      hour: "numeric", minute: "2-digit", hour12: true,
      timeZoneName: "short",
    }).formatToParts(d)) p[x.type] = x.value;
    return `${p.month}/${p.day}/${p.year} at ${p.hour}:${p.minute} ${p.dayPeriod} ${p.timeZoneName}`;
  }
  function paintLastCollection(ts) {
    const txt = ts ? `Last collection: ${fmtStamp(new Date(ts))}` : "";
    $$(".last-collection").forEach((el) => {
      el.textContent = txt;
      el.hidden = !txt;
    });
  }

  // One Search button. If "Scrape new data" is ticked, kick off a fresh scrape
  // (then results auto-load); otherwise just show the already-collected prices.
  function startSearch(scope) {
    const cb = $(`.scrape-cb[data-scope="${scope}"]`);
    if (cb && cb.checked) return refreshPrices(scope);
    return runSearch(scope);
  }

  function loadPriceHistory() {
    try {
      return JSON.parse(localStorage.getItem(PRICE_HISTORY_KEY)) || {};
    } catch {
      return {};
    }
  }

  function savePriceHistory(map) {
    try {
      localStorage.setItem(PRICE_HISTORY_KEY, JSON.stringify(map));
    } catch {
      /* storage full / disabled — arrows just won't show next time */
    }
  }

  /* ------------------------------- status ------------------------------- */

  // One status box lives inside each panel's controls (next to Refresh); update
  // them together so whichever panel is visible shows the message.
  function setStatus(msg, isError) {
    $$(".status").forEach((el) => {
      if (!msg) { el.hidden = true; return; }
      el.hidden = false;
      el.textContent = msg;
      el.classList.toggle("error", !!isError);
    });
  }

  /* ----------------------------- freshness ------------------------------ */

  // Compact "how long ago": "just now", "20m ago", "2h ago", "3d ago".
  function relTime(iso) {
    const t = Date.parse(iso);
    if (!isFinite(t)) return null;
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 90) return "just now";
    const m = s / 60;
    if (m < 60) return `${Math.round(m)}m ago`;
    const h = m / 60;
    if (h < 24) return `${Math.round(h)}h ago`;
    return `${Math.round(h / 24)}d ago`;
  }

  // Per-marketplace "collected N ago", shown in Settings, in tagline order.
  const SOURCE_ORDER = ["Ticketmaster", "SeatGeek", "StubHub", "XP",
    "Vivid Seats", "TickPick", "Gametime"];
  function paintFreshness(sourceTimes) {
    const el = $("#freshness");
    if (!el) return;
    const st = sourceTimes || {};
    const names = Object.keys(st).sort(
      (a, b) => (SOURCE_ORDER.indexOf(a) + 1 || 99) - (SOURCE_ORDER.indexOf(b) + 1 || 99));
    el.innerHTML = names.length
      ? "<strong>Data freshness</strong><br>" +
        names.map((n) => `${n}: ${relTime(st[n]) || "unknown"}`).join("<br>")
      : "";
  }


  /* ------------------------------ schedule ------------------------------ */

  // Assemble the display date from parts rather than letting Intl concatenate:
  // iOS WebKit otherwise renders "Sat, Sept 26 at 7:15 PM" (4-letter month, an
  // "at" separator) while desktop Chrome renders "Sat, Sep 26, 7:15 PM". Using
  // a fixed month table + manual join gives the same string on every platform.
  const MON3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const _etParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short", month: "numeric", day: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  });
  function fmtETfull(d) {
    const p = {};
    for (const part of _etParts.formatToParts(d)) p[part.type] = part.value;
    return `${p.weekday}, ${MON3[+p.month - 1]} ${p.day}, ` +
           `${p.hour}:${p.minute} ${p.dayPeriod}`;
  }
  // Date only, no time — for postseason games whose start time is still TBD.
  function fmtETdate(d) {
    const p = {};
    for (const part of _etParts.formatToParts(d)) p[part.type] = part.value;
    return `${p.weekday}, ${MON3[+p.month - 1]} ${p.day}`;
  }
  const fmtISO = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const fmtShort = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "numeric", day: "numeric", year: "numeric",
  });

  async function fetchRemainingHomeGames() {
    const today = fmtISO.format(new Date());
    // Rolling ~13-month window so the schedule keeps working in the off-season:
    // once the regular season ends, "remaining home games" become next year's
    // (whose schedule and tickets are already published), not an empty list.
    const endDate = fmtISO.format(new Date(Date.now() + 400 * 864e5));
    const url =
      "https://statsapi.mlb.com/api/v1/schedule?sportId=1" +
      `&teamId=${TEAM_ID}&startDate=${today}&endDate=${endDate}` +
      "&gameTypes=R,F,D,L,W";
    const res = await fetch(url);
    if (!res.ok) throw new Error("MLB schedule HTTP " + res.status);
    const data = await res.json();
    const games = [];
    for (const day of data.dates || []) {
      for (const g of day.games || []) {
        if (g.teams.home.team.id !== TEAM_ID) continue;
        if (g.status.abstractGameState === "Final") continue;
        const dateUTC = new Date(g.gameDate);
        if (dateUTC.getTime() < Date.now() - 4 * 3600 * 1000) continue;
        // Postseason games carry a placeholder start time (07:33Z ≈ 3:33 AM ET)
        // until it's set; MLB flags that with startTimeTBD. Show the date only.
        const tbd = !!(g.status && g.status.startTimeTBD);
        games.push({
          gamePk: g.gamePk,
          dateUTC,
          opponent: g.teams.away.team.name,
          displayET: tbd ? fmtETdate(dateUTC) + " · time TBD" : fmtETfull(dateUTC),
          isoDateET: fmtISO.format(dateUTC),
          dateShort: fmtShort.format(dateUTC),
          startTimeTBD: tbd,
        });
      }
    }
    // Postseason placeholder home games: tickets go on sale before MLB assigns
    // the Yankees to a real game (no gamePk yet), so the collector discovers the
    // marketplaces' conditional events and publishes them here with a synthetic
    // key. Merge them in so they show alongside the real schedule.
    try {
      const r = await fetch("data/postseason-games.json?_=" + Date.now(), { cache: "no-store" });
      if (r.ok) {
        const j = await r.json();
        const seen = new Set(games.map((g) => g.gamePk));
        // Once MLB assigns the real game for a date, it comes through above with
        // a real gamePk — so drop the marketplace placeholder for that date to
        // avoid showing the game twice.
        const realDates = new Set(games.map((g) => g.isoDateET).filter(Boolean));
        for (const g of (j.games || [])) {
          if (!g || !g.gamePk || seen.has(g.gamePk)) continue;   // no duplicate rows
          if (g.date && realDates.has(g.date)) continue;         // MLB already lists it
          seen.add(g.gamePk);
          const dt = g.date ? new Date(`${g.date}T${g.time || "19:00"}:00`)
                            : new Date("2099-01-01T00:00:00");
          games.push({
            gamePk: g.gamePk,
            dateUTC: dt,
            opponent: g.opponent || "TBD (postseason)",
            displayET: g.date ? fmtETfull(dt) : (g.opponent || "Postseason (TBD)"),
            isoDateET: g.date || "",
            dateShort: g.date ? fmtShort.format(dt) : "TBD",
            isPostseason: true,
          });
        }
      }
    } catch (e) { /* no postseason data yet — fine */ }

    games.sort((a, b) => a.dateUTC - b.dateUTC);
    return games;
  }

  /* --------------------- cached / collected listings -------------------- */

  const SCRAPER_REPO = "boxoprofundo/ticket-scraper";
  const SCRAPER_API = `https://api.github.com/repos/${SCRAPER_REPO}`;
  const SCRAPE_WORKFLOW = "yankees-scrape.yml";
  const POLL_MS = 20000;

  function ghHeaders(token, raw) {
    return {
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      Authorization: "Bearer " + token,
    };
  }

  // Prices collected outside the browser, freshest source first:
  //  1. published/ in the scraper repo (needs the access key);
  //  2. this site's own data/ files (for visitors without a key).
  // A quantity-specific file (listings-4.json) wins over the generic one.
  async function fetchOneListing(qty, base) {
    const { ghToken } = loadSettings();
    const sources = [];
    for (const name of [`${base}-${qty}.json`, `${base}.json`]) {
      if (ghToken) {
        sources.push({
          url: `${SCRAPER_API}/contents/published/${name}?ref=main`,
          opts: { headers: ghHeaders(ghToken, true), cache: "no-cache" },
        });
      }
      sources.push({ url: `data/${name}`, opts: { cache: "no-cache" } });
    }
    for (const s of sources) {
      try {
        const res = await fetch(s.url, s.opts);
        if (!res.ok) continue;
        return await res.json();
      } catch {
        /* try next */
      }
    }
    return null;
  }

  // Collected sources, each written by a different run — merge whatever exists:
  //   listings                   — the cloud run (Gametime, XP, Vivid Seats)
  //   listings-tm-browser        — the browser collector (Ticketmaster)
  //   listings-stubhub           — the browser collector (StubHub)
  //   listings-seatgeek          — the browser collector (SeatGeek, per-section)
  //   listings-seatgeek-fallback — SeatGeek Open API (event-level lowest price)
  //   listings-tm                — legacy home-runner file, still merged if present
  async function fetchCachedListings(qty) {
    const names = ["listings", "listings-tm", "listings-tm-browser", "listings-stubhub",
       "listings-seatgeek", "listings-seatgeek-fallback", "listings-tickpick"];
    const parts = await Promise.all(names.map((name) => fetchOneListing(qty, name)));
    if (parts.every((p) => !p)) return null;
    // The browser collector stamps the TM file with the promo/presale code that
    // was active during collection, so the app can flag promo-affected pricing.
    const tmPart = parts[names.indexOf("listings-tm-browser")];
    const tmPromo = (tmPart && tmPart.promo) || null;
    const quotes = parts.reduce(
      (acc, p) => acc.concat(p && Array.isArray(p.quotes) ? p.quotes : []), []);
    const times = parts.filter((x) => x && x.fetchedAt).map((x) => x.fetchedAt);
    // Per-marketplace freshness: each file carries one fetchedAt, so stamp
    // every provider that appears in that file with its collection time
    // (newest wins if a provider shows up in more than one file).
    const sourceTimes = {};
    for (const p of parts) {
      if (!p || !p.fetchedAt || !Array.isArray(p.quotes)) continue;
      for (const prov of new Set(p.quotes.map((q) => q && q.provider).filter(Boolean))) {
        if (!sourceTimes[prov] || p.fetchedAt > sourceTimes[prov]) sourceTimes[prov] = p.fetchedAt;
      }
    }
    return { fetchedAt: times.sort().slice(-1)[0] || null, quotes, sourceTimes, tmPromo };
  }

  // Persistent face-value store: { "gamePk|section": number }. "Prices may
  // fluctuate, but face value is forever," so the scraper accumulates these.
  // Two layers merge: the scraper's resale-disclosed faces (base) and
  // Ticketmaster's official primary faces (authoritative — win on conflict).
  async function fetchFaceValues() {
    const { ghToken } = loadSettings();
    const base = await fetchFaceLayer(
      ghToken
        ? {
            url: `${SCRAPER_API}/contents/published/face-values.json?ref=main`,
            opts: { headers: ghHeaders(ghToken, true), cache: "no-cache" },
          }
        : null,
      { url: "data/face-values.json", opts: { cache: "no-cache" } }
    );
    const tickpick = await fetchFaceLayer({
      url: "data/face-values-tickpick.json", opts: { cache: "no-cache" },
    });
    const tm = await fetchFaceLayer({
      url: "data/face-values-tm-browser.json", opts: { cache: "no-cache" },
    });
    // Layer by authority: resale ledger (base) < TickPick NY-law disclosures <
    // Ticketmaster's official primary face (wins on conflict). TickPick fills
    // the many sections TM's available-inventory face doesn't cover.
    return Object.assign({}, base, tickpick, tm);
  }

  // Load the first face layer that resolves, from the given source(s).
  async function fetchFaceLayer(...sources) {
    for (const s of sources) {
      if (!s) continue;
      try {
        const res = await fetch(s.url, s.opts);
        if (!res.ok) continue;
        const data = await res.json();
        return data && typeof data === "object" ? data.faces || data : {};
      } catch {
        /* try next */
      }
    }
    return {};
  }

  /* --------------------------- refresh prices --------------------------- */

  let pollTimer = null;

  const reenableRefresh = () => $$(".search-btn").forEach((b) => (b.disabled = false));

  async function refreshPrices(scope) {
    const qty = readQty(scope);
    const settings = loadSettings();
    const ghToken = settings.ghToken;
    if (!ghToken) {
      selectTab("settings");
      $("#gh-token").focus();
      setStatus(
        "Scraping new data needs a one-time access key — add it in Settings " +
        "(opened for you), then press Save.",
        true
      );
      return;
    }

    $$(".search-btn").forEach((b) => (b.disabled = true));
    // Clear the toggle so the next plain Search just loads data instead of
    // kicking off another scrape; whatever we start here keeps going.
    $$(".scrape-cb").forEach((cb) => (cb.checked = false));
    state.scrapeScope = scope;

    // 1) Marketplace sites (Ticketmaster, SeatGeek, StubHub, TickPick) only work
    //    in a real browser, so ask the collector (if installed here) to run.
    //    This needs nothing from the scraper repo, so it goes first and always.
    window.dispatchEvent(new CustomEvent("yk-scrape-all", { detail: { qty, scope } }));

    // 2) Cloud sites (Gametime, Vivid) run in GitHub Actions. This needs the
    //    access key to have Actions access on the scraper repo; if it doesn't,
    //    don't let that block the marketplace collection already underway.
    const jobs = [{ file: SCRAPE_WORKFLOW, inputs: { qty: String(qty) } }];
    const startedAt = Date.now();
    let cloudErr = "";
    try {
      for (const j of jobs) {
        const res = await fetch(
          `${SCRAPER_API}/actions/workflows/${j.file}/dispatches`,
          {
            method: "POST",
            headers: ghHeaders(ghToken),
            body: JSON.stringify({ ref: "main", inputs: j.inputs }),
          }
        );
        if (res.status !== 204) {
          const body = await res.text();
          cloudErr = `GitHub answered ${res.status}: ${body.slice(0, 120)}`;
          break;
        }
      }
    } catch (err) {
      cloudErr = err.message;
    }

    if (!cloudErr) {
      setStatus(
        `Scraping all sites for blocks of ${qty}. The cloud sites (Gametime, ` +
        "Vivid) take ~5–10 min; the marketplace sites run in this browser and " +
        "can take longer. Prices load automatically as each finishes."
      );
      watchScrape(scope, startedAt, jobs);
    } else {
      // Marketplace collection (step 1) may still be running in the browser; the
      // collector's "done" event will reload prices when it finishes.
      console.error("cloud dispatch:", cloudErr);
      reenableRefresh();
      setStatus(
        "Collecting the marketplace sites in this browser… but couldn't start " +
        `the cloud scrape for Gametime/Vivid: ${cloudErr}. The access key needs ` +
        `Actions: Read and write on ${SCRAPER_REPO} to refresh those two. ` +
        "Marketplace prices will load here when the browser collection finishes.",
        true
      );
    }
  }

  // Poll every dispatched workflow's latest run; reload prices once all have
  // completed (or on timeout, so a stuck run can't block the reload).
  function watchScrape(scope, startedAt, jobs) {
    clearInterval(pollTimer);
    const done = {}; // workflow file -> conclusion

    pollTimer = setInterval(async () => {
      const mins = Math.round((Date.now() - startedAt) / 60000);
      if (Date.now() - startedAt > 25 * 60000) {
        clearInterval(pollTimer);
        reenableRefresh();
        setStatus("Loading what's ready… the cloud scrape didn't finish in time.", true);
        await runSearch(scope);
        return;
      }
      try {
        const { ghToken } = loadSettings();
        for (const j of jobs) {
          if (done[j.file]) continue;
          const res = await fetch(
            `${SCRAPER_API}/actions/workflows/${j.file}/runs?per_page=1`,
            { headers: ghHeaders(ghToken) }
          );
          if (!res.ok) continue;
          const run = ((await res.json()).workflow_runs || [])[0];
          if (!run || Date.parse(run.created_at) < startedAt - 60000) continue;
          if (run.status === "completed") done[j.file] = run.conclusion || "completed";
        }
        const pending = jobs.filter((j) => !done[j.file]);
        if (pending.length) {
          setStatus(
            `Still scraping: ${pending.map(label).join(" and ")} (${mins} min elapsed). ` +
            "Prices load here automatically when done."
          );
          return;
        }
        clearInterval(pollTimer);
        reenableRefresh();
        const failed = jobs.filter((j) => done[j.file] !== "success");
        setStatus(
          failed.length
            ? `Loading fresh prices… (${failed.map(label).join(", ")} ended as ` +
              `${failed.map((j) => done[j.file]).join(", ")} — tick Scrape new data and Search again.)`
            : "Scrape finished — loading fresh prices…"
        );
        await runSearch(scope);
      } catch (err) {
        console.error(err);
      }
    }, POLL_MS);
  }

  /* ------------------------------- search ------------------------------- */

  function readQty(scope) {
    const el = scope === "specific" ? $("#qty-specific") : $("#qty-all");
    return Math.max(1, Math.min(12, parseInt(el.value, 10) || 2));
  }

  function gamesInScope(scope) {
    if (scope !== "specific") return state.games;
    const picked = state.picked || new Set();
    return state.games.filter((g) => picked.has(g.gamePk));
  }

  async function runSearch(scope) {
    if (!state.games) {
      try {
        state.games = await fetchRemainingHomeGames();
        renderGamePicker();
      } catch (err) {
        setStatus("Couldn't load the schedule: " + err.message, true);
        return;
      }
    }
    const qty = readQty(scope);
    state.lastQty = qty;
    const settings = loadSettings();
    const allGames = state.games;
    const games = gamesInScope(scope);

    if (!allGames.length) {
      setStatus("No remaining Yankees home games were found on the MLB schedule.", true);
      return;
    }
    if (!games.length) {
      setStatus("Pick at least one game to search.", true);
      return;
    }

    $$(".search-btn").forEach((b) => (b.disabled = true));
    setStatus(`Searching ${games.length} game${games.length > 1 ? "s" : ""} across ${window.PROVIDERS.length} marketplaces…`);

    try {
      // Provider adapters query all games; cached listings + face values too.
      const [cached, faces, ...results] = await Promise.allSettled([
        fetchCachedListings(qty),
        fetchFaceValues(),
        ...window.PROVIDERS.map((p) => p.search(allGames, qty, settings)),
      ]);

      const quotes = [];
      const failed = [];
      let cachedAt = null;

      const listings = cached.status === "fulfilled" ? cached.value : null;
      if (listings && Array.isArray(listings.quotes)) {
        quotes.push(...listings.quotes);
        cachedAt = listings.fetchedAt || null;
      }
      state.tmPromo = (listings && listings.tmPromo) || null;
      paintFreshness(listings && listings.sourceTimes);
      paintLastCollection(cachedAt);
      results.forEach((r, i) => {
        if (r.status === "fulfilled") quotes.push(...r.value);
        else {
          failed.push(window.PROVIDERS[i].name);
          console.error(window.PROVIDERS[i].name, r.reason);
        }
      });
      const faceMap = faces.status === "fulfilled" ? faces.value : {};

      render(allGames, games, quotes, qty, faceMap);

      let note = failed.length
        ? `Some sources failed and were skipped: ${failed.join(", ")}. `
        : "";
      if (cachedAt) {
        /* The "Last collection" line under the controls already states this. */
      } else if (settings.ghToken) {
        note +=
          "No collected prices loaded yet for this block size — tick " +
          "“Scrape new data” and press Search to run the scraper, then they'll " +
          "load here automatically. Store links below work either way.";
      } else {
        note +=
          "No collected prices are loaded yet for this block size. " +
          "The store links below still work.";
      }
      setStatus(note || null, !!failed.length);
    } catch (err) {
      console.error(err);
      setStatus("Search failed: " + err.message, true);
    } finally {
      $$(".search-btn").forEach((b) => (b.disabled = false));
    }
  }

  /* ------------------------------ rendering ------------------------------ */

  function fmtMoney(v) {
    return v == null
      ? "—"
      : "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // Whole-dollar money for the dense section table (no cents → thinner columns).
  function fmtMoney0(v) {
    return v == null ? "—" : "$" + Math.round(v).toLocaleString("en-US");
  }

  // Will a section code overflow the capped Section cell (→ ellipsis)? Measured
  // once with a canvas at the table font so we can left-justify only the
  // truncated codes and keep the short ones centered.
  let _codeCtx = null;
  function codeTruncated(text) {
    if (!_codeCtx) {
      _codeCtx = document.createElement("canvas").getContext("2d");
      _codeCtx.font =
        '14.72px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
    }
    return _codeCtx.measureText(String(text)).width > 72; // 4.5rem cap
  }

  function render(allGames, scopeGames, quotes, qty, faceMap) {
    const byGame = new Map(allGames.map((g) => [g.gamePk, g]));
    const scopeSet = new Set(scopeGames.map((g) => g.gamePk));

    renderSectionTable(scopeGames, scopeSet, quotes, qty, byGame, faceMap);
    renderGameTable(scopeGames, quotes);
  }

  // Normalize a stored section string to the classifier's canonical code, so a
  // face keyed under one marketplace's spelling ("020", "MAINDUGOUT220A") still
  // matches a row whose cheapest quote came from another ("20", "220A").
  function normSec(s) {
    try { return window.Sections.classify(s).code || ""; }
    catch (e) { return String(s == null ? "" : s).toUpperCase(); }
  }

  // Index the flat "gamePk|section" face store by canonical code:
  //   exact:       "gamePk|code"  -> disclosed face for that game
  //   sectionFace: "code"         -> median face across games (cross-game estimate)
  // Each face is also indexed under its base code with a trailing "W"
  // (wheelchair-accessible) stripped, so 235W inherits 235's face. Face varies
  // by game, so sectionFace is only an estimate — flagged when used.
  function buildFaceIndex(faceMap) {
    const exact = {}, bySec = {};
    for (const k in faceMap) {
      const i = k.indexOf("|");
      if (i < 0 || faceMap[k] == null) continue;
      const gp = k.slice(0, i), v = faceMap[k];
      const code = normSec(k.slice(i + 1));
      if (!code) continue;
      for (const c of new Set([code, code.replace(/W$/, "")])) {
        if (!c) continue;
        exact[`${gp}|${c}`] = v;
        (bySec[c] = bySec[c] || []).push(v);
      }
    }
    const sectionFace = {};
    for (const c in bySec) { const a = bySec[c].sort((x, y) => x - y); sectionFace[c] = a[Math.floor(a.length / 2)]; }
    return { exact, sectionFace };
  }

  // Prefer the EXACT game's disclosed face; else the section's cross-game median
  // (estimated:true → UI marks it "~"). Never fall back to the cheapest price
  // (that would stamp premium sections with the stadium minimum — absurd faces).
  function faceFor(faceIndex, gamePk, cls) {
    const codes = [cls.code, (cls.code || "").replace(/W$/, "")];
    for (const c of codes) { if (c && faceIndex.exact[`${gamePk}|${c}`] != null) return { value: faceIndex.exact[`${gamePk}|${c}`], estimated: false }; }
    for (const c of codes) { if (c && faceIndex.sectionFace[c] != null) return { value: faceIndex.sectionFace[c], estimated: true }; }
    return null;
  }

  function renderSectionTable(games, scopeSet, quotes, qty, byGame, faceMap) {
    const wrap = $("#section-results");
    const soonest = games[0]; // games are date-sorted; used for empty-row StubHub links
    const faceIndex = buildFaceIndex(faceMap); // normalized exact + cross-game estimate

    // SeatGeek labels the Center Field Sports Bar tables as bare "1".."4"
    // (elsewhere those numbers are field suites). Fold SeatGeek's 1-4 into CFSB
    // so they join the real CF Sports Bar row instead of phantom "Suite 1" rows.
    for (const q of quotes) {
      if (q.provider === "SeatGeek" && q.section != null &&
          /^0*[1-4]$/.test(String(q.section).trim())) {
        q.section = "CFSB";
      }
    }

    // Drop phantom sections. SeatGeek's section labels are the least reliable
    // (it has surfaced nonexistent main-bowl sections like 114 / 220). The
    // other sources cover the 100s–400s bowl densely, so a numbered bowl
    // section (num ≥ 100) that ONLY SeatGeek reports is almost certainly a
    // mislabel. Legends (< 100) and GA/SRO can legitimately be SeatGeek-only
    // (sold out elsewhere), so those are kept.
    const trustedCodes = new Set();
    for (const q of quotes) {
      if (q.section && q.provider !== "SeatGeek") { const c = normSec(q.section); if (c) trustedCodes.add(c); }
    }
    // Section numbers that don't exist at Yankee Stadium — the bleachers run
    // 202–238 with the Center Field Sports Bar between 238 and 202, so 201 and
    // 239 are never real. Drop them from any source (mislabels).
    const NONEXISTENT = new Set(["201", "239"]);
    const isPhantom = (q) => {
      if (!q.section) return false;
      const cls = window.Sections.classify(q.section);
      if (NONEXISTENT.has(cls.code)) return true;
      if (q.provider !== "SeatGeek") return false;
      return cls.num != null && cls.num >= 100 && !trustedCodes.has(cls.code);
    };

    // Union of every real section seen anywhere in the data (all games), so
    // sections with no block in the current scope still get a row + StubHub
    // link. Fold raw codes to canonical form to kill duplicates.
    const canon = new Map(); // code -> classified
    for (const q of quotes) {
      if (!q.section || isPhantom(q)) continue;
      const cls = window.Sections.classify(q.section);
      if (!cls.code) continue;
      if (!canon.has(cls.code)) canon.set(cls.code, cls);
    }

    if (!canon.size) {
      wrap.hidden = true;
      return;
    }

    // Cheapest in-scope block per canonical section.
    const best = new Map(); // code -> { q, cls }
    for (const q of quotes) {
      if (!q.section || q.price == null || isPhantom(q)) continue;
      if (!scopeSet.has(q.gamePk)) continue;
      const cls = window.Sections.classify(q.section);
      if (!cls.code) continue;
      const cur = best.get(cls.code);
      if (!cur || q.price < cur.q.price) best.set(cls.code, { q, cls });
    }

    // Per-game SeatGeek event URL, harvested from the SeatGeek quotes (the
    // adapter emits one per game — a real event page, or a search fallback).
    const sgUrlByGame = new Map();
    for (const q of quotes) {
      if (q.provider === "SeatGeek" && q.url && !sgUrlByGame.has(q.gamePk)) {
        sgUrlByGame.set(q.gamePk, q.url);
      }
    }
    const seatgeekLink = (g) =>
      (g && sgUrlByGame.get(g.gamePk)) ||
      "https://seatgeek.com/search?search=" +
        encodeURIComponent(`New York Yankees ${g ? g.opponent : ""} ${g ? g.dateShort : ""}`);

    const history = loadPriceHistory();
    const nextHistory = {};

    state.sectionRows = [...canon.values()].map((cls) => {
      const hit = best.get(cls.code);
      const q = hit ? hit.q : null;
      const game = q ? byGame.get(q.gamePk) : null;
      const faceHit = q ? faceFor(faceIndex, q.gamePk, cls) : null;
      const face = faceHit ? faceHit.value : null;
      const faceEstimated = !!(faceHit && faceHit.estimated);
      const price = q ? q.price : null;

      // Price-change arrow vs the previous run at this block size.
      const histKey = `${qty}|${cls.code}`;
      const prev = history[histKey];
      let trend = 0; // -1 down, +1 up, 0 same/new
      if (price != null && prev != null) {
        if (price < prev - 0.005) trend = -1;
        else if (price > prev + 0.005) trend = 1;
      }
      if (price != null) nextHistory[histKey] = price;

      // SeatGeek link: this game if we have one, else the soonest in scope.
      const linkGame = game || soonest;

      return {
        code: cls.code,
        display: cls.display || cls.code,
        cls,
        level: cls.level,
        location: cls.location,
        label: cls.label,
        num: cls.num,
        price,
        trend,
        total: price != null ? price * qty : null,
        face,
        faceEstimated,
        pctFace: price != null && face ? (price / face) * 100 : null,
        date: game ? game.dateUTC.getTime() : null,
        dateLabel: game ? game.displayET : "",
        opponent: game ? game.opponent : "",
        provider: q ? q.provider : "",
        promoApplied: !!(q && q.promoApplied),
        url: q ? q.url : "",
        seatgeek: linkGame ? seatgeekLink(linkGame) : "",
      };
    });

    savePriceHistory(nextHistory);

    // Seat-quality rank: fixed 1..N in the default seating order, so it stays
    // meaningful no matter how the table is currently sorted (and sorting by
    // the Rank column returns rows to seat-quality order).
    [...state.sectionRows]
      .sort((a, b) => cmpKey(a, b, "seating", true))
      .forEach((r, i) => { r.rank = i + 1; r.notRanked = bucketRank(r) >= 99; });

    const allInScope = state.games && games.length === state.games.length;
    const gs = games.length + " game" + (games.length > 1 ? "s" : "");
    const sub = $("#section-sub");
    sub.textContent =
      `Block of ${qty} ticket${qty > 1 ? "s" : ""}, ` +
      (allInScope ? `across all ${games.length} remaining game${games.length > 1 ? "s" : ""}`
                  : `across ${gs} selected`);
    // Show the promo badge only when a code actually discounted at least one
    // in-scope row — not merely because a code is set (it may not apply to these
    // games, or may have expired).
    if (state.tmPromo && state.sectionRows.some((r) => r.promoApplied)) {
      const badge = document.createElement("span");
      badge.className = "promo-badge";
      badge.textContent = "🎟 TM promo: " + state.tmPromo;
      badge.title = "Some Ticketmaster prices below reflect this promo / presale " +
        "code (marked 🎟). Others are standard prices where the code didn't apply.";
      sub.append(" ", badge);
    }
    buildFilterBar();
    sortAndPaintSections();
    wrap.hidden = false;
  }

  // Map a value to a green→red gradient across the visible [lo, hi] range:
  // low = green (cheapest / best), high = red (priciest / worst).
  function gradColor(v, lo, hi) {
    if (v == null) return "";
    let t = hi > lo ? (v - lo) / (hi - lo) : 0;
    t = Math.max(0, Math.min(1, t));
    const hue = 120 - 120 * t; // 120 green → 0 red
    return `hsl(${hue}, 70%, 38%)`;
  }

  // Home-plate proximity for a row: distance = |lastTwoDigits - 20|, and a
  // side flag so the higher-numbered side sorts first within a tie.
  function plateInfo(row) {
    // Center Field Sports Bar has no seat number; rank it right below 238/202
    // (both at |lastTwo-20| = 18) by giving it a hair more plate-distance.
    if (row.code === "CFSB") return { dist: 18.5, side: 1 };
    if (row.num == null) return null;
    const d = row.num % 100;
    return { dist: Math.abs(d - 20), side: d >= 20 ? 0 : 1 };
  }

  // Custom seating-order bucket for the default sort. Best views first:
  // Legends, then infield/outfield by deck interleaved as requested. Decks are
  // keyed off the numeric hundreds tier (100s/200s/300s/400s), so Bleachers
  // (201–204, 235–239) count as outfield 200s just like any other section.
  // Non-numbered sections (Suite, Audi Club, Standing Room, Other) sink to end.
  function bucketRank(row) {
    if (row.level === "Legends") return 0;
    // CFSB has no seat number but belongs with the 200s outfield (bucket 5),
    // sorted last within it via plateInfo's oversized distance.
    if (row.code === "CFSB") return 5;
    if (row.num != null) {
      const tier = Math.floor(row.num / 100); // 1=100s … 4=400s
      const inf = row.location === "Infield" || row.location === "Home Plate";
      if (tier === 1) return inf ? 1 : 3;
      if (tier === 2) return inf ? 2 : 5;
      if (tier === 3) return inf ? 4 : 7;
      if (tier === 4) return inf ? 6 : 8;
    }
    return 99;
  }

  // Compare two rows on one sort key, honouring direction. Nulls always sink
  // to the bottom regardless of direction so blank rows don't interleave.
  function cmpKey(a, b, key, asc) {
    if (key === "section") {
      const c = window.Sections.compare(a.cls, b.cls);
      return asc ? c : -c;
    }
    if (key === "level") {
      // Order by deck (Legends→Grandstand), not alphabetically.
      const wa = window.Sections.LEVEL_ORDER[a.level] ?? 99;
      const wb = window.Sections.LEVEL_ORDER[b.level] ?? 99;
      const c = wa < wb ? -1 : wa > wb ? 1 : 0;
      return asc ? c : -c;
    }
    if (key === "seating") {
      // Custom seating buckets first (Legends, infield/outfield decks), then
      // home-plate distance within each: |lastTwoDigits - 20|, higher side
      // winning ties (21 before 19), then section number.
      const ba = bucketRank(a), bb = bucketRank(b);
      let c;
      if (ba !== bb) {
        c = ba - bb;
      } else {
        const pa = plateInfo(a), pb = plateInfo(b);
        if (pa && pb) {
          c = pa.dist - pb.dist || pa.side - pb.side ||
              window.Sections.compare(a.cls, b.cls);
        } else if (pa) c = -1;
        else if (pb) c = 1;
        else c = window.Sections.compare(a.cls, b.cls);
      }
      return asc ? c : -c;
    }
    const va = a[key], vb = b[key];
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    const c = va < vb ? -1 : va > vb ? 1 : 0;
    return asc ? c : -c;
  }

  // Does a section row pass the active filters? Level/location filters only
  // apply when something is selected; a price filter also hides no-block rows
  // (they have no price to compare).
  function passesFilter(r) {
    const f = state.filters;
    if (f.levels.size && !f.levels.has(r.level)) return false;
    if (f.locs.size && !f.locs.has(r.location)) return false;
    if (f.minRank != null && !(r.rank >= f.minRank)) return false;
    if (f.maxRank != null && !(r.rank <= f.maxRank)) return false;
    // Compare against the whole-dollar price the table actually displays, so a
    // row shown as "$100" (really $100.40) isn't excluded by a max of 100.
    const shown = r.price == null ? null : Math.round(r.price);
    if (f.minPrice != null && (shown == null || shown < f.minPrice)) return false;
    if (f.maxPrice != null && (shown == null || shown > f.maxPrice)) return false;
    return true;
  }

  // Build the filter bar from the levels/locations present, preserving current
  // selections. Chips toggle a value; the price inputs bound the price column.
  function buildFilterBar() {
    const bar = $("#section-filters");
    if (!bar) return;
    // Close any open filter dropdown on an outside click — wired once.
    if (!buildFilterBar._wired) {
      buildFilterBar._wired = true;
      document.addEventListener("click", () =>
        bar.querySelectorAll(".fmenu").forEach((m) => (m.hidden = true)));
    }
    const rows = state.sectionRows || [];
    if (!rows.length) { bar.hidden = true; return; }
    const order = (window.Sections && window.Sections.LEVEL_ORDER) || {};
    const levels = [...new Set(rows.map((r) => r.level).filter(Boolean))]
      .sort((a, b) => ((order[a] ?? 99) - (order[b] ?? 99)));
    const locs = ["Home Plate", "Infield", "Outfield"].filter((l) => rows.some((r) => r.location === l));
    const f = state.filters;
    const setFor = (id) => (id === "level" ? f.levels : f.locs);
    const baseLabel = (id) => (id === "level" ? "Level" : "IF/OF");

    // A checkbox-dropdown filter: a button that expands a checkbox list; the
    // button shows a count and highlights when anything is selected.
    const dropdown = (id, opts) => {
      const set = setFor(id), n = set.size;
      return `<span class="fgroup fdrop">` +
        `<button type="button" class="fbtn${n ? " on" : ""}" data-drop="${id}">${baseLabel(id)}${n ? ` (${n})` : ""} ▾</button>` +
        `<div class="fmenu" data-menu="${id}" hidden>` +
          opts.map((l) =>
            `<label class="fopt"><input type="checkbox" data-drop="${id}" data-fval="${l}"${set.has(l) ? " checked" : ""}> ${l}</label>`).join("") +
        `</div></span>`;
    };
    const rangeGroup = (label, minId, maxId, minV, maxV) =>
      `<span class="fgroup"><span class="flabel">${label}</span>` +
        `<input type="number" id="${minId}" class="fnum" min="0" placeholder="min" value="${minV != null ? minV : ""}">` +
        `<span class="fdash">–</span>` +
        `<input type="number" id="${maxId}" class="fnum" min="0" placeholder="max" value="${maxV != null ? maxV : ""}"></span>`;

    bar.innerHTML =
      dropdown("level", levels) +
      dropdown("loc", locs) +
      rangeGroup("Rank", "frmin", "frmax", f.minRank, f.maxRank) +
      rangeGroup("Price/ea.", "fmin", "fmax", f.minPrice, f.maxPrice) +
      `<button type="button" id="fclear" class="fclear">Clear</button>`;
    bar.hidden = false;

    // Dropdown buttons: open one, closing any other.
    bar.querySelectorAll(".fbtn[data-drop]").forEach((btn) =>
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const menu = bar.querySelector(`.fmenu[data-menu="${btn.dataset.drop}"]`);
        const show = menu.hidden;
        bar.querySelectorAll(".fmenu").forEach((m) => (m.hidden = true));
        menu.hidden = !show;
      })
    );
    bar.querySelectorAll(".fmenu").forEach((m) => m.addEventListener("click", (e) => e.stopPropagation()));
    bar.querySelectorAll(".fmenu input[type=checkbox]").forEach((cb) =>
      cb.addEventListener("change", () => {
        const id = cb.dataset.drop, set = setFor(id);
        if (cb.checked) set.add(cb.dataset.fval); else set.delete(cb.dataset.fval);
        const btn = bar.querySelector(`.fbtn[data-drop="${id}"]`);
        btn.textContent = `${baseLabel(id)}${set.size ? ` (${set.size})` : ""} ▾`;
        btn.classList.toggle("on", set.size > 0);
        sortAndPaintSections();
      })
    );
    const wireNum = (id, key) => {
      const el = $("#" + id);
      if (el) el.addEventListener("input", () => {
        const v = parseFloat(el.value);
        f[key] = isFinite(v) ? v : null;
        sortAndPaintSections();
      });
    };
    wireNum("frmin", "minRank"); wireNum("frmax", "maxRank");
    wireNum("fmin", "minPrice"); wireNum("fmax", "maxPrice");
    const clr = $("#fclear");
    if (clr) clr.addEventListener("click", () => {
      state.filters = { levels: new Set(), locs: new Set(), minPrice: null, maxPrice: null, minRank: null, maxRank: null };
      buildFilterBar();
      sortAndPaintSections();
    });
  }

  // Mark the header of the current sort column with a ▲/▼ arrow so it's clear
  // which column a table is sorted by, and in which direction. Works for either
  // table via its sort-key attribute.
  function paintSortIndicators(sel, attr, key, asc) {
    $$(sel).forEach((th) => {
      if (!th.dataset.label) th.dataset.label = th.textContent.replace(/\s*[▲▼]\s*$/, "").trim();
      const active = th.getAttribute(attr) === key;
      th.classList.toggle("sorted", active);
      th.setAttribute("aria-sort", active ? (asc ? "ascending" : "descending") : "none");
      th.innerHTML = th.dataset.label +
        (active ? ` <span class="sort-arrow">${asc ? "▲" : "▼"}</span>` : "");
    });
  }

  function sortAndPaintSections() {
    const primary = state.sortKeys[0] || {};
    paintSortIndicators("#section-table th[data-sort]", "data-sort", primary.key, primary.asc);
    const rows = state.sectionRows.filter(passesFilter);

    // Walk the sort keys most-significant first; the first that separates the
    // two rows wins, so earlier sorts act as tiebreakers for later ones.
    rows.sort((a, b) => {
      for (const s of state.sortKeys) {
        const c = cmpKey(a, b, s.key, s.asc);
        if (c) return c;
      }
      return 0;
    });

    // % of face gradient bounds across rows that have a value.
    const pcts = rows.map((r) => r.pctFace).filter((v) => v != null);
    const lo = pcts.length ? Math.min(...pcts) : 0;
    const hi = pcts.length ? Math.max(...pcts) : 1;

    // Price-per-ticket gradient bounds across rows that have a price.
    const prices = rows.map((r) => r.price).filter((v) => v != null);
    const plo = prices.length ? Math.min(...prices) : 0;
    const phi = prices.length ? Math.max(...prices) : 1;

    const tbody = $("#section-table tbody");
    tbody.innerHTML = "";
    for (const r of rows) {
      const tr = document.createElement("tr");

      // Cap the code so a rare long non-numeric code (e.g. "TERRACEDUGOUT3")
      // can't widen the whole column; the full value stays available on hover.
      const sectionCell =
        `<td class="sec${codeTruncated(r.display) ? " lj" : ""}">` +
        `<span class="sec-code" title="${r.display}">${r.display}</span>` +
        (r.cls.obstructed ? ' <span class="obstructed">obstructed</span>' : "") +
        `</td>`;

      // Level badge in its own sortable column. Abbreviate the long ones so the
      // badge (and column) stay tight; full name is on the tooltip.
      const levelAbbr = { "Standing Room": "SR" };
      const levelText = levelAbbr[r.level] || r.level;
      const levelCell =
        `<td><span class="badge lvl-${r.level.replace(/\s/g, "")}" title="${r.level}">${levelText}</span></td>`;

      // Own column so it can be sorted; abbreviated label, full word as tooltip.
      const LOC_ABBR = { "Home Plate": "HP", "Infield": "IF", "Outfield": "OF" };
      const locCell = r.location
        ? `<td><span class="badge loc-${r.location.replace(/\s/g, "")}" title="${r.location}">` +
          `${LOC_ABBR[r.location] || r.location}</span></td>`
        : `<td class="na">—</td>`;

      // Non-seating rows (suites, GA/SRO, unnumbered "Other") show "NR" instead
      // of a number; every real bowl section (Legends→Grandstand, incl. the
      // 400s) always gets its seat-quality rank. Sorting still uses r.rank.
      const rankCell = `<td class="rank">${r.notRanked ? "NR" : r.rank}</td>`;

      if (r.price == null) {
        tr.innerHTML =
          rankCell +
          sectionCell +
          levelCell +
          locCell +
          `<td class="na noblock" colspan="6"></td>`;
      } else {
        // The arrow alone carries the up/down colour; the price value itself is
        // painted on a green→red gradient (cheapest green, priciest red).
        const arrow =
          r.trend < 0 ? '<span class="trend down">▼</span>'
          : r.trend > 0 ? '<span class="trend up">▲</span>'
          : "";
        const priceStyle = ` style="color:${gradColor(r.price, plo, phi)}"`;
        const pctStyle = r.pctFace != null
          ? ` style="color:${gradColor(r.pctFace, lo, hi)};font-weight:700"`
          : "";
        const pctText = r.pctFace != null ? Math.round(r.pctFace) + "%" : "—";
        tr.innerHTML =
          rankCell +
          sectionCell +
          levelCell +
          locCell +
          `<td class="price">${arrow}<span${priceStyle}>${fmtMoney0(r.price)}</span></td>` +
          `<td${r.faceEstimated ? ' class="face-est" title="Estimated from another game — face value varies by game"' : ""}>` +
            `${r.face == null ? "—" : (r.faceEstimated ? "~" : "") + fmtMoney0(r.face)}</td>` +
          `<td${pctStyle}>${r.faceEstimated && r.pctFace != null ? "~" : ""}${pctText}</td>` +
          `<td>${r.dateLabel}</td>` +
          `<td>${r.opponent}</td>` +
          `<td>${r.url
            ? `<a href="${r.url}" target="_blank" rel="noopener">${r.provider} ↗</a>`
            : r.provider}${r.promoApplied
            ? ` <span class="promo-mark" title="Price reflects the '${state.tmPromo}' promo / presale code">🎟</span>`
            : ""}</td>`;
      }
      tbody.appendChild(tr);
    }
  }

  function renderGameTable(games, quotes) {
    // Provider columns ordered alphabetically by site name.
    const providerNames = window.PROVIDERS.map((p) => p.name)
      .sort((a, b) => a.localeCompare(b));

    const byGameProvider = new Map();
    for (const q of quotes) {
      const key = q.gamePk + "|" + q.provider;
      const prev = byGameProvider.get(key);
      if (q.price == null) {
        if (!prev) byGameProvider.set(key, q);
      } else if (!prev || prev.price == null || q.price < prev.price) {
        byGameProvider.set(key, q);
      }
    }

    // Header: Date | Game | <providers…>, all sortable (data-gsort).
    const head = $("#game-head");
    head.innerHTML =
      '<th data-gsort="date">Date &amp; time</th><th data-gsort="game">Game</th>' +
      providerNames.map((n) => `<th data-gsort="prov:${n}">${n}</th>`).join("");

    // Keep what paintGameRows needs so header clicks can re-sort in place.
    state.gameCtx = { games, providerNames, byGameProvider };
    paintGameRows();
    $("#game-results").hidden = false;
  }

  function paintGameRows() {
    const ctx = state.gameCtx;
    if (!ctx) return;
    const { games, providerNames, byGameProvider } = ctx;
    const { key, asc } = state.gameSort;
    paintSortIndicators("#game-head th[data-gsort]", "data-gsort", key, asc);
    const priceOf = (g, name) => {
      const q = byGameProvider.get(g.gamePk + "|" + name);
      return q && q.price != null ? q.price : null;
    };

    const rows = [...games].sort((a, b) => {
      let va, vb;
      if (key === "game") { va = a.opponent; vb = b.opponent; }
      else if (key && key.indexOf("prov:") === 0) {
        const n = key.slice(5); va = priceOf(a, n); vb = priceOf(b, n);
      } else { va = a.dateUTC.getTime(); vb = b.dateUTC.getTime(); }
      if (va == null && vb == null) return 0;
      if (va == null) return 1;   // no price sinks regardless of direction
      if (vb == null) return -1;
      const c = va < vb ? -1 : va > vb ? 1 : 0;
      return asc ? c : -c;
    });

    const tbody = $("#game-table tbody");
    tbody.innerHTML = "";
    for (const g of rows) {
      const cells = providerNames.map((name) => {
        const q = byGameProvider.get(g.gamePk + "|" + name);
        if (!q) return `<td class="na">—</td>`;
        const label = q.price != null ? fmtMoney0(q.price) : "search ↗";
        const cls = q.price != null ? "price" : "";
        if (!q.url) return `<td class="${cls}">${label}</td>`;
        return `<td class="${cls}"><a href="${q.url}" target="_blank" rel="noopener">${label}</a></td>`;
      });
      const tr = document.createElement("tr");
      tr.innerHTML =
        `<td>${g.displayET}</td><td>vs ${g.opponent}</td>` + cells.join("");
      tbody.appendChild(tr);
    }
  }

  /* --------------------------- game picker ------------------------------ */

  function renderGamePicker() {
    const host = $("#game-list");
    if (!state.games) return;
    if (!state.picked) state.picked = new Set(state.games.map((g) => g.gamePk));
    host.innerHTML = "";
    for (const g of state.games) {
      const id = "game-" + g.gamePk;
      const row = document.createElement("label");
      row.className = "game-opt";
      // Date/time on top, team underneath — narrower cards, more per row.
      row.innerHTML =
        `<input type="checkbox" id="${id}" value="${g.gamePk}" ` +
        `${state.picked.has(g.gamePk) ? "checked" : ""}>` +
        `<span class="g-meta">` +
        `<span class="g-date">${g.displayET}</span>` +
        `<span class="g-opp">vs ${g.opponent}</span>` +
        `</span>`;
      row.querySelector("input").addEventListener("change", (e) => {
        if (e.target.checked) state.picked.add(g.gamePk);
        else state.picked.delete(g.gamePk);
        syncSelectAll();
      });
      host.appendChild(row);
    }
    // Column-major fill: N rows so the games flow down each column, wrapping
    // to the next column, capped at ~5 columns wide.
    const rows = Math.max(1, Math.ceil(state.games.length / 5));
    host.style.gridTemplateRows = `repeat(${rows}, auto)`;
    syncSelectAll();
  }

  // Keep the master "Select all" checkbox in sync: checked when all picked,
  // unchecked when none, indeterminate in between.
  function syncSelectAll() {
    const cb = $("#pick-all-cb");
    if (!cb || !state.games) return;
    const total = state.games.length;
    const n = state.picked ? state.picked.size : 0;
    cb.checked = n === total && total > 0;
    cb.indeterminate = n > 0 && n < total;
  }

  function setAllPicked(on) {
    if (!state.games) return;
    state.picked = new Set(on ? state.games.map((g) => g.gamePk) : []);
    $$("#game-list input[type=checkbox]").forEach((cb) => (cb.checked = on));
    syncSelectAll();
  }

  /* ------------------------------- tabs --------------------------------- */

  function selectTab(name) {
    $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
    $("#panel-all").hidden = name !== "all";
    $("#panel-specific").hidden = name !== "specific";
    $("#panel-settings").hidden = name !== "settings";
    // Results hide on the Settings tab (settings only), reappear elsewhere.
    const showResults = name !== "settings";
    const secHas = $("#section-table tbody").children.length > 0;
    const gameHas = $("#game-table tbody").children.length > 0;
    $("#section-results").hidden = !(showResults && secHas);
    $("#game-results").hidden = !(showResults && gameHas);
  }

  /* --------------------------- stadium map ------------------------------ */

  const MAP_IMG =
    "https://dvvwrk0u94pdu.cloudfront.net/seatingcharts/yankee-seating-chart-1299x1261.jpeg";

  function openMap() {
    const holder = $("#map-holder");
    if (!holder.querySelector("img")) {
      holder.innerHTML =
        `<img src="${MAP_IMG}" alt="Yankee Stadium seating chart" ` +
        `class="map-img" loading="lazy">`;
    }
    $("#map-modal").hidden = false;
  }
  function closeMap() {
    $("#map-modal").hidden = true;
  }

  /* -------------------------------- wiring ------------------------------- */

  document.addEventListener("DOMContentLoaded", () => {
    const s = loadSettings();
    $("#sg-client").value = s.sgClientId || "";
    $("#tm-promo").value = s.promoCode || "";
    $("#gh-token").value = s.ghToken || "";

    $$(".tab").forEach((t) =>
      t.addEventListener("click", () => selectTab(t.dataset.tab))
    );

    $$(".search-btn").forEach((b) =>
      b.addEventListener("click", () => startSearch(b.dataset.scope))
    );
    $$(".qty").forEach((el) =>
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          const scope = el.id === "qty-specific" ? "specific" : "all";
          startSearch(scope);
        }
      })
    );

    $("#save-settings").addEventListener("click", saveSettings);
    syncRefreshVisibility();

    // When the browser collector finishes its marketplace scrape (fired by the
    // userscript), reload prices so the fresh numbers show without another click.
    window.addEventListener("yk-collector-done", (e) => {
      const d = e && e.detail;
      const tallZero = d && !d.total;
      setStatus(
        tallZero
          ? "Marketplace collection finished but returned nothing — loading what's available."
          : "Marketplace collection finished — loading fresh prices…"
      );
      runSearch(state.scrapeScope || "all");
    });

    $("#pick-all-cb").addEventListener("change", (e) => setAllPicked(e.target.checked));

    $("#open-map").addEventListener("click", (e) => { e.preventDefault(); openMap(); });
    // The pop-out icon opens the same map image in a new tab (one source of URL).
    $("#open-map-tab").href = MAP_IMG;
    $("#map-close").addEventListener("click", closeMap);
    $("#map-modal").addEventListener("click", (e) => {
      if (e.target.id === "map-modal") closeMap();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeMap();
    });

    $$("#section-table th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.dataset.sort;
        const primary = state.sortKeys[0];
        if (primary && primary.key === key) {
          // Re-clicking the primary column just flips its direction.
          primary.asc = !primary.asc;
        } else {
          // Make this column primary; keep the others as tiebreakers below it
          // (dropping any stale copy of this key) so the previous sort holds.
          state.sortKeys = [
            { key, asc: true },
            ...state.sortKeys.filter((s) => s.key !== key),
          ];
        }
        if (state.sectionRows.length) sortAndPaintSections();
      });
    });

    // Per-game table sorting. Headers are rebuilt each render, so delegate the
    // click on the header row rather than binding each <th>.
    $("#game-head").addEventListener("click", (e) => {
      const th = e.target.closest("th[data-gsort]");
      if (!th) return;
      const key = th.dataset.gsort;
      if (state.gameSort.key === key) state.gameSort.asc = !state.gameSort.asc;
      else state.gameSort = { key, asc: true };
      paintGameRows();
    });

    // Populate the game picker up front so the "specific" tab is usable, then
    // auto-run a search so a fresh visitor sees the latest collected prices
    // immediately — no click and no access key required.
    fetchRemainingHomeGames()
      .then((games) => {
        state.games = games;
        renderGamePicker();
        return runSearch("all");
      })
      .catch((err) => {
        $("#game-list").textContent = "Couldn't load games: " + err.message;
      });
  });
})();
