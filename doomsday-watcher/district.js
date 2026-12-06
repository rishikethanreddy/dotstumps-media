/*
 * Showtime Sniper — District (district.in, Zomato) support.
 * Pure functions + site constants. Loaded by the service worker, the District
 * content script, the panel and the Node unit tests.
 *
 * Everything here was learned from the live site on 2026-12-05 (read-only recon):
 *  - Cinema page  https://www.district.in/movies/<slug>-CD<cinemaId>[?fromdate=YYYY-MM-DD]
 *    is a Next.js page whose server-rendered <script id="__NEXT_DATA__"> holds
 *    props.pageProps.data.serverState["<cinemaId>[<date>]"] = {
 *      serverTime, data:{sessionDates:[…]}, meta:{cinema, movies:[{id,label,lang,contentId,frmtId}], groupedMovies},
 *      pageData:{sessions:[{sid,cid,mid,fid,showDate,showTimeLocal,showTimeText,audi,premiumLabel,lang,scrnFmt,statusColor,avail,areas}]},
 *      arrangedSessions:[{entityName, sessions:[… + encSessionId]}] }
 *    A date that is not open yet returns empty sessions (sessionDates lists the open dates).
 *    The page also carries schema.org ScreeningEvent JSON-LD with the seat-layout URL (no screen/language).
 *  - Seat layout  /movies/seat-layout/<fid lower>?encsessionid=<cid>-<sid>-<mid lower>-<fid lower>&fromdate=…&freeseating=false&fromsessions=true&type=CINEMAS&contentid=<contentId>
 *    The map is fetched client-side: POST https://api.edition.in/gw/consumer/movies/v1/select-seat →
 *    seatLayout.colAreas = {intMinSeatId,intMaxSeatId, objArea:[{AreaDesc,AreaCode,AreaNum,objRow:[{GridRowId,PhyRowId:"F-",objSeat:[{GridSeatNum,SeatStatus,displaySeatNumber}]}]}]}
 *    SeatStatus "0" = available, "1" = blocked/booked, 1000 wheelchair, 1001 companion, 1002 unavailable.
 *    Seats are DOM elements (not canvas) with aria-labels built by the site's bundle:
 *      "available seat, class ELITE, row F-, column 12, price 130 "
 *      "unavailable seat, class ELITE, row E-, column 3"
 *      "selected class ELITE, row F-, column 12 price 130"
 *    where column = GridSeatNum - minGridSeatNum + 1 (aisles are real gaps in the column numbers).
 *  - Footer button "Proceed" → (login if needed) → set-seat → /movies/order-review/<fid>?encsessionid=… (bill + Pay button).
 *    Sniper stops on order-review and never clicks anything there.
 */
