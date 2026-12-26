// Cloudflare Worker: sirve la app (carpeta public/), reenvía /etoro/* a la API de eToro
// añadiendo las claves (secretos del Worker, nunca llegan al navegador), guarda el histórico
// de velas de 1 min, muestra tus posiciones de eToro (solo lectura, con PIN), avisa por ntfy de los movimientos fuertes
// probables (paso 1, con velas de 1 h) y, al cierre diario de las 22:00 UTC, calcula el semáforo de 8 indicadores,
// lo sigue en papel y avisa por ntfy cuando cambia (COMPRA, VENTA o FUERA).
import './public/sistema.js'; // define globalThis.GoldSys
import './public/semaforo.js'; // define globalThis.GoldDay
import SEED_HOURS from './seed-1h.js'; // velas de 1 h antiguas para arrancar el histórico largo
import SEED_DAYS from './seed-1d.js'; // velas diarias del estudio para arrancar el histórico del semáforo

const ETORO = 'https://public-api.etoro.com';
const GOLD_ID_FALLBACK = 18;
const HISTORY_DAYS_MAX = 30;

function etoro(env, path) {
  return fetch(ETORO + path, {
    headers: {
      'x-api-key': env.ETORO_API_KEY,
      'x-user-key': env.ETORO_USER_KEY,
      'x-request-id': crypto.randomUUID(),
      accept: 'application/json',
    },
  });
}

async function goldId(env) {
  const cached = await env.STATE.get('goldId');
  if (cached) return +cached;
  let id = GOLD_ID_FALLBACK;
  const r = await etoro(env, '/api/v1/market-data/search?internalSymbolFull=GOLD&fields=instrumentId,internalSymbolFull&pageSize=50');
  if (r.ok) {
    const hit = ((await r.json()).items || []).find((x) => String(x.internalSymbolFull).toUpperCase() === 'GOLD');
    if (hit) id = hit.instrumentId;
  }
  await env.STATE.put('goldId', String(id), { expirationTtl: 7 * 86400 });
  return id;
}

const INTERVAL_MIN = { OneMinute: 1, FifteenMinutes: 15, OneHour: 60, OneDay: 1440 };
async function fetchCandles(env, count = 1000, interval = 'OneMinute') {
  const id = await goldId(env);
  const r = await etoro(env, `/api/v1/market-data/instruments/${id}/history/candles/asc/${interval}/${count}`);
  if (!r.ok) throw new Error('eToro respondió ' + r.status);
  const j = await r.json();
  return ((j.candles && j.candles[0] && j.candles[0].candles) || [])
    .map((k) => ({ time: Math.floor(Date.parse(k.fromDate) / 1000), open: +k.open, high: +k.high, low: +k.low, close: +k.close }))
    .filter((k) => isFinite(k.close)).sort((a, b) => a.time - b.time);
}
const closedOnly = (candles, interval, now = Date.now() / 1000) => candles.filter((k) => k.time + INTERVAL_MIN[interval] * 60 <= now);

// Histórico: una clave por día UTC, con velas compactas [t, o, h, l, c]. Solo se guardan velas cerradas.
const dayKey = (t) => 'c1:' + new Date(t * 1000).toISOString().slice(0, 10);
async function storeHistory(env, candles) {
  const now = Date.now() / 1000;
  const closed = candles.filter((k) => k.time + 60 <= now);
  const byDay = new Map();
  for (const k of closed) {
    const key = dayKey(k.time);
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push([k.time, k.open, k.high, k.low, k.close]);
  }
  // Para ahorrar CPU (plan gratuito: 10 ms por ejecución) no se parsea el día entero: las filas están
  // ordenadas, así que basta con leer la hora de la última y añadir detrás las posteriores como texto.
  for (const [key, rows] of byDay) {
    const old = (await env.STATE.get(key)) || '[]';
    const tail = old.length > 2 ? old.slice(old.lastIndexOf('['), -1) : '';
    const last = tail ? +JSON.parse(tail)[0] : -Infinity;
    const add = rows.filter((r) => r[0] > last);
    if (!add.length) continue;
    const addText = JSON.stringify(add).slice(1, -1);
    const merged = old.length > 2 ? old.slice(0, -1) + ',' + addText + ']' : '[' + addText + ']';
    await env.STATE.put(key, merged, { expirationTtl: (HISTORY_DAYS_MAX + 2) * 86400 });
  }
}

