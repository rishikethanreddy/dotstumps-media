#!/usr/bin/env node
/*
 * Doomsday watcher — one check per call; loop.sh calls it every ~2 min inside a long-running Actions job.
 * Checks District for Avengers: Doomsday at Galaxy Cinemas G[XL], Vellore and sends an
 * urgent ntfy.sh push the moment a listing appears. It never books anything.
 *
 * Env: NTFY_TOPIC (required to push), STATE_FILE (default ./state/doomsday-state.json),
 *      MODE = check | test-push, HTML_DIR (tests only: read <date>.html instead of fetching).
 */
const fs = require('fs');
const path = require('path');
const D = require('./district.js');

const CINEMA = 'https://www.district.in/movies/galaxy-cinemas-g-xl-rgb-laser-dolby-atmos-new-thiruvalam-road-vellore-CD1012280';
const DATES = ['2026-12-17', '2026-12-18'];
const PRIMARY_DATE = '2026-12-17';
const LAST_DAY = '2026-12-18';          // IST; the watcher stops after this day
const CONTENT_ID = '176735';
const EARLIEST = 12 * 60;               // 12:00 PM
const FAIL_ALERT_AFTER = Number(process.env.FAIL_ALERT_AFTER) || 6;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const isDoomsday = (s) => String(s.contentId) === CONTENT_ID || /doomsday/i.test(s.title || '');
const isGxl = (s) => /G\s*\[\s*XL\s*\]/i.test(`${s.screen} ${s.audi}`);
const isEnglish = (s) => /^english/i.test(D.norm(s.lang));
const key = (s) => `${s.date}|${s.time}|${s.screen || s.audi || '?'}|${s.lang || '?'}`;
const label = (s) => `${s.time} ${s.screen || s.audi || '?'} ${s.lang || '?'}${s.soldOut ? ' (SOLD OUT)' : ''}`;
const dateUrl = (d) => D.cinemaDateUrl(CINEMA, d);
const pretty = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Parsed page → what matters for one date. */
function analyze(parsed, date) {
  if (!parsed || !parsed.ok) return { ok: false, date, error: (parsed && parsed.error) || 'parse failed' };
  const onDate = parsed.sessions.filter((s) => s.date === date);
  const doom = onDate.filter(isDoomsday);
  const qual = doom.filter((s) => isGxl(s) && isEnglish(s) && s.minutes >= EARLIEST && !s.soldOut);
  let note;
  if (!onDate.length) note = `not open yet for ${date} (open dates: ${(parsed.sessionDates || []).join(', ') || 'none'})`;
  else if (!doom.length) note = `${date} is open but Doomsday not listed yet (showing: ${[...new Set(onDate.map((s) => s.title))].join(', ')})`;
  else if (!qual.length) note = `Doomsday listed on ${date} but no bookable English G[XL] show at/after 12:00 PM: ${doom.map(label).join('; ')}`;
  else note = `MATCH on ${date}: English G[XL] ≥12 PM: ${qual.map(label).join('; ')}`;
  return { ok: true, date, source: parsed.source, sessionDates: parsed.sessionDates, doom, qual, note };
}

/**
 * Pure decision step. state = {alertedListing:[keys], alertedQual:[keys], failStreak, failAlerted}
 * results = [analyze(...)] → {state, pushes:[{title, message, priority, tags, click}]}
 */
function decide(prev, results) {
  const st = { alertedListing: [], alertedQual: [], failStreak: 0, failAlerted: false, ...(prev || {}) };
  st.alertedListing = [...(st.alertedListing || [])];
  st.alertedQual = [...(st.alertedQual || [])];
  const pushes = [];
  const failed = results.filter((r) => !r.ok);
  for (const r of results.filter((x) => x.ok)) {
    // (b) the one that matters: English G[XL] at/after 12 PM, bookable
    const newQual = r.qual.filter((s) => !st.alertedQual.includes(key(s)));
    if (newQual.length) {
      pushes.push({
        title: `BOOK NOW: Doomsday English G[XL] ${pretty(r.date)}`,
        message: `English G[XL] show(s) at/after 12 PM are on District at Galaxy Vellore for ${pretty(r.date)}:\n${r.qual.map(label).join('\n')}\n\nAll Doomsday shows there: ${r.doom.map(label).join('; ')}`,
        priority: 'urgent', tags: 'rotating_light,movie_camera', click: dateUrl(r.date),
      });
      st.alertedQual.push(...newQual.map(key));
    }
    // (a) any Doomsday listing at Galaxy for this date
    const newList = r.doom.filter((s) => !st.alertedListing.includes(key(s)));
    if (newList.length) {
      if (!newQual.length) {
        pushes.push({
          title: `Doomsday listed at Galaxy Vellore ${pretty(r.date)}`,
          message: `New Doomsday show(s) on District for ${pretty(r.date)}:\n${newList.map(label).join('\n')}\n\nNo bookable English G[XL] show at/after 12 PM yet${r.doom.length > newList.length ? `. All listed: ${r.doom.map(label).join('; ')}` : ''}.`,
          priority: 'urgent', tags: 'warning,movie_camera', click: dateUrl(r.date),
        });
      }
      st.alertedListing.push(...newList.map(key));
    }
  }
  if (failed.length) {
    st.failStreak = (st.failStreak || 0) + 1;
    if (st.failStreak >= FAIL_ALERT_AFTER && !st.failAlerted) {
      pushes.push({
        title: 'Doomsday watcher: District page not readable',
        message: `${st.failStreak} runs in a row could not fetch/read the District page (${failed.map((f) => `${f.date}: ${f.error}`).join('; ')}). District may be blocking GitHub's servers — check the app yourself for now.`,
        priority: 'urgent', tags: 'x', click: dateUrl(PRIMARY_DATE),
      });
      st.failAlerted = true;
    }
  } else {
    if (st.failAlerted) pushes.push({ title: 'Doomsday watcher recovered', message: 'The District page is readable again; watching resumes.', priority: 'default', tags: 'white_check_mark', click: dateUrl(PRIMARY_DATE) });
    st.failStreak = 0;
    st.failAlerted = false;
  }
  return { state: st, pushes };
}

