// Scrapes the Resy OS Covers report (Lokal Eatery & Bar) and posts it to an Apps Script web app
// that upserts it into the Google Sheet (tabs: Daily Covers, Monthly Summary, Avg By Service).
//
//   node sync.js                 current + previous month (scheduled runs)
//   node sync.js --months 6      current + 5 previous months
//   node sync.js --backfill      every month the report offers (stops after a run of empty months)
//   node sync.js --reset-history  clear Covers History and leave one fresh snapshot
//   node sync.js --dry           scrape and print counts, do not post
//
// Config via .env / env: RESY_EMAIL, RESY_PASS, WEBHOOK_URL, WEBHOOK_TOKEN
require('dotenv').config({ path: __dirname + '/.env' });
const { chromium } = require('playwright');

const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
const FULL = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const REPORT = 'https://os.resy.com/portal/jsc/lokal-eatery-and-bar/analytics/Covers';

const DAILY_HEADER = ['Key','Date','Day','Service','Total Covers','Reserved Covers','Walkin Covers','Waitlist Covers','No Show Covers','No Show Parties','No Show Res Rate','Covers Vs Prev Week'];
const MONTHLY_HEADER = ['Key','Month','Days Of Service','Total Covers','Reserved Covers','Walkin Covers','Waitlist Covers','No Show Covers','No Show Parties'];
const AVG_METRICS = ['Avg Covers','Avg Reserved Covers','Avg Walkin Covers','Avg Waitlist Covers','Avg No Show Covers','Avg No Show Res Rate'];
const AVG_HEADER = ['Key','Month','Service'].concat(AVG_METRICS.flatMap(m => [m, m + ' vs Prev Month']));

const num = s => { const n = Number(String(s).replace(/[,+\s]/g, '')); return Number.isNaN(n) ? String(s) : n; };

function args() {
  const a = process.argv.slice(2);
  const i = a.indexOf('--months');
  return { resetHistory: a.includes('--reset-history'), dry: a.includes('--dry'), backfill: a.includes('--backfill'), months: i >= 0 ? Number(a[i + 1]) : 2 };
}

async function readTables(p) {
  return p.evaluate(() => [...document.querySelectorAll('table')].map(t => ({
    head: [...t.querySelectorAll('tr')][0] ? [...[...t.querySelectorAll('tr')][0].children].map(c => c.innerText.trim()) : [],
    rows: [...t.querySelectorAll('tr')].slice(1).map(tr => [...tr.children].map(c => c.innerText.trim().replace(/\s+/g, ' '))),
  })));
}

