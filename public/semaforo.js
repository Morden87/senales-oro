// Semáforo diario del oro: 8 indicadores de tendencia votan una vez al día, al cierre de las 22:00 UTC (lógica pura, sin red;
// la usan el Worker y la app). Estudio: carpeta del proyecto indicadores-oro-5y/ (rules.py, combo.py, yearly.py).
// Se eligió con 2022-24 y se comprobó con 2025-26 (+31 % y +20 % sin apalancamiento, tras costes) y con 2012-17 (−24 %).
// Necesita tendencias largas: es una prueba en papel de 3 meses, no una ventaja demostrada.
//
// · Día = de 22:00 a 22:00 UTC (cierre de Nueva York), sin sábados ni domingos.
// · Cada indicador da +1 (compra), −1 (venta) o 0. Voto = suma ponderada / suma de pesos. COMPRA si > 0,5, VENTA si < −0,5.
// · Veto: fuera del mercado si la volatilidad (ATR 14 / precio) está en el 10 % más alto del último año (250 días).
// · La posición decidida al cierre del día se mantiene hasta el cierre siguiente.
(function (root) {
  const DAY = 86400, CLOSE_UTC_H = 22, THRESHOLD = 0.5, SPREAD = 0.75, NIGHT = 0.00025, DAYS_KEEP = 1500;
  // Pesos del estudio (cuánto batía cada regla a sus versiones al azar en 2022-24, menos 0,5).
  const RULES = [
    { key: 'mes', name: 'Cambio de mes (solo compra)', short: 'Cambio de mes', w: 0.4675 },
    { key: 'ichimoku', name: 'Precio frente a la nube de Ichimoku', short: 'Nube Ichimoku', w: 0.415 },
    { key: 'keltner', name: 'Ruptura del canal de Keltner (EMA 20 ± 2 ATR)', short: 'Keltner', w: 0.4075 },
    { key: 'donchian55', name: 'Ruptura de 55 días', short: 'Ruptura 55 días', w: 0.405 },
    { key: 'up5', name: 'Sube en 5 días', short: 'Sube en 5 días', w: 0.3625 },
    { key: 'ema100', name: 'Precio sobre su media de 100 días', short: 'Precio > media 100', w: 0.36 },
    { key: 'ema10', name: 'Precio sobre su media de 10 días', short: 'Precio > media 10', w: 0.3375 },
    { key: 'ema20_100', name: 'Media de 20 días sobre la de 100', short: 'Media 20 > media 100', w: 0.325 },
  ];
  const W_SUM = RULES.reduce((a, r) => a + r.w, 0);

  // ---------- velas diarias a partir de las de 1 h ----------
  // Número de día: el día D va de las 22:00 UTC de D−1 a las 22:00 UTC de D (como en el estudio: hora + 2 h, día UTC).
  const dayNum = (t) => Math.floor((t + (24 - CLOSE_UTC_H) * 3600) / DAY);
  const weekday = (d) => (d + 4) % 7; // 0 = domingo (el día 0 de 1970 fue jueves)
  const closeTime = (d) => d * DAY + CLOSE_UTC_H * 3600; // cierre del día d, en segundos
  const isoDay = (d) => new Date(d * DAY * 1000).toISOString().slice(0, 10);

  // `h`: velas de 1 h (time en segundos, en orden). Devuelve [{ day, time, open, high, low, close, n }] solo de días laborables
  // con al menos 6 velas. `now` (segundos): solo los días ya cerrados (si no se da, todos).
  function dailyFromHourly(h, now) {
    const out = [];
    for (const k of h) {
      const d = dayNum(k.time), last = out[out.length - 1];
      if (last && last.day === d) { last.high = Math.max(last.high, k.high); last.low = Math.min(last.low, k.low); last.close = k.close; last.n++; }
      else out.push({ day: d, time: d * DAY, open: k.open, high: k.high, low: k.low, close: k.close, n: 1 });
    }
    return out.filter((x) => x.n >= 6 && weekday(x.day) >= 1 && weekday(x.day) <= 5 && (now == null || closeTime(x.day) <= now));
  }

  // Une el histórico diario guardado (filas [día, o, h, l, c]) con los días hechos con velas de 1 h.
  // Solo añade días posteriores al último guardado, y nunca el primero de las velas de 1 h (puede estar a medias).
  // Quita los festivos en los que eToro da velas casi planas (el estudio no los tenía): rango del día < 15 % del ATR.
  function mergeDays(rows, fromHourly) {
    const days = (rows || []).map((r) => ({ day: r[0], time: r[0] * DAY, open: r[1], high: r[2], low: r[3], close: r[4] }));
    const lastDay = days.length ? days[days.length - 1].day : -Infinity;
    const firstH = fromHourly.length ? fromHourly[0].day : Infinity;
    let a = null;
    for (const k of fromHourly) {
      if (k.day <= lastDay || k.day === firstH) continue;
      if (!a) a = atrSeries(days);
      if (days.length && k.high - k.low < 0.15 * a[a.length - 1]) continue; // festivo
      days.push({ day: k.day, time: k.day * DAY, open: k.open, high: k.high, low: k.low, close: k.close });
      a = atrSeries(days.slice(-200)); // basta para el ATR de 14 días y ahorra CPU
    }
    return days.slice(-DAYS_KEEP);
  }
  const toRows = (days) => days.map((k) => [k.day, +k.open.toFixed(3), +k.high.toFixed(3), +k.low.toFixed(3), +k.close.toFixed(3)]);

  // ---------- indicadores (como pandas: ewm con adjust=False, rolling con la ventana completa) ----------
  function ema(v, n) { const a = 2 / (n + 1); const out = []; let e; v.forEach((x, i) => { e = i ? e + a * (x - e) : x; out.push(e); }); return out; }
  function atrSeries(d, n = 14) {
    const out = []; let e;
    d.forEach((k, i) => {
      const tr = i ? Math.max(k.high - k.low, Math.abs(k.high - d[i - 1].close), Math.abs(k.low - d[i - 1].close)) : k.high - k.low;
      e = i ? e + (tr - e) / n : tr; out.push(e);
    });
    return out;
  }
  // máximo / mínimo de v[i-n+1 .. i] (NaN si no hay n valores)
  const rollMax = (v, n, i) => { if (i < n - 1) return NaN; let m = -Infinity; for (let j = i - n + 1; j <= i; j++) m = Math.max(m, v[j]); return m; };
  const rollMin = (v, n, i) => { if (i < n - 1) return NaN; let m = Infinity; for (let j = i - n + 1; j <= i; j++) m = Math.min(m, v[j]); return m; };
  const sgn = (x) => (isFinite(x) ? Math.sign(x) : 0);
  function quantile(arr, q) { // como pandas (interpolación lineal)
    const s = arr.filter((x) => isFinite(x)).sort((a, b) => a - b); if (!s.length) return NaN;
    const pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }

  // Para cada día: votos de los 8 indicadores, voto total, veto y posición para el día siguiente (+1, −1 o 0).
  // opts.tail: solo calcula el veto (lo más costoso) en los últimos `tail` días; los anteriores quedan con pos = null.
  function series(d, opts = {}) {
    const n = d.length; if (!n) return [];
    const c = d.map((k) => k.close), hi = d.map((k) => k.high), lo = d.map((k) => k.low);
    const a = atrSeries(d), e10 = ema(c, 10), e20 = ema(c, 20), e100 = ema(c, 100);
    const vol = c.map((x, i) => a[i] / x);
    const out = []; let kel = 0, don = 0;
    for (let i = 0; i < n; i++) {
      const v = {};
      v.mes = (() => { const dd = new Date(d[i].day * DAY * 1000).getUTCDate(); return dd >= 26 || dd <= 3 ? 1 : 0; })();
      // Ichimoku: nube = (tenkan 9 + kijun 26)/2 y punto medio de 52 días, ambos desplazados 26 días
      const j = i - 26;
      const sa = j >= 0 ? ((rollMax(hi, 9, j) + rollMin(lo, 9, j)) / 2 + (rollMax(hi, 26, j) + rollMin(lo, 26, j)) / 2) / 2 : NaN;
      const sb = j >= 0 ? (rollMax(hi, 52, j) + rollMin(lo, 52, j)) / 2 : NaN;
      v.ichimoku = c[i] > Math.max(sa, sb) ? 1 : c[i] < Math.min(sa, sb) ? -1 : 0; // con NaN, ambas comparaciones son falsas
      const k = c[i] > e20[i] + 2 * a[i] ? 1 : c[i] < e20[i] - 2 * a[i] ? -1 : 0; if (k) kel = k; v.keltner = kel;
      const dh = i ? rollMax(hi, 55, i - 1) : NaN, dl = i ? rollMin(lo, 55, i - 1) : NaN;
      const dn = c[i] > dh ? 1 : c[i] < dl ? -1 : 0; if (dn) don = dn; v.donchian55 = don;
      v.up5 = i >= 5 ? sgn(c[i] - c[i - 5]) : 0;
      v.ema100 = sgn(c[i] - e100[i]); v.ema10 = sgn(c[i] - e10[i]); v.ema20_100 = sgn(e20[i] - e100[i]);
      const score = RULES.reduce((s, r) => s + v[r.key] * r.w, 0) / W_SUM;
      const raw = score > THRESHOLD ? 1 : score < -THRESHOLD ? -1 : 0;
      const skip = opts.tail && i < n - opts.tail;
      const win = skip ? [] : vol.slice(Math.max(0, i - 249), i + 1);
      const volQ = win.length >= 120 ? quantile(win, 0.9) : NaN;
      const veto = vol[i] > volQ;
      out.push({ day: d[i].day, date: isoDay(d[i].day), close: c[i], atr: a[i], votes: v, score, raw, vol: vol[i], volQ, veto, pos: skip ? null : veto ? 0 : raw });
    }
    return out;
  }

  const SIDE = { 1: 'COMPRA', '-1': 'VENTA', 0: 'FUERA' };
  // Estado del último día cerrado, para mostrarlo.
  function evaluate(d, opts = {}) {
    const s = series(d, opts); if (s.length < 130) return null;
    const o = s[s.length - 1];
    return { ...o, side: SIDE[o.pos], rawSide: SIDE[o.raw], closeTime: closeTime(o.day), nextClose: nextCloseAfter(closeTime(o.day)),
      rules: RULES.map((r) => ({ ...r, vote: o.votes[r.key] })), series: s };
  }
  // Próximo cierre diario (22:00 UTC de un día laborable) posterior a t.
  function nextCloseAfter(t) { let d = dayNum(t) + 1; while (weekday(d) === 0 || weekday(d) === 6) d++; return closeTime(d); }

  // Prueba en papel, desde cero. state = { since, lastDay, open, closed }. Recorre los días cerrados posteriores a lastDay.
  // Como en el estudio: entra y sale al cierre del día (22:00 UTC), con 0,75 $ de diferencial por operación (la mitad al entrar
  // y la mitad al salir) y la comisión nocturna de eToro (0,025 % del precio por cada día laborable con la posición abierta,
  // unos 6,6 % al año). Resultado en $ por onza y en % del precio (sin apalancamiento).
  function paper(state, s) {
    const st = { since: null, lastDay: null, open: null, closed: [], ...(state || {}) };
    const ev = [];
    if (!s.length) return { state: st, events: ev };
    if (st.lastDay == null) st.lastDay = s[s.length - 1].day - 1; // primera vez: empieza con el último día cerrado, sin rellenar el pasado
    let prev = null;
    for (const o of s) {
      if (o.day <= st.lastDay) { prev = o; continue; }
      if (st.since == null) st.since = o.day;
      const t = st.open;
      if (t && prev) t.fees = +(t.fees + NIGHT * prev.close).toFixed(4); // la noche (o el fin de semana) de prev a o
      const dir = t ? (t.side === 'COMPRA' ? 1 : -1) : 0;
      if (t && o.pos !== dir) {
        const gross = dir * (o.close - t.entry), pnl = +(gross - SPREAD - t.fees).toFixed(2);
        const c = { ...t, exitDay: o.day, exitDate: o.date, exit: o.close, days: o.day - t.day, pnl, pct: +(pnl / t.entry * 100).toFixed(3) };
        st.closed.push(c); st.open = null; ev.push({ type: 'close', trade: c, day: o });
      }
      if (o.pos !== 0 && !st.open) {
        st.open = { side: SIDE[o.pos], day: o.day, date: o.date, entry: o.close, atr: +o.atr.toFixed(2), fees: 0 };
        ev.push({ type: 'open', trade: st.open, day: o });
      }
      if (!t && o.pos === 0 && st.closed.length === 0 && !ev.length && o.day === st.since) ev.push({ type: 'start', day: o });
      st.lastDay = o.day; prev = o;
    }
    st.closed = st.closed.slice(-500);
    return { state: st, events: ev };
  }

  // Resumen: operaciones cerradas y, si hay una abierta, su resultado al precio dado.
  function stats(st, price) {
    const c = (st && st.closed) || [], wins = c.filter((t) => t.pnl > 0).length;
    const pct = c.reduce((a, t) => a + t.pct, 0), usd = c.reduce((a, t) => a + t.pnl, 0);
    const o = st && st.open;
    const openPnl = o && isFinite(price) ? +((o.side === 'COMPRA' ? 1 : -1) * (price - o.entry) - SPREAD - o.fees).toFixed(2) : null;
    return { n: c.length, wins, hit: c.length ? wins / c.length : null, pct, usd, openPnl, openPct: openPnl == null ? null : openPnl / o.entry * 100 };
  }

  root.GoldDay = { RULES, THRESHOLD, SPREAD, NIGHT, DAYS_KEEP, SIDE, dayNum, weekday, closeTime, isoDay, nextCloseAfter,
    dailyFromHourly, mergeDays, toRows, series, evaluate, paper, stats };
})(typeof window !== 'undefined' ? window : globalThis);