async function get(url, headers, ms) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!/__NEXT_DATA__|ScreeningEvent/.test(body)) throw new Error(`no page data in ${body.length} bytes`);
  return body;
}

/**
 * District (Akamai) answers 403 to GitHub's Azure runners, so: try direct once, then fetch the same
 * page through the Jina reader relay (r.jina.ai, raw HTML incl. __NEXT_DATA__, cache bypassed).
 */
async function fetchHtml(date) {
  if (process.env.HTML_DIR) return { html: fs.readFileSync(path.join(process.env.HTML_DIR, `${date}.html`), 'utf8'), via: 'file' };
  const url = dateUrl(date);
  const errs = [];
  try { return { html: await get(url, { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-IN,en;q=0.9' }, 15000), via: 'direct' }; }
  catch (e) { errs.push(`direct: ${e.message}`); }
  for (let i = 0; i < 3; i++) {
    try { return { html: await get(`https://r.jina.ai/${url}`, { 'X-Return-Format': 'html', 'X-No-Cache': 'true', 'X-Timeout': '30' }, 45000), via: 'jina' }; }
    catch (e) { errs.push(`jina#${i + 1}: ${e.message}`); await new Promise((r) => setTimeout(r, 4000 * (i + 1))); }
  }
  throw new Error(errs.join('; '));
}

async function push(p) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) { console.log('[no NTFY_TOPIC] would push:', p.title); return; }
  const res = await fetch(`https://ntfy.sh/${topic}`, {
    method: 'POST', body: p.message,
    headers: { Title: p.title, Priority: p.priority || 'urgent', Tags: p.tags || '', Click: p.click || CINEMA },
  });
  console.log(`ntfy push "${p.title}" → HTTP ${res.status}`);
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${await res.text()}`);
}

async function main() {
  const mode = process.env.MODE || 'check';
  const now = D.istNow();
  console.log(`IST now ${now.date} ${D.fmtTime(now.minutes)} · mode=${mode}`);
  if (mode === 'test-push') {
    await push({ title: 'Doomsday watcher is live', message: 'Test push: you will get an urgent alert here when Avengers: Doomsday shows appear at Galaxy Cinemas G[XL] Vellore (17/18 Dec) on District. Book in the District app.', priority: 'high', tags: 'white_check_mark', click: dateUrl(PRIMARY_DATE) });
  }
  if (now.date > LAST_DAY) { console.log(`EXPIRED: past ${LAST_DAY}, nothing to watch.`); fs.writeFileSync(process.env.GITHUB_OUTPUT || '/dev/null', 'expired=true\n', { flag: 'a' }); return; }

  const stateFile = process.env.STATE_FILE || path.join(__dirname, 'state', 'doomsday-state.json');
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) { console.log('no previous state (first run or cache miss)'); }

  const results = [];
  for (const date of DATES.filter((d) => d >= now.date)) {
    try {
      const { html, via } = await fetchHtml(date);
      const r = analyze(D.parseCinemaHtml(html, date), date);
      results.push(r);
      console.log(r.ok ? `[${date}] (${via}) ${r.note}` : `[${date}] (${via}) PARSE FAIL: ${r.error}`);
    } catch (e) {
      results.push({ ok: false, date, error: String(e.message || e) });
      console.log(`[${date}] FETCH FAIL: ${e.message || e}`);
    }
  }
  const { state, pushes } = decide(prev, results);
  for (const p of pushes) { try { await push(p); } catch (e) { console.log('push failed:', e.message); state.alertedQual = prev.alertedQual || []; state.alertedListing = prev.alertedListing || []; process.exitCode = 1; } }
  state.lastRun = new Date().toISOString();
  state.lastNotes = results.map((r) => (r.ok ? r.note : `${r.date}: ${r.error}`));
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  const anyListing = results.some((r) => r.ok && r.doom.length);
  console.log(anyListing ? 'RESULT: Doomsday is listed (see above).' : results.every((r) => !r.ok) ? `RESULT: page unreadable (fail streak ${state.failStreak}).` : 'RESULT: not open yet.');
}

module.exports = { analyze, decide, key, isGxl, isEnglish, isDoomsday };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