// Parse one month's three tables into rows for each tab.
function parseMonth(tables) {
  const find = re => tables.find(t => re.test(t.head.join(' ')));
  const daily = find(/Covers Vs Prev Week/), monthly = find(/Days Of Service/), avg = find(/Avg Covers/);
  const out = { daily: [], monthly: [], avg: [] };
  if (daily) for (const r of daily.rows) {
    if (r.length < 10) continue;
    const [d, day, svc, tot, vsw, res, walk, wait, ns, rate] = r;
    const m = d.match(/^(\w{3}) (\d+),? (\d{4})$/);
    if (!m) continue;
    const iso = `${m[3]}-${String(MONTHS[m[1]]).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    const [nsc, nsp] = ns.split('/').map(s => s.trim());
    out.daily.push([`${iso}|${svc}`, `${m[1]} ${Number(m[2])} ${m[3]}`, day, svc, num(tot), num(res), num(walk), num(wait), num(nsc), num(nsp), rate, num(vsw)]);
  }
  if (monthly) for (const r of monthly.rows) {
    if (r.length < 7) continue;
    const [name, days, tot, res, walk, wait, ns] = r;
    const [nsc, nsp] = ns.split('/').map(s => s.trim());
    out.monthly.push([name, name, num(days), num(tot), num(res), num(walk), num(wait), num(nsc), num(nsp)]);
  }
  if (avg) for (const r of avg.rows) {
    if (r.length < 7) continue;
    const cells = r.slice(1).flatMap(c => {
      const m = c.match(/^(.*?)\s*\(\s*(.*?)\s*\)$/);
      return m ? [num(m[1]), num(m[2])] : [num(c), ''];
    });
    out.avg.push(['', '', r[0], ...cells]);
  }
  return out;
}

async function scrape(opts) {
  const b = await chromium.launch();
  try {
    const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await p.goto('https://os.resy.com/portal/login', { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForSelector('input[name=email]', { timeout: 60000 });
    await p.fill('input[name=email]', process.env.RESY_EMAIL);
    await p.fill('input[name=password]', process.env.RESY_PASS);
    await p.keyboard.press('Enter');
    await p.waitForURL(/portal\/venues/, { timeout: 60000 });
    await p.goto(REPORT, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForFunction(() => document.body.innerText.includes('Daily Covers'), null, { timeout: 90000 });
    await p.waitForTimeout(3000);

    // open the dropdown once to read the month list
    const current = await p.evaluate(() => {
      const el = [...document.querySelectorAll('*')].find(e => e.children.length === 0 && /^[A-Z][a-z]{2} 20\d\d$/.test(e.textContent.trim()));
      return el.textContent.trim();
    });
    await p.getByText(current, { exact: true }).first().click();
    await p.waitForTimeout(1000);
    let list = await p.$$eval('.osweb-dropdown-option', e => e.map(x => x.innerText.trim()));
    list = [...new Set(list)];
    await p.locator('.osweb-dropdown-option', { has: p.locator(`span[title="${current}"]`) }).last().click();
    await p.waitForTimeout(1500);
    const todo = opts.backfill ? list : list.slice(0, opts.months);

    const all = { daily: [], monthly: [], avg: [], snapshot: [] };
    let shown = current, empties = 0, seenData = false;
    for (const label of todo) {
      if (label !== shown) {
        await p.getByText(shown, { exact: true }).first().click();
        await p.locator('.osweb-dropdown-option', { has: p.locator(`span[title="${label}"]`) }).last().click();
        shown = label;
      }
      const [mon, yr] = label.split(' ');
      const full = FULL[MONTHS[mon] - 1];
      let ok = true;
      await p.waitForFunction(f => {
        const t = [...document.querySelectorAll('table')].find(t => /Days Of Service/.test(t.innerText));
        return t && t.innerText.includes(f);
      }, full, { timeout: 15000 }).catch(() => { ok = false; });
      if (!ok) { // slow load: give it one more chance before treating the month as empty
        await p.waitForTimeout(5000);
        ok = await p.evaluate(f => { const t = [...document.querySelectorAll('table')].find(t => /Days Of Service/.test(t.innerText)); return !!t && t.innerText.includes(f); }, full);
      }
      if (ok) await p.waitForTimeout(2500);
      const tables = ok ? await readTables(p) : [];
      if (ok && label === current) all.snapshot = tables;
      const parsed = ok ? parseMonth(tables) : { daily: [], monthly: [], avg: [] };
      // The dropdown shows all months of a year; only keep rows that belong to the chosen month.
      const mm = `${yr}-${String(MONTHS[mon]).padStart(2, '0')}`;
      parsed.daily = parsed.daily.filter(r => r[0].startsWith(mm));
      const has = parsed.daily.length > 0;
      console.error(`${label}: daily=${parsed.daily.length} monthly=${parsed.monthly.length} avg=${parsed.avg.length}`);
      const dsum = parsed.daily.reduce((a, r) => a + (Number(r[4]) || 0), 0);
      const mtot = parsed.monthly[0] ? Number(parsed.monthly[0][3]) : NaN;
      if (has && dsum !== mtot) console.error(`  note: ${label} daily rows sum to ${dsum} but Resy monthly total is ${mtot}`);
      if (has) { seenData = true; empties = 0; } else { empties++; }
      parsed.monthly.forEach(r => { r[0] = `${mm}|Total`; });
      parsed.avg.forEach(r => { r[0] = `${mm}|${r[2]}`; r[1] = mm; });
      all.daily.push(...parsed.daily); all.monthly.push(...parsed.monthly); all.avg.push(...parsed.avg);
      if (opts.backfill && seenData && empties >= 1) break; // first empty month after data = start of history
    }
    if (!all.daily.length) throw new Error('No rows scraped - Resy page layout may have changed');
    return all;
  } finally { await b.close(); }
}

const SNAP_NAMES = [[/Covers Vs Prev Week/, 'Daily Covers'], [/Days Of Service/, 'Total Covers'], [/Avg Covers/, 'Average Daily Covers']];
function snapshotRows(tables) {
  const ts = new Date().toISOString();
  const rows = [];
  for (const [re, name] of [SNAP_NAMES[1], SNAP_NAMES[2], SNAP_NAMES[0]]) {
    const t = tables.find(t => re.test(t.head.join(' ')));
    if (t) for (const r of t.rows) rows.push([ts, name, ...r]);
  }
  return rows;
}

async function post(all, opts) {
  const snap = snapshotRows(all.snapshot);
  if (opts.resetHistory) { all = { daily: [], monthly: [], avg: [] }; } // only rewrite Covers History
  const tabs = [
    { name: 'Daily Covers', header: DAILY_HEADER, rows: all.daily },
    // A full backfill rewrites the two summary tabs from scratch (header row included); normal runs upsert by Key.
    opts.backfill
      ? { name: 'Monthly Summary', mode: 'replace', rows: [MONTHLY_HEADER, ...all.monthly] }
      : { name: 'Monthly Summary', header: MONTHLY_HEADER, rows: all.monthly },
    opts.backfill
      ? { name: 'Avg By Service', mode: 'replace', rows: [AVG_HEADER, ...all.avg] }
      : { name: 'Avg By Service', header: AVG_HEADER, rows: all.avg },
    { name: 'Covers Latest', mode: 'replace', rows: snap },
    { name: 'Covers History', mode: opts.resetHistory ? 'replace' : 'append', rows: snap },
  ].filter(t => t.rows.length);
  const res = await fetch(process.env.WEBHOOK_URL, {
    method: 'POST', redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token: process.env.WEBHOOK_TOKEN, tabs }),
  });
  const txt = await res.text();
  let j; try { j = JSON.parse(txt); } catch { throw new Error('Bad webhook response: ' + txt.slice(0, 200)); }
  if (!j.ok) throw new Error('Webhook error: ' + j.error);
  console.log(`${new Date().toISOString()} ${j.results.map(r => `${r.tab}: updated=${r.updated} appended=${r.appended}`).join(' | ')}`);
}

async function scrapeWithRetry(opts) {
  try { return await scrape(opts); }
  catch (e) { console.error('scrape failed, retrying once:', e.message.split('\n')[0]); return await scrape(opts); }
}

(async () => {
  const opts = args();
  const all = await scrapeWithRetry(opts);
  console.log(`scraped daily=${all.daily.length} monthly=${all.monthly.length} avg=${all.avg.length}`);
  if (opts.dry) { console.log(all.daily[0], all.monthly[0], all.avg[0]); return; }
  await post(all, opts);
})().catch(e => { console.error(new Date().toISOString(), 'FAILED:', e.message); process.exit(1); });