(function (g) {
  const DC = {
    origin: 'https://www.district.in',
    seatMapApi: 'https://api.edition.in/gw/consumer/movies/v1/select-seat',
    pageTypes: [
      ['orderReview', /\/movies\/order-review(-premiere)?\//i],
      ['payment', /\/(payment|payments|checkout|pay)(\/|\?|$)/i],
      ['order', /\/movies\/order\//i],
      ['seatLayout', /\/movies\/seat-layout\//i],
      ['fnb', /food-and-beverages/i],
      ['cinema', /\/movies\/[a-z0-9-]+-CD\d+/i],
      ['movie', /\/movies\/[a-z0-9-]+-MV\d+/i],
    ],
    stopPages: ['orderReview', 'payment', 'order'],
    re: {
      cinemaId: /-CD(\d+)(?:[/?#]|$)/i,
      // seat aria-labels (verbatim from the site bundle)
      seatAvail: /^\s*(available|unavailable)\s*seat,\s*class\s+(.*?),\s*row\s+(.+?),\s*column\s+(\d+)(?:,\s*price\s+([\d.]+))?/i,
      seatSelected: /^\s*selected\s+class\s+(.*?),\s*row\s+(.+?),\s*column\s+(\d+)(?:\s+price\s+([\d.]+))?/i,
      time12: /\b(0?[1-9]|1[0-2]):([0-5]\d)\s?(AM|PM)\b/i,
      proceed: /^\s*(proceed|book \d+ tickets?|book tickets)\s*$/i,
      skip: /^\s*skip\s*$/i,
      dialogOk: /^\s*(got it|okay|ok|continue|continue booking|i understand|i agree|accept|agree|understood)\s*$/i,
      login: /(log ?in|sign ?in|enter (your )?(mobile|phone)|mobile number|phone number|verify otp|enter otp|continue with (google|email|phone))/i,
      // never click these anywhere
      forbidden: /(\bpay\b|payment|place order|upi|net ?banking|credit card|debit card|wallet|confirm (and|&) pay|complete booking)/i,
    },
    defaults: {
      cinemaUrl: 'https://www.district.in/movies/galaxy-cinemas-g-xl-rgb-laser-dolby-atmos-new-thiruvalam-road-vellore-CD1012280',
      movie: 'Avengers: Doomsday',
      contentId: '176735',
      date: '2026-12-17',
      earliest: '12:00',
      screen: 'G[XL]',
      language: 'English',
      tickets: 4,
      intervalSec: 60,
      rowOrder: 'auto',      // auto | firstIsBack | firstIsFront
      targetBack: 0.65,      // 65 % of the way back from the screen
      bandLow: 0.60, bandHigh: 0.70,
      minBack: 0.25,         // never the front quarter of the hall
      maxEdge: 0.80,         // block centre must sit within 80 % of the half-width from the hall centre
    },
  };

  /* ---------------------------------------------------------------- utils */
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const simp = (s) => norm(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

  function pageType(url) {
    for (const [t, re] of DC.pageTypes) if (re.test(String(url || ''))) return t;
    return 'other';
  }
  const isStopPage = (url) => DC.stopPages.includes(pageType(url));

  /** May automation click an element with this text on this URL? */
  function canClick(url, text) {
    const t = pageType(url);
    if (DC.stopPages.includes(t)) return false;
    const s = norm(text);
    if (DC.re.forbidden.test(s)) return false;
    return true;
  }

  function cinemaIdFromUrl(url) { const m = String(url || '').match(DC.re.cinemaId); return m ? m[1] : null; }
  function cinemaDateUrl(cinemaUrl, date) {
    const u = String(cinemaUrl || '').split('#')[0].replace(/[?&]fromdate=[^&]*/i, '').replace(/\?$/, '');
    return date ? u + (u.includes('?') ? '&' : '?') + 'fromdate=' + date : u;
  }

  /** "15:15" | "03:15 PM" | "2026-12-05T15:15:00" → minutes after midnight */
  function minutes(t) {
    const s = String(t || '');
    let m = s.match(/\dT(\d{2}):(\d{2})/);
    if (m) return +m[1] * 60 + +m[2];
    m = s.match(DC.re.time12);
    if (m) { let h = +m[1] % 12; if (/pm/i.test(m[3])) h += 12; return h * 60 + +m[2]; }
    m = s.match(/^(\d{1,2}):(\d{2})$/);
    if (m) return +m[1] * 60 + +m[2];
    return NaN;
  }
  function fmtTime(mins) { const h = Math.floor(mins / 60), m = mins % 60; return `${String(((h + 11) % 12) + 1).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; }

  /** Now in IST, independent of the machine's clock zone. */
  function istNow(d) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d || new Date());
    const o = Object.fromEntries(p.map((x) => [x.type, x.value]));
    return { date: `${o.year}-${o.month}-${o.day}`, minutes: (+o.hour % 24) * 60 + +o.minute };
  }
  function addDays(date, n) { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

  /* ------------------------------------------------------- cinema parser */
  function extractNextData(html) {
    const m = String(html || '').match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (_) { return null; }
  }

  /** Pick the serverState entry for this cinema/date out of __NEXT_DATA__. */
  function cinemaStateFromNextData(nd, date) {
    const pp = nd && nd.props && nd.props.pageProps;
    if (!pp) return null;
    const pools = [];
    if (pp.data && pp.data.serverState) pools.push(pp.data.serverState);
    const ms = pp.initialState && pp.initialState.movies;
    if (ms && ms.cinemaSessions) pools.push(ms.cinemaSessions);
    for (const pool of pools) {
      const keys = Object.keys(pool || {});
      const k = (date && keys.find((x) => x.endsWith(date))) || keys.find((x) => /^\d+$/.test(x)) || keys[0];
      if (k && pool[k] && (pool[k].pageData || pool[k].arrangedSessions || pool[k].meta)) return { key: k, state: pool[k], cinemaName: pp.data && pp.data.cinemaName, cinemaId: pp.data && pp.data.cinemaId };
    }
    return null;
  }

  function encSessionId(s) {
    return [s.cid, s.sid, String(s.mid || '').toLowerCase(), String(s.fid || s.entityDataCode || '').toLowerCase()].join('-');
  }

  function seatLayoutUrl(s) {
    const fid = String(s.fid || '').toLowerCase();
    const enc = s.encSessionId || encSessionId(s);
    return `${DC.origin}/movies/seat-layout/${encodeURIComponent(fid).replace(/%7E/gi, '~')}?encsessionid=${enc}${s.date ? `&fromdate=${s.date}` : ''}&freeseating=${s.freeSeating ? 'true' : 'false'}&fromsessions=true&type=CINEMAS${s.contentId ? `&contentid=${s.contentId}` : ''}`;
  }

  /**
   * A District cinema-sessions state object (from __NEXT_DATA__ or from the
   * same-shaped JSON the page's own API returns) → normalised sessions.
   */
  function sessionsFromState(state) {
    if (!state) return { sessionDates: [], sessions: [] };
    const meta = state.meta || {};
    const byMid = {};
    for (const m of meta.movies || []) byMid[String(m.id).toUpperCase()] = m;
    const byContent = {};
    for (const gm of meta.groupedMovies || []) byContent[String(gm.contentId)] = gm;
    let raw = (state.pageData && Array.isArray(state.pageData.sessions) && state.pageData.sessions) || [];
    const titleByEnc = {};
    for (const a of state.arrangedSessions || []) for (const s of a.sessions || []) titleByEnc[s.sid] = a.entityName;
    if (!raw.length) raw = (state.arrangedSessions || []).flatMap((a) => (a.sessions || []).map((s) => ({ ...s, __title: a.entityName })));
    const sessions = raw.map((s) => {
      const mv = byMid[String(s.mid || '').toUpperCase()] || {};
      const contentId = String(s.contentId || mv.contentId || '');
      const gm = byContent[contentId] || {};
      const out = {
        sid: s.sid, cid: s.cid, mid: s.mid, fid: s.fid || s.mcd, pid: s.pid,
        contentId, title: norm(s.__title || titleByEnc[s.sid] || gm.label || gm.name || mv.label || mv.name || ''),
        lang: norm(s.lang || mv.lang || ''), date: s.showDate || String(s.showTimeLocal || '').slice(0, 10),
        time: norm(s.showTimeText) || fmtTime(minutes(s.showTimeLocal)), minutes: minutes(s.showTimeLocal || s.showTimeText),
        screen: norm(s.premiumLabel || ''), audi: norm(s.audi || ''), format: s.scrnFmt || mv.scrnFmt || '',
        status: s.statusColor || '', soldOut: s.statusColor === 'D', avail: s.avail, total: s.total,
        areas: (s.areas || []).map((a) => ({ code: String(a.code), label: a.label, price: a.price, avail: a.sAvail })),
        freeSeating: !!s.freeSeating,
      };
      out.encSessionId = s.encSessionId || encSessionId(out);
      out.url = seatLayoutUrl(out);
      return out;
    }).filter((s) => s.sid && !isNaN(s.minutes));
    sessions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.minutes - b.minutes));
    return { sessionDates: (state.data && state.data.sessionDates) || [], sessions, serverTime: state.serverTime || null, cinema: meta.cinema || null };
  }

  /** schema.org ScreeningEvent JSON-LD → sessions without screen/language (fallback only). */
  function sessionsFromJsonLd(html) {
    const out = [];
    const re = /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
      let j; try { j = JSON.parse(m[1]); } catch (_) { continue; }
      for (const e of [].concat(j)) {
        if (!e || e['@type'] !== 'ScreeningEvent') continue;
        const sd = String(e.startDate || '');
        const dm = sd.match(/(\d{4}-\d{2}-\d{2})/);
        const mins = minutes(sd);
        const url = e.offers && e.offers.url;
        if (!dm || isNaN(mins) || !url) continue;
        const enc = (url.match(/encsessionid=([^&]+)/) || [])[1] || '';
        out.push({
          sid: enc.split('-')[1] || enc, title: norm(String(e.name || '').replace(/\s*\((2D|3D|IMAX[^)]*|4DX[^)]*|[^)]*)\)\s*$/i, '')),
          date: dm[1], time: fmtTime(mins), minutes: mins, lang: '', screen: '', audi: '', format: e.videoFormat || '',
          status: /SoldOut/i.test((e.offers && e.offers.availability) || '') ? 'D' : '', soldOut: /SoldOut/i.test((e.offers && e.offers.availability) || ''),
          contentId: (url.match(/contentid=(\d+)/) || [])[1] || '', encSessionId: enc, url: url.replace(/\\u0026/g, '&'), areas: [], jsonLdOnly: true,
        });
      }
    }
    return out;
  }

  /** Cinema page HTML (optionally ?fromdate=) → {ok, source, cinemaId, cinemaName, sessionDates, sessions} */
  function parseCinemaHtml(html, date) {
    const nd = extractNextData(html);
    const cs = nd && cinemaStateFromNextData(nd, date);
    if (cs) {
      const r = sessionsFromState(cs.state);
      return { ok: true, source: 'next_data', cinemaId: String(cs.cinemaId || (r.cinema && r.cinema.id) || ''), cinemaName: cs.cinemaName || (r.cinema && r.cinema.name) || '', ...r };
    }
    const ld = sessionsFromJsonLd(html);
    if (ld.length) return { ok: true, source: 'json_ld', cinemaId: '', cinemaName: '', sessionDates: [...new Set(ld.map((s) => s.date))], sessions: ld, partial: true };
    return { ok: false, source: null, sessionDates: [], sessions: [], error: nd ? 'No cinema sessions in page data' : 'No __NEXT_DATA__ / JSON-LD in page' };
  }

  /* --------------------------------------------------------------- match */
  function movieMatches(s, cfg) {
    if (cfg.contentId && s.contentId && String(s.contentId) === String(cfg.contentId)) return true;
    const want = simp(cfg.movie);
    if (!want) return true;
    const have = simp(s.title);
    if (!have) return false;
    if (have.includes(want) || want.includes(have)) return true;
    // every significant word of the wanted title (e.g. "doomsday") present
    const words = want.split(' ').filter((w) => w.length > 2 && !['the', 'and'].includes(w));
    return words.length > 0 && words.every((w) => have.split(' ').includes(w));
  }
  function screenMatches(s, kw) {
    const k = norm(kw).toUpperCase();
    if (!k) return true;
    return (s.screen + ' | ' + s.audi).toUpperCase().includes(k);
  }
  function langMatches(s, lang) {
    const l = simp(lang);
    if (!l || l === 'any') return true;
    return simp(s.lang) === l || simp(s.lang).startsWith(l);
  }

  /**
   * Decide what the watcher should do with the parsed page.
   * cfg = {movie, contentId, date, earliest:'12:00', screen:'G[XL]', language:'English', tickets}
   * opts = {now: {date, minutes} in IST, minLeadMin}
   * → {status, show?, shows, languages?, message}
   *   status: dateNotOpen | filmNotListed | noQualifying | otherLanguageOnly | soldOut | match | parseError
   */
  function evaluate(parsed, cfg, opts) {
    opts = opts || {};
    if (!parsed || !parsed.ok) return { status: 'parseError', shows: [], message: (parsed && parsed.error) || 'Could not read the page' };
    const date = cfg.date;
    const onDate = parsed.sessions.filter((s) => s.date === date);
    if (!onDate.length) {
      const open = (parsed.sessionDates || []).includes(date);
      return { status: 'dateNotOpen', shows: [], message: open ? `No shows listed on ${date} yet` : `Bookings not open for ${date} (open dates: ${(parsed.sessionDates || []).join(', ') || 'none'})` };
    }
    const film = onDate.filter((s) => movieMatches(s, cfg));
    if (!film.length) return { status: 'filmNotListed', shows: [], message: `${date} is open but "${cfg.movie}" is not listed yet (${[...new Set(onDate.map((s) => s.title))].join(', ')})` };
    const earliest = minutes(cfg.earliest || '00:00');
    const now = opts.now;
    const lead = opts.minLeadMin == null ? 10 : opts.minLeadMin;
    const timeOk = (s) => s.minutes >= earliest && !(now && now.date === date && s.minutes < now.minutes + lead);
    const screenKnown = film.some((s) => s.screen || s.audi);
    const onScreen = film.filter((s) => (screenKnown ? screenMatches(s, cfg.screen) : !norm(cfg.screen)));
    const qual = onScreen.filter(timeOk);
    const desc = (list) => list.map((s) => `${s.time} ${s.screen || s.audi || '?'} ${s.lang || ''}`.trim()).join('; ');
    if (!qual.length) {
      return { status: 'noQualifying', shows: film, message: `"${cfg.movie}" is open on ${date} but no ${cfg.screen || ''} show at/after ${fmtTime(earliest)} yet — listed: ${desc(film)}${screenKnown ? '' : ' (screen not in page data)'}` };
    }
    const inLang = qual.filter((s) => langMatches(s, cfg.language) || (!s.lang && s.jsonLdOnly));
    if (!inLang.length) {
      const languages = [...new Set(qual.map((s) => s.lang).filter(Boolean))];
      return { status: 'otherLanguageOnly', shows: qual, languages, message: `Only ${languages.join('/')} ${cfg.screen} shows at/after ${fmtTime(earliest)} (no ${cfg.language}) — not booking: ${desc(qual)}` };
    }
    const avail = inLang.filter((s) => !s.soldOut);
    if (!avail.length) return { status: 'soldOut', shows: inLang, message: `All qualifying shows are sold out: ${desc(inLang)}` };
    avail.sort((a, b) => a.minutes - b.minutes);
    const show = avail[0];
    return { status: 'match', show, shows: avail, message: `${show.title} · ${show.time} · ${show.screen || show.audi} · ${show.lang}` };
  }

  /** "Test now": earliest upcoming show of ANY film (prefer the screen keyword) on the first date that has one. */
  function pickTestShow(parsed, cfg, now, leadMin) {
    if (!parsed || !parsed.ok) return null;
    const lead = leadMin == null ? 15 : leadMin;
    const up = parsed.sessions.filter((s) => !s.soldOut && (s.date > now.date || (s.date === now.date && s.minutes >= now.minutes + lead)));
    if (!up.length) return null;
    const first = up[0].date;
    const day = up.filter((s) => s.date === first);
    return day.find((s) => screenMatches(s, cfg.screen)) || day[0];
  }

  /* ------------------------------------------------- seat-layout model */
  const PREMIUM_WORDS = /(plus|premium|recliner|gold|platinum|balcony|luxe|prime|royal|vip|club|diamond|executive)/i;

  /**
   * Decide which end of the rendered row list is the back of the hall.
   * District's seat data is ordered the way Paytm/TicketNew drew it (screen BELOW the list),
   * so the first row is the back — confirmed for this cinema by prices (ELITE PLUS rows A–D
   * cost more than ELITE E–N) and by live bookings clustering in B–D. A server flag
   * screenAtTopSeatLayout=1 flips it. The user can override in the panel.
   */
  function orientation(rows, mode, flags) {
    if (mode === 'firstIsBack') return { firstIsBack: true, reason: 'set in panel' };
    if (mode === 'firstIsFront') return { firstIsBack: false, reason: 'set in panel' };
    if (flags && Number(flags.screenAtTopSeatLayout) === 1) return { firstIsBack: false, reason: 'site flag screenAtTopSeatLayout=1' };
    if (rows.length >= 2) {
      const f = rows[0], l = rows[rows.length - 1];
      if (f.price && l.price && f.price !== l.price) return { firstIsBack: f.price > l.price, reason: `price (${f.area} ₹${f.price} vs ${l.area} ₹${l.price})` };
      const fp = PREMIUM_WORDS.test(f.area || ''), lp = PREMIUM_WORDS.test(l.area || '');
      if (fp !== lp) return { firstIsBack: fp, reason: `class name (${fp ? f.area : l.area})` };
    }
    return { firstIsBack: true, reason: 'District default (screen drawn below the row list)' };
  }

  function finishLayout(rows, mode, flags, source) {
    rows = rows.filter((r) => r.seats.length);
    let minCol = Infinity, maxCol = -Infinity;
    for (const r of rows) for (const s of r.seats) { minCol = Math.min(minCol, s.col); maxCol = Math.max(maxCol, s.col); }
    const o = orientation(rows, mode, flags);
    const n = rows.length;
    rows.forEach((r, i) => {
      const fromFront = o.firstIsBack ? n - 1 - i : i;
      r.fromFront = fromFront;
      r.back = n > 1 ? fromFront / (n - 1) : 0.5; // 0 = front row, 1 = back row
    });
    return { rows, minCol, maxCol, firstIsBack: o.firstIsBack, orientationReason: o.reason, source };
  }

  const statusOf = (code) => {
    const c = Number(code);
    if (c === 0) return 'available';
    if (c === 1000 || c === 1001) return 'special'; // wheelchair / companion: never auto-pick
    return 'taken';
  };

  /**
   * select-seat API JSON → layout {rows:[{key:'F-', row:'F', area, areaCode, price, seats:[{col,label,status}], back}], minCol, maxCol}
   * sessionAreas (optional) = session.areas from the cinema page, for prices.
   */
  function layoutFromSeatMap(json, opts) {
    opts = opts || {};
    const ca = json && json.seatLayout && json.seatLayout.colAreas;
    if (!ca || !Array.isArray(ca.objArea)) return null;
    const priceBy = {};
    for (const a of opts.sessionAreas || []) priceBy[String(a.code)] = a.price;
    for (const a of json.areas || []) if (a && a.code != null && a.price) priceBy[String(a.code)] = a.price;
    let minGrid = typeof ca.intMinSeatId === 'number' ? ca.intMinSeatId : Infinity;
    for (const a of ca.objArea) for (const r of a.objRow || []) for (const s of r.objSeat || []) minGrid = Math.min(minGrid, Number(s.GridSeatNum));
    if (!isFinite(minGrid)) minGrid = 1;
    const grouped = new Set();
    for (const grp of json.groupedSeats || []) for (const s of [].concat(grp)) if (s) grouped.add(`${s.AreaNum}_${Number(s.GridRowId)}_${Number(s.GridSeatNum)}`);
    const rows = [];
    for (const a of ca.objArea) {
      for (const r of a.objRow || []) {
        if (!r.PhyRowId) continue;
        rows.push({
          key: r.PhyRowId, row: String(r.PhyRowId).replace(/-+$/, ''), gridRow: Number(r.GridRowId),
          area: a.AreaDesc || '', areaCode: String(a.AreaCode || ''), price: priceBy[String(a.AreaCode)] || null,
          seats: (r.objSeat || []).map((s) => ({
            col: Number(s.GridSeatNum) - minGrid + 1,
            label: String(s.displaySeatNumber || s.seatNumber || ''),
            status: grouped.has(`${a.AreaNum}_${Number(r.GridRowId)}_${Number(s.GridSeatNum)}`) && statusOf(s.SeatStatus) === 'available' ? 'grouped' : statusOf(s.SeatStatus),
          })).sort((x, y) => x.col - y.col),
        });
      }
    }
    return finishLayout(rows, opts.rowOrder, json, 'seat-map JSON');
  }

  function parseSeatAria(label) {
    const s = norm(label);
    let m = s.match(DC.re.seatSelected);
    if (m) return { status: 'selected', area: m[1], key: m[2], col: +m[3], price: m[4] ? +m[4] : null };
    m = s.match(DC.re.seatAvail);
    if (m) {
      const special = /disabled friendly|wheelCompanion/i.test(s);
      return { status: /^available/i.test(m[1]) ? (special ? 'special' : 'available') : 'taken', area: m[2], key: m[3], col: +m[4], price: m[5] ? +m[5] : null };
    }
    return null;
  }

  /** [aria-label strings in DOM order] → layout (DOM fallback when the JSON was not captured). */
  function layoutFromAria(labels, opts) {
    opts = opts || {};
    const rows = [];
    const byKey = {};
    for (const l of labels) {
      const p = parseSeatAria(l);
      if (!p) continue;
      let r = byKey[p.key];
      if (!r) { r = byKey[p.key] = { key: p.key, row: p.key.replace(/-+$/, ''), area: p.area, price: p.price, seats: [] }; rows.push(r); }
      if (!r.price && p.price) r.price = p.price;
      if (!r.seats.some((x) => x.col === p.col)) r.seats.push({ col: p.col, label: '', status: p.status === 'selected' ? 'available' : p.status, selected: p.status === 'selected' });
    }
    rows.forEach((r) => r.seats.sort((a, b) => a.col - b.col));
    return finishLayout(rows, opts.rowOrder, null, 'page DOM');
  }

  /** aria-label prefix/regex to find one seat element on the page */
  function seatLabelRe(key, col) {
    const k = String(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`row\\s+${k},\\s*column\\s+${col}(?:[ ,]|$)`, 'i');
  }

  const api = {
    DC, norm, simp, pageType, isStopPage, canClick, cinemaIdFromUrl, cinemaDateUrl, minutes, fmtTime, istNow, addDays,
    extractNextData, cinemaStateFromNextData, sessionsFromState, sessionsFromJsonLd, parseCinemaHtml, seatLayoutUrl, encSessionId,
    movieMatches, screenMatches, langMatches, evaluate, pickTestShow,
    orientation, layoutFromSeatMap, layoutFromAria, parseSeatAria, seatLabelRe,
  };
  g.SS = g.SS || {};
  g.SS.district = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