async function readHistory(env, days) {
  const keys = [];
  for (let d = days - 1; d >= 0; d--) keys.push(dayKey(Date.now() / 1000 - d * 86400));
  // Se unen los textos sin parsear para no gastar CPU (el plan gratuito da 10 ms por petición).
  const parts = await Promise.all(keys.map((k) => env.STATE.get(k)));
  return '[' + parts.filter((p) => p && p.length > 2).map((p) => p.slice(1, -1)).join(',') + ']';
}

const fmt = (x, d = 2) => (x == null || !isFinite(x) ? '—' : x.toFixed(d));
const pct = (x) => Math.round(x * 100) + '%';

// Acepta el tema solo ("mi-tema") o la dirección completa ("https://ntfy.sh/mi-tema"), con espacios o barras de sobra.
function ntfyTarget(env) {
  let topic = String(env.NTFY_TOPIC || '').trim().replace(/^["']|["']$/g, '');
  let server = String(env.NTFY_SERVER || 'https://ntfy.sh').trim().replace(/\/+$/, '');
  if (!topic) return null;
  if (topic.includes('/')) {
    const full = /^https?:\/\//i.test(topic) ? topic : 'https://' + topic.replace(/^\/+/, '');
    try { const u = new URL(full); server = u.origin; topic = u.pathname.split('/').filter(Boolean).pop() || ''; } catch { /* se queda como está */ }
  }
  return topic ? { server, topic } : null;
}

async function ntfy(env, { title, message, tags, priority }) {
  const target = ntfyTarget(env);
  if (!target) throw new Error('Falta el secreto NTFY_TOPIC en Cloudflare');
  const headers = { 'content-type': 'application/json' };
  if (env.NTFY_TOKEN) headers.authorization = 'Bearer ' + String(env.NTFY_TOKEN).trim();
  let error = null;
  try {
    const r = await fetch(target.server, {
      method: 'POST', headers,
      body: JSON.stringify({ topic: target.topic, title, message, tags, priority, click: env.APP_URL || undefined }),
    });
    if (!r.ok) error = 'ntfy respondió ' + r.status + ': ' + (await r.text().catch(() => '')).slice(0, 200);
  } catch (e) { error = 'No se pudo contactar con ntfy: ' + e.message; }
  // Último envío, para verlo en GET /api/status.
  await env.STATE.put('ntfyLast', JSON.stringify({ t: new Date().toISOString(), title, ok: !error, error })).catch(() => {});
  if (error) throw new Error(error);
}

// Avisos que no deben frenar nada: si ntfy falla (p. ej. 429, cupo diario agotado), el cálculo se guarda igual y el aviso
// queda en cola (KV ntfyQueue) para reintentarlo en las siguientes comprobaciones mientras siga vigente (`ttl` segundos).
// `kind`: un aviso nuevo del mismo tipo sustituye al que esperaba en cola (p. ej. el semáforo ha vuelto a cambiar).
async function notifyLater(env, msg, ttl, kind = null) {
  if (!ntfyTarget(env)) return false;
  try { await ntfy(env, msg); return true; } catch (e) {
    const q = JSON.parse((await env.STATE.get('ntfyQueue')) || '[]').filter((m) => !kind || m.kind !== kind);
    q.push({ kind, ...msg, until: Math.floor(Date.now() / 1000) + ttl, error: e.message.slice(0, 200) });
    await env.STATE.put('ntfyQueue', JSON.stringify(q.slice(-10)));
    return false;
  }
}
// Reintenta los avisos en cola (los caducados se descartan). Devuelve un texto para el registro del cron.
async function flushQueue(env) {
  const raw = await env.STATE.get('ntfyQueue');
  if (!raw || raw === '[]') return '';
  const now = Date.now() / 1000, left = [];
  let sent = 0, dropped = 0;
  for (const m of JSON.parse(raw)) {
    if (m.until < now) { dropped++; continue; }
    if (left.length) { left.push(m); continue; } // si uno falla, los demás esperan (mismo orden)
    const { until, error, kind, ...msg } = m;
    try { await ntfy(env, msg); sent++; } catch (e) { left.push({ ...m, error: e.message.slice(0, 200) }); }
  }
  await env.STATE.put('ntfyQueue', JSON.stringify(left));
  return `cola de avisos: ${sent} enviados, ${left.length} pendientes${dropped ? `, ${dropped} caducados` : ''}`;
}

// ---------- Pirámide de posiciones (lee tu cartera de eToro, solo lectura) ----------
const pyrOpts = (env) => ({
  mode: String(env.PYR_MODE || 'contra').toLowerCase() === 'favor' ? 'favor' : 'contra',
  step: +(env.PYR_STEP || 20), maxSteps: +(env.PYR_MAX_STEPS || 5), maxLoss: +(env.PYR_MAX_LOSS || 0), tpPct: +(env.PYR_TP_PCT ?? 5),
});

// ---------- Sistema en dos pasos (velas de 1 h) ----------
const extraFed = (env) => String(env.FED_DATES || '').split(/[\s,;]+/).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x));
const madrid = (t, o = { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) =>
  new Date(t * 1000).toLocaleString('es-ES', { timeZone: 'Europe/Madrid', ...o });
const hm = (t) => madrid(t, { hour: '2-digit', minute: '2-digit' });
const ACTION = { COMPRA: 'COMPRAR', VENTA: 'VENDER', FUERA: 'ESPERAR' };

// Registro de cambios de la señal (para comparar luego con tus operaciones reales).
async function logAction(env, action, price) {
  const prev = (await env.STATE.get('recAction')) || 'ESPERAR';
  const log = JSON.parse((await env.STATE.get('recLog')) || 'null');
  if (!log || action !== prev) {
    const next = log || { start: Math.floor(Date.now() / 1000), items: [] };
    next.items.push({ t: Math.floor(Date.now() / 1000), a: action, p: price, s: 'semáforo' });
    next.items = next.items.slice(-3000);
    await env.STATE.put('recLog', JSON.stringify(next));
  }
  if (action !== prev) await env.STATE.put('recAction', action);
}

// Al cierre de cada vela de 1 h: calcula el paso 1 (¿viene movimiento?) y avisa si entra en "movimiento probable".
// Las señales de COMPRA/VENTA de 1 h ya no se dan: su prueba en papel queda como archivo (solo se cierra la que siguiera abierta).
async function systemCheck(env, force = false) {
  // Sin las velas del fin de semana de eToro (el estudio no las tiene).
  const h = globalThis.GoldSys.sessionOnly(closedOnly(await fetchCandles(env, 1000, 'OneHour'), 'OneHour'));
  if (!h.length) return 'sistema: sin velas';
  const lastT = h[h.length - 1].time;
  const done = +((await env.STATE.get('sysT')) || 0);
  if (!force && done === lastT) return 'sistema: sin vela nueva';
  // eToro da como mucho 1.000 velas; se completan con el histórico guardado (o, la primera vez, con seed-1h.js) hasta 2.000,
  // para que el umbral de 60 días y la tendencia diaria se calculen como en el estudio.
  const stored = await env.STATE.get('h1');
  const hAll = globalThis.GoldSys.mergeHours(stored ? JSON.parse(stored) : SEED_HOURS, h);
  await env.STATE.put('h1', JSON.stringify(globalThis.GoldSys.toRows(hAll)));
  const e = globalThis.GoldSys.evaluate(hAll, { tail: 8, extraFed: extraFed(env) });
  if (!e) return 'sistema: pocas velas';
  // Archivo de la prueba en papel de 1 h (13 nov – 26 dic 2026): no abre nuevas; cierra la abierta a las 6 h, como siempre.
  const prevPaper = JSON.parse((await env.STATE.get('sysPaper')) || 'null');
  if (prevPaper && prevPaper.open && prevPaper.open.length) {
    const quiet = e.series.map((o) => o && { ...o, signal: false, baseSignal: false });
    const { state } = globalThis.GoldSys.paper(prevPaper, hAll, quiet);
    await env.STATE.put('sysPaper', JSON.stringify(state));
  }
  const { series, ...snap } = e;
  const out = [`${e.levelText} (${Math.round(e.prob * 100)} %, ${hAll.length} velas)`];
  const can = !!ntfyTarget(env);
  const f = (x) => fmt(x, 2);
  // 1) Aviso de movimiento probable (al entrar en ese nivel, como mucho 2 al día)
  const prevLevel = (await env.STATE.get('sysLevel')) || 'BAJO';
  if (e.level === 'ALTO' && prevLevel !== 'ALTO' && can) {
    const day = new Date().toISOString().slice(0, 10), cnt = JSON.parse((await env.STATE.get('sysAlertDay')) || '{}');
    if ((cnt.day === day ? cnt.n : 0) < 2) {
      const ok = await notifyLater(env, { title: 'Cortés: atento, movimiento probable en el oro', priority: 4, tags: ['zap'],
        message: `Precio ${f(e.price)} $. Probabilidad de moverse más de un 0,8 % en 6 h: ${Math.round(e.prob * 100)} %.
Por: ${e.reasons.join(', ') || 'varias medidas'}.
Ahora toca esperar a que empiece: cierre de 1 h por encima de ${f(e.hh)} o por debajo de ${f(e.ll)}, o una vela de más de ${f(e.bigBar)} $. Tendencia diaria ${e.trend}.` }, 2 * 3600); // pasado un par de horas ya no sirve
      await env.STATE.put('sysAlertDay', JSON.stringify({ day, n: (cnt.day === day ? cnt.n : 0) + 1 }));
      out.push(ok ? 'aviso de movimiento' : 'aviso de movimiento EN COLA (ntfy falló)');
    }
  }
  await env.STATE.put('sysLevel', e.level);
  // 3) Víspera de noticia (una vez por noticia, cuando falta menos de 24 h)
  const nx = e.nextEvent;
  if (nx && nx.t - Date.now() / 1000 < 86400 && nx.t > Date.now() / 1000 && can) {
    if (+((await env.STATE.get('newsWarned')) || 0) !== nx.t) {
      const ok = await notifyLater(env, { title: `Cortés: ${nx.name} ${madrid(nx.t, { weekday: 'long' })} a las ${hm(nx.t + 1800)}`, priority: 3, tags: ['calendar'],
        message: `Suele mover mucho el oro (la vela de la noticia es 2-4 veces la normal). Hacia dónde, no se sabe de antemano: no operes justo antes.` }, Math.max(0, Math.floor(nx.t - Date.now() / 1000)));
      await env.STATE.put('newsWarned', String(nx.t)); out.push(ok ? 'aviso de noticia' : 'aviso de noticia EN COLA (ntfy falló)');
    }
  }
  await env.STATE.put('sys', JSON.stringify({ ...snap, updatedAt: new Date().toISOString() }));
  await env.STATE.put('sysT', String(lastT));
  return 'sistema: ' + out.join(', ');
}

// ---------- Semáforo diario (8 indicadores, cierre de las 22:00 UTC) ----------
// Un día está cerrado cuando ya ha llegado su última vela de 1 h (la de las 21:00 UTC) o, si no la hay (viernes en verano,
// festivos), media hora después de las 22:00 UTC.
function lastFinalDay(hours, now) {
  const G = globalThis.GoldDay, lastT = hours.length ? hours[hours.length - 1].time : 0;
  let d = G.dayNum(now);
  for (let k = 0; k < 10; k++, d--) {
    if (G.weekday(d) === 0 || G.weekday(d) === 6) continue;
    const close = G.closeTime(d);
    if (lastT >= close - 3600 || now >= close + 1800) return d;
  }
  return d;
}

async function dailyCheck(env, force = false) {
  const G = globalThis.GoldDay, now = Date.now() / 1000;
  const stored = await env.STATE.get('h1');
  const hours = globalThis.GoldSys.mergeHours(stored ? JSON.parse(stored) : SEED_HOURS, []);
  const finalDay = lastFinalDay(hours, now);
  const done = +((await env.STATE.get('dayLast')) || 0);
  if (!force && done >= finalDay) return 'semáforo: sin cierre nuevo';
  // Histórico diario: el guardado (o el del estudio) más los días cerrados hechos con las velas de 1 h de eToro.
  const d1 = await env.STATE.get('d1');
  const fromH = G.dailyFromHourly(hours, now).filter((k) => k.day <= finalDay);
  const days = G.mergeDays(d1 ? JSON.parse(d1) : SEED_DAYS, fromH);
  await env.STATE.put('d1', JSON.stringify(G.toRows(days)));
  const prev = JSON.parse((await env.STATE.get('dayPaper')) || 'null');
  const lastDone = prev && prev.lastDay != null ? prev.lastDay : days[days.length - 1].day - 1;
  const tail = Math.max(3, days.filter((k) => k.day > lastDone).length + 1);
  const e = G.evaluate(days, { tail });
  if (!e) return 'semáforo: pocos días';
  const { state, events } = G.paper(prev, e.series);
  const out = [`${e.date} ${e.side} (voto ${e.score >= 0 ? '+' : ''}${e.score.toFixed(2)}${e.veto ? ', veto' : ''})`];
  const can = !!ntfyTarget(env), f = (x) => fmt(x, 2);
  const votes = e.rules.map((r) => `${r.vote > 0 ? '↑' : r.vote < 0 ? '↓' : '·'} ${r.short}`).join('\n');
  const why = e.veto ? `Los indicadores dicen ${e.rawSide}, pero la volatilidad está en el 10 % más alto del último año: fuera.` : `Voto ${e.score >= 0 ? '+' : ''}${e.score.toFixed(2)} (COMPRA por encima de +0,5, VENTA por debajo de −0,5).`;
  const size = 'Prueba en papel. Para tu límite del 10 %: como mucho la mitad del saldo sin apalancamiento (o un 2,5 % a x20). No es asesoramiento financiero.';
  // Primero se guarda el cálculo y el papel; el aviso va después y, si ntfy falla, queda en cola sin perder nada.
  await env.STATE.put('dayPaper', JSON.stringify(state));
  const { series, ...snap } = e;
  await env.STATE.put('day', JSON.stringify({ ...snap, days: days.length, firstDay: G.isoDay(days[0].day), updatedAt: new Date().toISOString() }));
  await env.STATE.put('dayLast', String(finalDay));
  await logAction(env, ACTION[e.side], e.close);
  const opened = events.find((x) => x.type === 'open'), closed = events.find((x) => x.type === 'close');
  if (opened || closed || events.some((x) => x.type === 'start')) {
    const last = events[events.length - 1].day;
    const title = opened ? `Cortés: semáforo en ${opened.trade.side} de oro` : 'Cortés: semáforo FUERA, cierra el oro';
    const lines = [];
    if (closed) lines.push(`Cierra la ${closed.trade.side.toLowerCase()} de ${f(closed.trade.entry)} $ a ${f(closed.trade.exit)} $: ${closed.trade.pnl >= 0 ? '+' : ''}${f(closed.trade.pnl)} $ por onza en papel (${closed.trade.pct >= 0 ? '+' : ''}${closed.trade.pct.toFixed(2)} %, con diferencial y comisión nocturna).`);
    if (opened) lines.push(`${opened.trade.side} a ${f(opened.trade.entry)} $ (cierre del ${opened.trade.date}). Se mantiene días o semanas, hasta que el semáforo cambie.`);
    if (!opened && !closed) lines.push(`Empieza la prueba en papel: hoy el semáforo dice FUERA (cierre ${f(last.close)} $).`);
    lines.push(why, votes, size);
    // Si ntfy falla, se reintenta hasta 7 días, hasta que el semáforo vuelva a cambiar (ese aviso sustituye a este).
    const ok = can && last.day === e.day ? await notifyLater(env, { title, priority: 4, tags: [opened ? (opened.trade.side === 'COMPRA' ? 'green_circle' : 'red_circle') : 'white_circle'], message: lines.join('\n') },
      7 * 86400, 'semaforo') : null;
    out.push((opened ? 'entra ' + opened.trade.side : 'sale') + (ok === false ? ' (aviso EN COLA: ntfy falló)' : ''));
  }
  return 'semáforo: ' + out.join(', ');
}

// Cada 15 min: guarda velas y, en la primera media hora tras el cierre de cada vela de 1 h, el paso 1 y el semáforo diario.
async function checkAndNotify(env, force = false) {
  const raw1 = await fetchCandles(env, 1000);
  await storeHistory(env, raw1);
  const c1 = closedOnly(raw1, 'OneMinute');
  if (!c1.length || Date.now() / 1000 - c1[c1.length - 1].time > 20 * 60) return 'mercado cerrado';
  const q = await flushQueue(env).catch((e) => 'cola de avisos: ERROR ' + e.message);
  if (!force && new Date().getUTCMinutes() >= 35) return 'espera a la próxima hora' + (q ? ' · ' + q : '');
  // Cada parte por separado: un fallo en una no impide la otra. El semáforo usa las velas de 1 h que guarda systemCheck.
  const s = await systemCheck(env, force).catch((e) => 'sistema: ERROR ' + e.message);
  const d = await dailyCheck(env).catch((e) => 'semáforo: ERROR ' + e.message);
  return [s, d, q].filter(Boolean).join(' · ');
}

async function runCron(env, time = Date.now()) {
  let result, ok = true;
  try { result = await checkAndNotify(env, time === 0); } catch (e) { ok = false; result = 'ERROR ' + e.message; }
  if (result.includes('ERROR')) ok = false;
  await env.STATE.put('cronLast', JSON.stringify({ t: new Date().toISOString(), ok, result })).catch(() => {});
  (ok ? console.log : console.error)('cron:', result);
  return { ok, result };
}

async function status(env) {
  const target = ntfyTarget(env);
  const [cron, last] = await Promise.all([env.STATE.get('cronLast'), env.STATE.get('ntfyLast')]);
  const mask = (t) => (t.length <= 4 ? '****' : t.slice(0, 2) + '…' + t.slice(-2) + ` (${t.length} caracteres)`);
  return {
    ntfy: target ? { server: target.server, topic: mask(target.topic), token: !!env.NTFY_TOKEN } : null,
    etoroKeys: Boolean(env.ETORO_API_KEY && env.ETORO_USER_KEY),
    cronLast: JSON.parse(cron || 'null'), ntfyLast: JSON.parse(last || 'null'),
    sysLevel: await env.STATE.get('sysLevel'), recAction: await env.STATE.get('recAction'),
    dayLast: await env.STATE.get('dayLast'),
    ntfyQueue: JSON.parse((await env.STATE.get('ntfyQueue')) || '[]').map((m) => ({ title: m.title, until: new Date(m.until * 1000).toISOString(), error: m.error })),
  };
}

// ---------- Cartera de eToro (solo lectura) ----------
// Usa las mismas claves. Con ETORO_ACCOUNT = "demo" lee la cuenta demo; por defecto, la real.
const pick = (o, ...ks) => { for (const k of ks) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const num = (x) => (x === undefined || x === null || x === '' || !isFinite(+x) ? null : +x);

async function instrumentNames(env, ids) {
  const names = {}, missing = [];
  await Promise.all(ids.map(async (id) => { const n = await env.STATE.get('inst:' + id); if (n) names[id] = JSON.parse(n); else missing.push(id); }));
  for (let i = 0; i < missing.length; i += 50) {
    const r = await etoro(env, '/api/v1/market-data/instruments?instrumentIds=' + missing.slice(i, i + 50).join(','));
    if (!r.ok) continue;
    for (const d of (await r.json()).instrumentDisplayDatas || []) {
      const id = pick(d, 'instrumentID', 'instrumentId');
      const v = { name: pick(d, 'instrumentDisplayName', 'displayName') || String(id), symbol: pick(d, 'symbolFull', 'symbol') || '' };
      names[id] = v;
      await env.STATE.put('inst:' + id, JSON.stringify(v), { expirationTtl: 30 * 86400 });
    }
  }
  return names;
}

function openPosition(p) {
  const u = p.unrealizedPnL && typeof p.unrealizedPnL === 'object' ? p.unrealizedPnL : {};
  return {
    id: pick(p, 'positionID', 'positionId'), instrumentId: pick(p, 'instrumentID', 'instrumentId'),
    isBuy: !!p.isBuy, leverage: num(p.leverage) || 1, openRate: num(p.openRate), units: num(p.units),
    amount: num(pick(p, 'amount', 'initialAmountInDollars')), openTime: pick(p, 'openDateTime', 'openTimestamp') || null,
    stopLoss: p.isNoStopLoss ? null : num(p.stopLossRate), takeProfit: p.isNoTakeProfit ? null : num(p.takeProfitRate),
    rate: num(pick(u, 'closeRate') ?? p.closeRate), pnl: num(pick(u, 'pnL', 'pnl') ?? p.pnL ?? (typeof p.unrealizedPnL === 'number' ? p.unrealizedPnL : undefined)),
    copied: !!num(pick(p, 'mirrorID', 'mirrorId')),
  };
}

function closedPosition(t) {
  return {
    id: pick(t, 'positionId', 'positionID'), instrumentId: pick(t, 'instrumentId', 'instrumentID'),
    isBuy: !!t.isBuy, leverage: num(t.leverage) || 1, openRate: num(t.openRate), closeRate: num(t.closeRate), units: num(t.units),
    amount: num(pick(t, 'investment', 'initialInvestment')), openTime: t.openTimestamp || null, closeTime: t.closeTimestamp || null,
    pnl: num(t.netProfit), fees: num(t.fees), copied: !!num(t.parentPositionId),
  };
}

async function portfolio(env, days) {
  const demo = String(env.ETORO_ACCOUNT || 'real').toLowerCase() === 'demo';
  const minDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const histPath = (demo ? '/api/v1/trading/info/demo/trade/history' : '/api/v1/trading/info/trade/history') + `?minDate=${minDate}&pageSize=500`;
  const [rp, rh] = await Promise.all([etoro(env, `/api/v1/trading/info/${demo ? 'demo' : 'real'}/pnl`), etoro(env, histPath)]);
  if (!rp.ok) {
    const hint = rp.status === 401 || rp.status === 403 ? ' Revisa que la clave de eToro sea de la cuenta ' + (demo ? 'demo' : 'real') + ' y tenga permiso de lectura.' : '';
    throw Object.assign(new Error('eToro respondió ' + rp.status + ' al leer la cartera.' + hint), { status: 502 });
  }
  const cp = (await rp.json()).clientPortfolio || {};
  const raw = (cp.positions || []).concat(...(cp.mirrors || []).map((m) => m.positions || []));
  const open = raw.map(openPosition);
  let closed = [], historyError = null;
  if (rh.ok) {
    const h = await rh.json();
    closed = (Array.isArray(h) ? h : h.items || h.trades || []).map(closedPosition)
      .sort((a, b) => Date.parse(b.closeTime || 0) - Date.parse(a.closeTime || 0)).slice(0, 200);
  } else historyError = 'eToro respondió ' + rh.status + ' al leer el historial';
  const names = await instrumentNames(env, [...new Set(open.concat(closed).map((x) => x.instrumentId).filter((x) => x != null))]);
  for (const x of open.concat(closed)) Object.assign(x, names[x.instrumentId] || { name: 'Instrumento ' + x.instrumentId, symbol: '' });
  const sum = (a, k) => a.reduce((s, x) => s + (x[k] || 0), 0);
  return {
    account: demo ? 'demo' : 'real', days, statsFrom: env.STATS_FROM || null, updatedAt: new Date().toISOString(), historyError,
    credit: num(cp.credit), unrealizedPnL: num(typeof cp.unrealizedPnL === 'number' ? cp.unrealizedPnL : pick(cp.unrealizedPnL || {}, 'pnL')) ?? sum(open, 'pnl'),
    invested: sum(open, 'amount'), closedPnL: sum(closed, 'pnl'), open, closed, pyramid: pyrOpts(env),
  };
}

const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Posiciones de tu cuenta de eToro: son privadas, así que piden el mismo PIN que los ajustes.
    if (url.pathname.endsWith('/api/portfolio')) {
      if (request.method !== 'GET') return json({ error: 'No permitido' }, 405);
      if (!env.ADMIN_PIN) return json({ error: 'Falta el secreto ADMIN_PIN en Cloudflare' }, 501);
      if (request.headers.get('x-admin-pin') !== env.ADMIN_PIN) return json({ error: 'PIN incorrecto' }, 403);
      if (!env.ETORO_API_KEY || !env.ETORO_USER_KEY) return json({ error: 'Faltan las claves de eToro en Cloudflare' }, 501);
      // Por defecto, desde STATS_FROM (creación de Cortés) o 30 días.
      const since = Date.parse(env.STATS_FROM || '');
      const auto = isFinite(since) ? Math.ceil((Date.now() - since) / 86400000) : 30;
      const days = Math.min(364, Math.max(1, +url.searchParams.get('days') || auto));
      try { return json(await portfolio(env, days)); } catch (e) { return json({ error: e.message }, e.status || 500); }
    }
    // Estado de los avisos: última comprobación programada y último envío a ntfy.
    if (url.pathname.endsWith('/api/status')) return json(await status(env));
    // Aviso de prueba (con PIN). Con ?run=1 además hace ahora mismo la comprobación de cada 15 min.
    if (url.pathname.endsWith('/api/ntfy-test')) {
      if (request.method !== 'POST') return json({ error: 'No permitido' }, 405);
      if (!env.ADMIN_PIN) return json({ error: 'Falta el secreto ADMIN_PIN en Cloudflare' }, 501);
      if (request.headers.get('x-admin-pin') !== env.ADMIN_PIN) return json({ error: 'PIN incorrecto' }, 403);
      try {
        await ntfy(env, { title: 'Cortés: aviso de prueba', message: 'Si ves esto, los avisos de ntfy funcionan.', tags: ['white_check_mark'], priority: 3 });
      } catch (e) { return json({ ok: false, error: e.message, status: await status(env) }, 502); }
      const run = url.searchParams.get('run') ? await runCron(env, 0) : null; // 0: siempre la comprobación completa
      return json({ ok: true, run, status: await status(env) });
    }
    // Histórico de velas de 1 h (hasta 2.000, filas [t, o, h, l, c]): la app lo une a las 1.000 que da eToro.
    if (url.pathname.endsWith('/api/hours')) {
      return new Response((await env.STATE.get('h1')) || JSON.stringify(SEED_HOURS), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    if (url.pathname.endsWith('/api/recs')) {
      return new Response((await env.STATE.get('recLog')) || 'null', { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    // Semáforo diario: último cálculo (votos, veto, posición) y su prueba en papel.
    if (url.pathname.endsWith('/api/semaforo')) {
      const [day, paper] = await Promise.all([env.STATE.get('day'), env.STATE.get('dayPaper')]);
      return new Response(`{"day":${day || 'null'},"paper":${paper || 'null'}}`, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    // Histórico diario del semáforo (filas [día, o, h, l, c], día = días desde 1970).
    if (url.pathname.endsWith('/api/days')) {
      return new Response((await env.STATE.get('d1')) || JSON.stringify(SEED_DAYS), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    // Paso 1 (movimiento probable, velas de 1 h) y archivo de la prueba en papel de las señales de 1 h.
    if (url.pathname.endsWith('/api/sistema')) {
      const [sys, paper] = await Promise.all([env.STATE.get('sys'), env.STATE.get('sysPaper')]);
      return new Response(`{"sys":${sys || 'null'},"paper":${paper || 'null'}}`, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    if (url.pathname.endsWith('/api/history')) {
      const days = Math.min(HISTORY_DAYS_MAX, Math.max(1, +url.searchParams.get('days') || 14));
      return new Response(`{"days":${days},"candles":${await readHistory(env, days)}}`, {
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }

    const i = url.pathname.indexOf('/etoro/');
    if (i === -1) return env.ASSETS.fetch(request);

    const path = url.pathname.slice(i + '/etoro'.length);
    if (path === '/__ping') return json({ ok: Boolean(env.ETORO_API_KEY && env.ETORO_USER_KEY) });

    // Solo lectura de datos de mercado: el proxy no da acceso a la cartera ni a operar.
    if (request.method !== 'GET' || !path.startsWith('/api/v1/market-data/')) {
      return new Response('No permitido', { status: 403 });
    }
    const upstream = await etoro(env, path + url.search);
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' },
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env, event.scheduledTime));
  },
};

export { checkAndNotify, systemCheck, dailyCheck, lastFinalDay, runCron, ntfyTarget, status };
