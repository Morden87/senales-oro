// Comprueba que public/semaforo.js da las mismas posiciones diarias que el estudio en Python
// (indicadores-oro-5y/combo.py + yearly.py → streetlight8_recent.csv) con las velas de seed-1d.js.
// Uso: node test/semaforo.test.mjs
import fs from 'fs';
await import('../public/semaforo.js');
const seed = (await import('../seed-1d.js')).default;
const G = globalThis.GoldDay;
const s = G.series(seed.map((r) => ({ day: r[0], open: r[1], high: r[2], low: r[3], close: r[4] })));
const ref = new Map(fs.readFileSync(new URL('./streetlight8_recent.csv', import.meta.url), 'utf8').trim().split('\n').slice(1).map((l) => { const [d, v] = l.split(','); return [d, +v]; }));
const bad = s.filter((o) => ref.get(o.date) !== o.pos);
console.log(`${s.length - bad.length} de ${s.length} días iguales al estudio`);
if (bad.length || s.length !== ref.size) { console.error(bad.slice(0, 10)); process.exit(1); }
