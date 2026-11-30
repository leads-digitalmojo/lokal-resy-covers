// Scrapes Resy OS Covers report (Lokal Eatery & Bar) and posts rows to an Apps Script web app that upserts them into the Google Sheet.
// Key column A = "YYYY-MM-DD|Service". Existing keys are updated in place, new keys appended.
// Config via .env: RESY_EMAIL, RESY_PASS, WEBHOOK_URL, WEBHOOK_TOKEN
require('dotenv').config({ path: __dirname + '/.env' });
const { chromium } = require('playwright');

const HEADER = ['Key','Date','Day','Service','Total Covers','Reserved Covers','Walkin Covers','Waitlist Covers','No Show Covers','No Show Parties','No Show Res Rate'];
const MONTHS = {Jan:1,Feb:2,Mar:3,Apr:4,May:5,Jun:6,Jul:7,Aug:8,Sep:9,Oct:10,Nov:11,Dec:12};

async function scrape() {
  const b = await chromium.launch();
  try {
    const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await p.goto('https://os.resy.com/portal/login');
    await p.waitForSelector('input[name=email]', { timeout: 60000 });
    await p.fill('input[name=email]', process.env.RESY_EMAIL);
    await p.fill('input[name=password]', process.env.RESY_PASS);
    await p.keyboard.press('Enter');
    await p.waitForURL(/portal\/venues/, { timeout: 60000 });
    await p.goto('https://os.resy.com/portal/jsc/lokal-eatery-and-bar/analytics/Covers');
    await p.waitForFunction(() => document.body.innerText.includes('Daily Covers'), null, { timeout: 90000 });
    await p.waitForTimeout(3000);
    const rows = await p.evaluate(() => {
      const t = [...document.querySelectorAll('table')].find(t => /Covers Vs Prev Week/.test(t.innerText));
      return [...t.querySelectorAll('tr')].map(tr => [...tr.children].map(c => c.innerText.trim().replace(/\s+/g, ' ')));
    });
    const out = [];
    for (const r of rows.slice(1)) {
      if (r.length < 10) continue;
      const [d, day, svc, tot, , res, walk, wait, ns, rate] = r;
      const m = d.match(/^(\w{3}) (\d+),? (\d{4})$/);
      if (!m) continue;
      const iso = `${m[3]}-${String(MONTHS[m[1]]).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      const [nsc, nsp] = ns.split('/').map(s => s.trim().replace(/,/g, ''));
      const n = s => Number(String(s).replace(/,/g, ''));
      out.push([`${iso}|${svc}`, `${m[1]} ${Number(m[2])} ${m[3]}`, day, svc, n(tot), n(res), n(walk), n(wait), n(nsc), n(nsp), rate]);
    }
    if (!out.length) throw new Error('No rows scraped - Resy page layout may have changed');
    return out;
  } finally { await b.close(); }
}

async function upsert(rows) {
  const res = await fetch(process.env.WEBHOOK_URL, {
    method: 'POST', redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token: process.env.WEBHOOK_TOKEN, rows }),
  });
  const txt = await res.text();
  let j; try { j = JSON.parse(txt); } catch { throw new Error('Bad webhook response: ' + txt.slice(0, 200)); }
  if (!j.ok) throw new Error('Webhook error: ' + j.error);
  console.log(`${new Date().toISOString()} scraped=${rows.length} updated=${j.updated} appended=${j.appended}`);
}

(async () => {
  const rows = await scrape();
  if (process.argv.includes('--dry')) { console.log(rows.length, 'rows', rows[0]); return; }
  await upsert(rows);
})().catch(e => { console.error(new Date().toISOString(), 'FAILED:', e.message); process.exit(1); });
