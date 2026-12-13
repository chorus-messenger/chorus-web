// Ruckel-Test (Idee 6): misst, wie flüssig Chatliste und ein langer Chat scrollen.
// Simuliert ein iPhone 13 mit 4× gedrosselter CPU gegen den Demo-Server (DEMO=1 DEMO_BULK=1).
// Aufruf: node scripts/smooth.cjs http://localhost:8099   (Playwright muss installiert sein)
// Ergebnis: Zeitbedarf je Bild (Median, 95 %) und Anzahl „Ruckler“ (> 50 ms). Schreibt in $GITHUB_STEP_SUMMARY, falls gesetzt.
const { chromium, devices } = require('playwright');
const fs = require('fs');
const BASE = process.argv[2] || 'http://localhost:8099';
const LIMIT_JANK = Number(process.env.JANK_LIMIT || 25); // mehr Ruckler je Messung = Fehler

async function measure(page, sel, ms = 3000) {
  return page.evaluate(async ([sel, ms]) => {
    const el = document.querySelector(sel); if (!el) return null;
    const frames = []; let last = performance.now(); const t0 = last; let dir = 1;
    await new Promise((done) => {
      const step = (t) => {
        frames.push(t - last); last = t;
        el.scrollTop += dir * 40; if (el.scrollTop <= 0 || el.scrollTop + el.clientHeight >= el.scrollHeight - 2) dir = -dir;
        if (t - t0 < ms) requestAnimationFrame(step); else done();
      };
      requestAnimationFrame(step);
    });
    frames.shift();
    const s = [...frames].sort((a, b) => a - b);
    return { frames: frames.length, median: s[Math.floor(s.length / 2)], p95: s[Math.floor(s.length * 0.95)], jank: frames.filter((f) => f > 50).length };
  }, [sel, ms]);
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'], locale: 'de-DE' });
  const page = await ctx.newPage();
  await page.goto(BASE); await page.waitForTimeout(1500);
  await page.fill('input[placeholder="Dein Name"]', 'Test');
  await page.fill('input[placeholder="Neues Passwort"]', 'testtest123');
  await page.fill('input[placeholder="Passwort wiederholen"]', 'testtest123');
  await page.click('button.btn.primary.wide'); await page.waitForTimeout(4000);
  await page.locator('label.check input').check(); await page.click('text=Weiter'); await page.waitForTimeout(3000);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const res = {};
  res['Chatliste'] = await measure(page, '.list-scroll');
  await page.click('text=Anna Berger'); await page.waitForTimeout(2500);
  for (let i = 0; i < 6; i++) { await page.evaluate(() => { const e = document.querySelector('.messages'); e.scrollTop = 5; e.scrollTop = 0; }); await page.waitForTimeout(800); }
  res['Langer Chat'] = await measure(page, '.messages');
  const t0 = Date.now(); await page.click('button[aria-label="Zurück"]'); await page.click('text=Familie'); await page.waitForSelector('.msg'); res['Chat öffnen (ms)'] = { ms: Date.now() - t0 };
  await browser.close();
  const lines = ['| Messung | Bilder | Median ms | 95 % ms | Ruckler |', '|---|---|---|---|---|'];
  let bad = false;
  for (const [k, v] of Object.entries(res)) {
    if (v && 'frames' in v) { lines.push(`| ${k} | ${v.frames} | ${v.median.toFixed(1)} | ${v.p95.toFixed(1)} | ${v.jank} |`); if (v.jank > LIMIT_JANK) bad = true; }
    else if (v) lines.push(`| ${k} | – | ${v.ms} | – | – |`);
  }
  const out = `### Ruckel-Test (iPhone 13, CPU 4× gedrosselt)\n\n${lines.join('\n')}\n`;
  console.log(out);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, out);
  if (bad) { console.error(`Mehr als ${LIMIT_JANK} Ruckler in einer Messung.`); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
