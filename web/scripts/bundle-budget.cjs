// Waage für die App: schlägt Alarm, wenn das beim Start geladene JavaScript zu groß wird.
// Lauf: nach `npm run build`, z. B. in der CI. Grenze bewusst mit etwas Luft über dem aktuellen Stand.
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const BUDGET_KB = Number(process.env.BUNDLE_BUDGET_KB || 200); // gzip, alles was beim Start geladen wird
const dir = path.join(__dirname, '../dist/assets');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
const gz = (f) => zlib.gzipSync(fs.readFileSync(path.join(dir, f))).length / 1024;
// Start-Teil = alles, was index.html sofort lädt (Skript + modulepreload)
const html = fs.readFileSync(path.join(__dirname, '../dist/index.html'), 'utf8');
const start = [...html.matchAll(/assets\/([\w.-]+\.js)/g)].map((m) => m[1]).filter((f, i, a) => a.indexOf(f) === i);
const total = start.reduce((n, f) => n + gz(f), 0);
const rows = files.map((f) => [f.replace(/-[\w-]{8}\.js$/, '.js'), gz(f)]).sort((a, b) => b[1] - a[1]).slice(0, 8);
console.log('Größte Teile (gzip):'); for (const [f, k] of rows) console.log(`  ${k.toFixed(1).padStart(7)} kB  ${f}`);
console.log(`Start-Teil: ${total.toFixed(1)} kB von erlaubten ${BUDGET_KB} kB`);
if (total > BUDGET_KB) { console.error(`Zu groß: Start-Teil über ${BUDGET_KB} kB. Selten Gebrauchtes per lazyNamed() nachladen (web/src/lazy.ts).`); process.exit(1); }
