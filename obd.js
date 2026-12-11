'use strict';
// OBD2 gauges: a Car Scanner CSV log drawn live over the video (no pre-rendered overlay video).
// The gauges are one text-layer clip with fxType 'obd', so preview and export both draw them. They follow the SOURCE time of the
// video under them (log time = offset + video source time), so cutting, moving or speeding up the video keeps them in sync.
//   c.obdLog   id of the log (kept once in IndexedDB, not in the clip: every undo step copies all clips)
//   c.obdSync  { "video file name": seconds into the log when that file starts }
//   c.obdGps   id of a GPS file that gives the route, GPS speed and altitude; c.obdGpsOff moves it (seconds)
(() => {
// ---------- log file ----------
const SPEED = ['Vehicle speed', 'Speed (GPS)'], RPM = 'Engine RPM', COOL = 'Engine coolant temperature', FUEL = 'Calculated instant fuel rate';

function table(text) {   // csv -> its lines, a splitter for one line, and the delimiter
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) throw new Error('the file has no rows');
  const delim = [';', ',', '\t'].reduce((a, b) => (lines[0].split(b).length > lines[0].split(a).length ? b : a));
  const split = line => {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
      else if (ch === delim && !q) { out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  return { lines, split, delim };
}
function parseLog(text) {   // both Car Scanner exports: one row per reading (SECONDS;PID;VALUE;UNITS), or a time column plus one column per reading
  const { lines, split, delim } = table(text);
  const num = s => (s == null || s === '' ? NaN : +(delim === ',' ? s : s.replace(',', '.')));
  const secs = s => { const p = (s || '').split(':'); return p.length === 3 ? +p[0] * 3600 + +p[1] * 60 + +p[2] : num(s); };
  const head = split(lines[0]), low = head.map(h => h.toLowerCase()), col = (...n) => low.findIndex(h => n.includes(h));
  const iT = col('seconds', 'time', 'sec'), iP = col('pid'), iV = col('value'), iU = col('units', 'unit');
  const iLa = low.findIndex(h => /^lat/.test(h)), iLo = low.findIndex(h => /^lon/.test(h));
  if (iT < 0) throw new Error('no time column: this is not a Car Scanner CSV export');
  const pts = new Map(), pos = [];
  const add = (p, u, t, v) => { if (!p || !isFinite(v)) return; let s = pts.get(p); if (!s) pts.set(p, s = { u, a: [] }); s.a.push([t, v]); };
  const wide = iP < 0 || iV < 0 ? head.map((h, i) => { if (i === iT || i === iLa || i === iLo || !h) return null; const m = /^(.*\S)\s*\(([^()]*)\)$/.exec(h); return m ? [m[1], m[2]] : [h, '']; }) : null;
  let last = -Infinity, day = 0, t0 = Infinity;
  for (let k = 1; k < lines.length; k++) {
    const c = split(lines[k]);
    let t = secs(c[iT]);
    if (!isFinite(t)) continue;
    if (t + day < last - 43200) day += 86400;   // the drive went past midnight
    t += day; last = t; t0 = Math.min(t0, t);
    const la = num(c[iLa]), lo = num(c[iLo]);
    if (isFinite(la) && isFinite(lo) && (la || lo)) pos.push([t, la, lo]);
    if (wide) wide.forEach((w, i) => w && add(w[0], w[1], t, num(c[i])));
    else add(c[iP], iU < 0 ? '' : c[iU] || '', t, num(c[iV]));
  }
  if (!pts.size) throw new Error('no readings found: this is not a Car Scanner CSV export');
  const series = {};
  let dur = 0;
  for (const [p, s] of pts) {
    const a = s.a.filter(([, v]) => !(p === COOL && v < -20)).sort((x, y) => x[0] - y[0]);   // below -20 is a sensor drop-out
    if (!a.length) continue;
    dur = Math.max(dur, a[a.length - 1][0] - t0);
    series[p] = { u: s.u, t: Float32Array.from(a, x => x[0] - t0), v: Float32Array.from(a, x => x[1]) };
  }
  const log = { clock0: t0, dur, series, speed: SPEED.find(p => series[p]) || null };
  log.route = routeOf(pos, t0);
  log.gear = gearsOf(log);
  return log;
}
function routeOf(pos, t0) {   // positions scaled into a 1 x 1 box, north up
  const p = pos.sort((a, b) => a[0] - b[0]).filter((a, i, all) => !i || a[1] !== all[i - 1][1] || a[2] !== all[i - 1][2]);
  if (p.length < 2) return null;
  const k = Math.cos(p[0][1] * Math.PI / 180), xs = p.map(a => a[2] * k), ys = p.map(a => -a[1]);
  const min = a => a.reduce((m, v) => Math.min(m, v)), max = a => a.reduce((m, v) => Math.max(m, v));
  const x0 = min(xs), y0 = min(ys), w = max(xs) - x0, h = max(ys) - y0, s = Math.max(w, h);
  if (!s) return null;
  return { t: Float32Array.from(p, a => a[0] - t0), x: Float32Array.from(xs, v => (v - x0 + (s - w) / 2) / s), y: Float32Array.from(ys, v => (v - y0 + (s - h) / 2) / s), la: Float64Array.from(p, a => a[1]), lo: Float64Array.from(p, a => a[2]) };
}
function gearsOf(log) {   // {t, v, est}: the car's own gear reading, or gears found from speed per 1000 rpm (each gear is one fixed ratio)
  const own = Object.keys(log.series).find(p => /gear/i.test(p));
  if (own) return { ...log.series[own], est: false };
  const sp = log.series['Vehicle speed'], rp = log.series[RPM];
  if (!sp || !rp) return null;
  const r = [];   // [time, km/h per 1000 rpm] while moving, with the rpm read at most 1 s before the speed
  for (let i = 0, j = 0; i < sp.t.length; i++) {
    while (j + 1 < rp.t.length && rp.t[j + 1] <= sp.t[i]) j++;
    const d = sp.t[i] - rp.t[j];
    if (d >= 0 && d <= 1 && sp.v[i] >= 8 && rp.v[j] >= 700) r.push([sp.t[i], sp.v[i] * 1000 / rp.v[j]]);
  }
  if (r.length < 30) return null;
  // ponytail: gears are the peaks of the ratio histogram; a slipping automatic or a very short drive blurs them. Upgrade: let the user type the ratios.
  const B = 0.5, h = new Array(160).fill(0);
  for (const [, x] of r) { const b = Math.floor(x / B); if (b < h.length) h[b]++; }
  const s = h.map((_, i) => (h[i - 2] || 0) + (h[i - 1] || 0) + h[i] + (h[i + 1] || 0) + (h[i + 2] || 0)), kept = [];
  s.forEach((n, i) => {
    if (n < r.length * 0.04 || n <= (s[i - 1] || 0) || n < (s[i + 1] || 0)) return;
    const x = (i + 0.5) * B, prev = kept[kept.length - 1];
    if (prev && x < prev.x * 1.15) { if (n > prev.n) kept[kept.length - 1] = { x, n }; } else kept.push({ x, n });
  });
  const t = [], v = [];
  for (const [tt, x] of r) {
    let g = -1;
    kept.forEach((p, i) => { if (Math.abs(p.x - x) <= p.x * 0.12 && (g < 0 || Math.abs(p.x - x) < Math.abs(kept[g].x - x))) g = i; });
    if (g >= 0) { t.push(tt); v.push(g + 1); }
  }
  return t.length ? { t: Float32Array.from(t), v: Float32Array.from(v), est: true } : null;
}
function idx(a, t) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= t) lo = m + 1; else hi = m; } return lo - 1; }   // last reading at or before t
function valueAt(s, t, hold, smooth = true) {   // null when the last reading is older than hold seconds
  if (!s) return null;
  const i = idx(s.t, t);
  if (i < 0) return null;
  const gap = i + 1 < s.t.length ? s.t[i + 1] - s.t[i] : Infinity;
  if (smooth && gap > 0 && gap <= 3) return s.v[i] + (s.v[i + 1] - s.v[i]) * (t - s.t[i]) / gap;
  return t - s.t[i] <= hold ? s.v[i] : null;
}
function pullAways(s) {   // times the car starts moving after standing still
  const out = [];
  let still = false;
  for (let i = 0; s && i < s.t.length; i++) { if (s.v[i] < 1) still = true; else if (still && s.v[i] >= 3) { out.push(i && s.v[i - 1] < 1 ? s.t[i - 1] : s.t[i]); still = false; } }
  return out;
}
function tripOf(log) {   // running distance (km), top speed and peak g at every speed reading, and the times that split the drive into 3 equal distances
  const s = log.series[log.speed];
  if (!s) return null;
  const n = s.t.length, km = new Float32Array(n), top = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const dt = i ? s.t[i] - s.t[i - 1] : 0;
    km[i] = i ? km[i - 1] + (dt <= 10 ? (s.v[i] + s.v[i - 1]) / 2 * dt / 3600 : 0) : 0;   // a longer gap is missing data, not driving
    top[i] = Math.max(i ? top[i - 1] : 0, s.v[i]);
  }
  const own = log.series['Vehicle acceleration'], g = own || { t: s.t, v: s.v.map((v, i) => {   // no acceleration in the log: the change of speed over about 2 s
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1), dt = s.t[b] - s.t[a];
    return dt > 0 && dt <= 5 ? (s.v[b] - s.v[a]) / 3.6 / dt / 9.81 : 0;
  }) };
  const peak = new Float32Array(g.t.length);
  g.v.forEach((v, i) => { peak[i] = Math.max(i ? peak[i - 1] : 0, Math.abs(v)); });
  const total = n ? km[n - 1] : 0, at = f => s.t[Math.max(0, km.findIndex(v => v >= total * f))];
  return { t: s.t, km, top, g, peak, total, cuts: total > 0 ? [0, at(1 / 3), at(2 / 3), at(1)] : null };
}
function lacksOf(log) {   // what the log cannot show, in words: readings it does not have, and readings that start late or stop early
  const S = log.series, mm = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const all = [['speed', S[log.speed]], ['RPM', S[RPM]], ['gear', log.gear], ['coolant temperature', S[COOL]], ['fuel rate', S[FUEL]], ['route', log.route]];
  const none = all.filter(([, s]) => !s).map(([n]) => n), part = [];
  for (const [n, s] of all) {
    if (!s || n === 'gear' || n === 'route') continue;   // gear has no reading while standing still
    const a = s.t[0], b = s.t[s.t.length - 1];
    if (a > 30 || log.dur - b > 150) part.push(`${n} only from ${mm(a)} to ${mm(b)}`);
  }
  return [none.length && 'Not recorded in this log: ' + none.join(', ') + '.', part.length && 'Recorded for part of the drive: ' + part.join('; ') + '.'].filter(Boolean).join(' ');
}
// ---------- GPS file (GPX, KML, TCX, NMEA or CSV) -> the same kind of log, with GPS speed, altitude and route ----------
function parseGps(text) {
  const tag = (s, k) => { const m = new RegExp(`<(?:\\w+:)?${k}\\b[^>]*>\\s*([^<]+)`, 'i').exec(s || ''); return m ? m[1].trim() : ''; }, n = parseFloat, at = s => Date.parse(s) / 1000;
  const fix = [];   // [unix seconds, latitude, longitude, altitude m, speed km/h]
  if (/<(?:\w+:)?trkpt\b/i.test(text)) {
    for (const [, a, b] of text.matchAll(/<(?:\w+:)?trkpt\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?trkpt>)/gi)) {
      const q = k => n((new RegExp(`\\b${k}\\s*=\\s*["']([^"']+)`).exec(a) || [])[1]);
      fix.push([at(tag(b, 'time')), q('lat'), q('lon'), n(tag(b, 'ele')), n(tag(b, 'speed')) * 3.6]);
    }
  } else if (/<(?:\w+:)?Trackpoint\b/.test(text)) {
    for (const [, b] of text.matchAll(/<(?:\w+:)?Trackpoint\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Trackpoint>/g)) fix.push([at(tag(b, 'Time')), n(tag(b, 'LatitudeDegrees')), n(tag(b, 'LongitudeDegrees')), n(tag(b, 'AltitudeMeters')), n(tag(b, 'Speed')) * 3.6]);
  } else if (/<kml\b/i.test(text)) {
    const when = [...text.matchAll(/<when>\s*([^<]+)/g)], pos = [...text.matchAll(/<gx:coord>\s*([^<]+)/g)];
    pos.forEach((p, i) => { const [lo, la, alt] = p[1].trim().split(/\s+/).map(n); fix.push([when[i] ? at(when[i][1].trim()) : NaN, la, lo, alt, NaN]); });
    if (!pos.length) throw new Error('its points have no times, so it cannot follow the video');
  } else if (/\$G[A-Z]RMC,/.test(text)) {
    const deg = (v, h) => (Math.floor(n(v) / 100) + n(v) % 100 / 60) * (/[SW]/.test(h) ? -1 : 1), alt = new Map();
    for (const [, l] of text.matchAll(/\$G[A-Z]GGA,([^*\r\n]*)/g)) { const c = l.split(','); alt.set(c[0], n(c[8])); }
    for (const [, l] of text.matchAll(/\$G[A-Z]RMC,([^*\r\n]*)/g)) {
      const c = l.split(','), h = c[0], d = c[8] || '';
      if (c[1] === 'A') fix.push([Date.UTC(2000 + +d.slice(4, 6), d.slice(2, 4) - 1, +d.slice(0, 2), +h.slice(0, 2), +h.slice(2, 4)) / 1000 + n(h.slice(4)), deg(c[2], c[3]), deg(c[4], c[5]), alt.get(h) ?? NaN, n(c[6]) * 1.852]);
    }
  } else if (/^\s*</.test(text)) throw new Error('there is no GPS track in it');
  else {
    const { lines, split } = table(text), head = split(lines[0] || '').map(h => h.toLowerCase()), col = re => head.findIndex(h => re.test(h)), v = s => n((s || '').replace(',', '.'));
    const la = col(/^lat/), lo = col(/^(lon|lng)/), al = col(/^(alt|ele)/), sp = col(/speed|velocity/), iD = col(/^date$/), iT = col(/time|utc/);
    if (la < 0 || lo < 0) throw new Error('it has no latitude and longitude columns');
    const unit = sp < 0 ? NaN : /km/.test(head[sp]) ? 1 : /mph/.test(head[sp]) ? 1.609344 : /m\/s|mps/.test(head[sp]) ? 3.6 : /kn/.test(head[sp]) ? 1.852 : NaN;   // without a unit the speed comes from the positions
    const when = s => (/^\d+(\.\d+)?$/.test(s) ? (+s > 1e11 ? s / 1000 : +s > 1e8 ? +s : NaN) : at(s));
    for (const l of lines.slice(1)) { const c = split(l); fix.push([when(iT < 0 ? c[iD] : iD < 0 ? c[iT] : c[iD] + ' ' + c[iT]), v(c[la]), v(c[lo]), v(c[al]), v(c[sp]) * unit]); }
    if (!fix.some(f => isFinite(f[0]))) {   // only a time of day: a Car Scanner export
      const log = parseLog(text), r = log.route;
      if (!r) throw new Error('it has no GPS positions');
      if (log.speed) return { ...log, gps: true };
      return { ...gpsLog(Array.from(r.t, (t, i) => [t, r.la[i], r.lo[i], NaN, NaN])), clock0: log.clock0 + r.t[0] };
    }
  }
  if (fix.length && !fix.some(f => isFinite(f[0]))) throw new Error('its points have no times, so it cannot follow the video');
  return gpsLog(fix);
}
function gpsLog(fix) {
  const p = fix.filter(f => isFinite(f[0]) && Math.abs(f[1]) <= 90 && Math.abs(f[2]) <= 180 && (f[1] || f[2])).sort((a, b) => a[0] - b[0]).filter((f, i, all) => !i || f[0] > all[i - 1][0]);
  if (p.length < 2) throw new Error('there is no GPS track with times in it');
  const t0 = p[0][0], dur = p[p.length - 1][0] - t0, d = new Date(t0 * 1000), k = 111320 * Math.cos(p[0][1] * Math.PI / 180);
  if (dur > 7 * 86400) throw new Error('it covers more than a week: export only the drive you need');
  const T = p.map(f => f[0] - t0), X = p.map(f => (f[2] - p[0][2]) * k), Y = p.map(f => (f[1] - p[0][1]) * 111320), V = p.map(f => f[4]), own = V.filter(isFinite).length > p.length / 2;
  const lost = T.map((t, i) => i + 1 < T.length && T[i + 1] - t > 30 && Math.hypot(X[i + 1] - X[i], Y[i + 1] - Y[i]) > 100);   // no signal, e.g. a tunnel: no speed. A long gap without driving is the car standing still.
  const mix = (a, t) => { const i = Math.min(idx(T, t), T.length - 2); return a[i] + (a[i + 1] - a[i]) * (t - T[i]) / (T[i + 1] - T[i]); }, st = [], sv = [];
  for (let t = 0; t <= dur; t++) {   // one speed per second, whatever the logger's own pace
    const a = Math.max(0, t - 1.5), b = Math.min(dur, t + 1.5);
    if (lost[idx(T, a)] || lost[idx(T, b)]) continue;
    const v = own ? mix(V, t) : Math.hypot(mix(X, b) - mix(X, a), mix(Y, b) - mix(Y, a)) / (b - a) * 3.6;
    if (v >= 0 && v < 400) { st.push(t); sv.push(v); }
  }
  const alt = p.map((f, i) => [T[i], f[3]]).filter(f => isFinite(f[1])), series = {}, route = routeOf(p.map(f => [f[0], f[1], f[2]]), t0);
  if (!route) throw new Error('the position never changes');
  if (st.length) series['Speed (GPS)'] = { u: 'km/h', t: Float32Array.from(st), v: Float32Array.from(sv) };
  if (alt.length > 1) series['Altitude (GPS)'] = { u: 'm', t: Float32Array.from(alt, f => f[0]), v: Float32Array.from(alt, f => f[1]) };
  return { clock0: d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds() + d.getMilliseconds() / 1000, dur, series, speed: st.length ? 'Speed (GPS)' : null, route, gear: null, gps: true, day: [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(v => String(v).padStart(2, '0')).join('-') };   // GPS files use UTC: the clock is shown in this computer's time zone
}
function gapOf(car, gps) {   // seconds from the start of the car log to the start of the GPS file, and what that is based on
  const raw = gps.clock0 - car.clock0, d = raw - Math.round(raw / 86400) * 86400, over = q => Math.min(car.dur, d + q + gps.dur) - Math.max(0, d + q);
  if (over(0) > 0) return { d, by: 'clock' };
  let best = 0, zone = null;
  for (let i = 1; i <= 56; i++) for (const q of [i * 900, -i * 900]) if (over(q) > best + 1) { best = over(q); zone = q; }   // the clocks do not meet: try other time zones
  return zone != null ? { d: d + zone, by: 'zone' } : { d: 0, by: 'start' };
}
function dayGap(car, gps) {   // both days when the two files are from different days, else '' (a car log has its day only in the file name)
  const [a, b] = [car, gps].map(l => l.day || (/\d{4}-\d\d-\d\d/.exec(l.name) || [])[0]);
  return a && b && a !== b ? `${a} and ${b}` : '';
}
function matchSpeed(car, gps) {   // where the two speed curves fit best -> { d: seconds from the start of the car log to the start of the GPS file, r: 1 = the same curve }, or null
  const A = car.series[car.speed], B = gps.series[gps.speed], list = (s, dur, at = 0) => Array.from({ length: Math.floor(dur) + 1 }, (_, i) => valueAt(s, i + at, 3));
  if (!A || !B) return null;
  const a = list(A, car.dur), need = Math.max(60, Math.min(car.dur, gps.dur) / 2);   // a short overlap can look alike by chance
  const fit = (b, q) => {   // correlation of the two speeds, with b starting q seconds into a
    let n = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0;
    for (let i = Math.max(0, q), end = Math.min(a.length, b.length + q); i < end; i++) { const u = a[i], v = b[i - q]; if (u == null || v == null) continue; n++; x += u; y += v; xx += u * u; yy += v * v; xy += u * v; }
    const w = (n * xx - x * x) * (n * yy - y * y);
    return n >= need && w > 0 ? (n * xy - x * y) / Math.sqrt(w) : -1;
  };
  const b = list(B, gps.dur);
  let best = { d: 0, r: -1 };
  for (let q = -b.length; q < a.length; q++) { const r = fit(b, q); if (r > best.r) best = { d: q, r }; }
  const whole = best.d;
  if (best.r > 0) for (let f = -9; f <= 9; f++) { const r = fit(list(B, gps.dur, f / 10), whole); if (r > best.r) best = { d: +(whole - f / 10).toFixed(1), r }; }   // then to a tenth of a second
  return best.r > 0 ? best : null;
}
function matchMotion(seen, log) {   // seen: [second of the video, how much the picture moves] -> { d: log time when the video starts, r: how well it fits, next: the best fit anywhere else }, or null
  const s = log.series[log.speed], cap = seen.map(q => q[1]).sort((a, b) => a - b)[Math.floor(seen.length * 0.95)];
  if (!s || seen.length < 20) return null;
  const V = Array.from({ length: Math.floor(log.dur) + 2 }, (_, i) => { const v = valueAt(s, i, 5); return v == null ? NaN : 1 - Math.exp(-v / 15); });   // the picture stops changing much more above town speed
  const last = seen[seen.length - 1][0], need = Math.max(20, seen.length * Math.min(1, log.dur / last) / 2);
  const fit = d => {
    let n = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0;
    for (const [t, m] of seen) { const i = Math.floor(t + d), v = i < 0 ? NaN : V[i] + (V[i + 1] - V[i]) * (t + d - i), u = Math.min(m, cap); if (!(v >= 0)) continue; n++; x += u; y += v; xx += u * u; yy += v * v; xy += u * v; }
    const w = (n * xx - x * x) * (n * yy - y * y);
    return n >= need && w > 1e-12 ? (n * xy - x * y) / Math.sqrt(w) : -1;
  };
  const all = [];
  for (let d = -Math.floor(last); d < log.dur; d += 0.5) all.push([d, fit(d)]);
  let best = all.reduce((a, b) => (b[1] > a[1] ? b : a));
  const next = all.reduce((m, q) => (Math.abs(q[0] - best[0]) > 15 ? Math.max(m, q[1]) : m), -1), about = best[0];
  for (let k = -5; k <= 5; k++) { const d = about + k / 10, f = fit(d); if (f > best[1]) best = [d, f]; }
  return best[1] > 0 ? { d: +best[0].toFixed(1), r: best[1], next } : null;
}
function combine(car, gps, shift = 0) {   // the car's readings with the route, GPS speed and altitude of the GPS file
  const d = gapOf(car, gps).d + shift, move = s => ({ ...s, t: s.t.map(v => v + d) }), series = { ...car.series };
  for (const k of Object.keys(gps.series)) if (/gps/i.test(k)) series[k] = move(gps.series[k]);
  return { name: car.name, clock0: car.clock0, dur: Math.max(car.dur, d + gps.dur), series, speed: SPEED.find(k => series[k]) || null, route: move(gps.route), gear: car.gear, ways: gps.ways };
}

// ---------- position, heading and slope on the road ----------
function navOf(log) {   // route in metres (x east, y south) with the distance and heading every 5 m or more; null without positions
  if (log.nav !== undefined) return log.nav;
  const R = log.route;
  if (!R || !R.la) return (log.nav = null);   // a log saved by an older version has no positions
  const k = 111320 * Math.cos(R.la[0] * Math.PI / 180), xy = (la, lo) => [(lo - R.lo[0]) * k, (R.la[0] - la) * 111320];
  const P = Array.from(R.t, (t, i) => [t, ...xy(R.la[i], R.lo[i])]).filter((p, i) => !(R.t[i + 1] - p[0] < 0.2)), D = [[...P[0], 0]];   // P: one position per moment (Car Scanner writes several at once that jump back and forth). D: [time, x, y, metres driven, heading]
  for (const p of P) { const q = D[D.length - 1], m = Math.hypot(p[1] - q[1], p[2] - q[2]); if (m >= 5) D.push([...p, q[3] + m]); }   // smaller steps are GPS noise
  D.forEach((q, i) => { const a = D[Math.max(0, i - 1)], b = D[Math.min(D.length - 1, i + 1)]; q[4] = Math.atan2(b[1] - a[1], a[2] - b[2]); });
  return (log.nav = { xy, P, D, t: Float32Array.from(P, p => p[0]), dt: Float32Array.from(D, q => q[0]) });
}
function placeAt(nav, t) {   // -> { x, y, m: metres driven, deg: 0 = north and 90 = east, j: last point passed }
  const { P, D } = nav, i = Math.max(0, idx(nav.t, t)), j = Math.max(0, idx(nav.dt, t)), a = P[i], b = P[i + 1] || a, u = t > a[0] && b !== a && b[0] - a[0] <= 30 ? (t - a[0]) / (b[0] - a[0]) : 0;
  const q = D[j], w = D[j + 1] || q, turn = Math.atan2(Math.sin(w[4] - q[4]), Math.cos(w[4] - q[4])), f = w === q || t < q[0] ? 0 : (t - q[0]) / (w[0] - q[0]);
  return { x: a[1] + (b[1] - a[1]) * u, y: a[2] + (b[2] - a[2]) * u, m: q[3], deg: ((q[4] + turn * f) * 180 / Math.PI + 360) % 360, j };
}
// ponytail: slope = straight line through the altitudes 200 m before and after the car. GPS altitude is rough, so it is an estimate; a height map would be exact.
function slopeAt(alt, tr, t) {   // 0.02 = 2 % up; null when there is too little to go on
  const i = alt && tr ? idx(tr.t, t) : -1;
  if (i < 0) return null;
  let a = i, b = i;
  while (a > 0 && tr.km[i] - tr.km[a - 1] <= 0.2) a--;
  while (b + 1 < tr.t.length && tr.km[b + 1] - tr.km[i] <= 0.2) b++;
  const bins = new Map();   // one average per 10 m, so standing still does not count more
  for (let q = Math.max(0, idx(alt.t, tr.t[a])); q < alt.t.length && alt.t[q] <= tr.t[b]; q++) {
    const m = tr.km[Math.max(0, idx(tr.t, alt.t[q]))] * 1000, k = Math.floor(m / 10), o = bins.get(k) || [0, 0, 0];
    bins.set(k, [o[0] + m, o[1] + alt.v[q], o[2] + 1]);
  }
  const p = [...bins.values()].map(o => [o[0] / o[2], o[1] / o[2]]), mean = k => p.reduce((s, q) => s + q[k], 0) / p.length;
  if (p.length < 5) return null;
  const mx = mean(0), my = mean(1), v = p.reduce((s, q) => s + (q[0] - mx) * (q[1] - my), 0) / p.reduce((s, q) => s + (q[0] - mx) ** 2, 0);
  return Math.abs(v) <= 0.15 ? v : null;   // steeper than 15 % is a jump in the GPS altitude, not a road
}
if (typeof module !== 'undefined') { module.exports = { parseLog, parseGps, gapOf, combine, navOf, placeAt, slopeAt, dayGap, matchSpeed, matchMotion, valueAt, pullAways, tripOf, lacksOf }; return; }   // obd.test.js

// ---------- logs: in memory and in the browser database ----------
const logs = new Map();   // id -> log, or null while loading / when missing
function logOf(id) {
  if (!id) return null;
  if (!logs.has(id)) {
    logs.set(id, null);
    Promise.all(['obd:', 'obdmap:'].map(k => idb('kv', 'readonly', st => st.get(k + id)))).then(([l, ways]) => { if (l && !logs.get(id)) { l.ways = ways; logs.set(id, l); draw(); const c = selClip(); if (c && (c.obdLog === id || c.obdGps === id)) renderInspector(); } }).catch(() => {});
  }
  return logs.get(id);
}
const pairs = new Map();   // car log and GPS file put together, until one of them or the shift changes
function dataOf(c) {   // what the gauges of this clip show
  const car = logOf(c.obdLog), gps = logOf(c.obdGps), key = c.obdLog + '>' + c.obdGps, shift = c.obdGpsOff || 0, old = pairs.get(key);
  if (!car || !gps) return car;
  if (old && old.shift === shift && old.car === car && old.gps === gps) return old.log;
  const log = combine(car, gps, shift);
  pairs.set(key, { shift, car, gps, log });
  return log;
}
async function importLog(file, gps) {
  const text = await file.text(), log = gps ? parseGps(text) : parseLog(text), id = `${gps ? 'gps|' : ''}${file.name}|${file.size}`;   // the same file always gets the same id, so a loaded project finds it again
  log.name = file.name;
  const ways = await idb('kv', 'readonly', st => st.get('obdmap:' + id)).catch(() => {});
  logs.set(id, { ...log, ways });
  await idb('kv', 'readwrite', st => st.put(log, 'obd:' + id)).catch(() => toast('The log could not be saved in the browser: add it again after a reload.'));
  return id;
}

// ---------- which moment of the log belongs to the playhead ----------
function videoAt(c, t) {   // the video file playing at t (one that is already synced wins) -> {name, src: seconds into that file, asset}
  const v = [];
  for (const ti of drawOrder()) for (const o of state.clips) if (o.track === ti && !trackState[ti].hidden && o.text == null && !o.audioOnly && active(o, t) && assetOf(o) && assetOf(o).kind === 'video') v.push({ name: assetOf(o).name, src: srcTime(o, t), asset: assetOf(o) });
  return v.find(o => (c.obdSync || {})[o.name] != null) || v[0] || null;
}
function logTime(c, t) {   // seconds into the log, or null when the video here is not synced
  const sync = c.obdSync || {}, v = videoAt(c, t);
  if (v) return sync[v.name] != null ? sync[v.name] + v.src : null;
  return Object.keys(sync).length ? null : c.in + (t - c.start);   // no video at all: the log plays from the start of the clip
}
const sameLog = c => state.clips.filter(o => o.fxType === 'obd' && o.obdLog === c.obdLog);
function setSync(c, name, off) {   // pieces of a split gauge clip stay in step with each other
  for (const o of sameLog(c)) o.obdSync = { ...(o.obdSync || {}), [name]: +off.toFixed(2) };
}

// ---------- drawing ----------
const FONT = '"Segoe UI", -apple-system, "Helvetica Neue", Arial, sans-serif', A0 = Math.PI * 0.75, A1 = Math.PI * 2.25;
const WIDGETS = { speed: 'Speed', rpm: 'Engine speed (RPM)', gear: 'Gear', cool: 'Coolant temperature', fuel: 'Fuel rate', map: 'Route' };
const LAYOUTS = { hud: 'Full-screen HUD (glass cards)', dash: 'Map and instrument panel', race: 'Touring car', bar: 'Dashboard bar', speedo: 'Speedometer', numbers: 'Numbers only' };
const maxOf = (s, floor, step) => s.max || (s.max = Math.max(floor, Math.ceil(s.v.reduce((m, v) => Math.max(m, v), 0) / step) * step));
const has = (log, k) => !!(k === 'speed' ? log.speed : k === 'rpm' ? log.series[RPM] : k === 'gear' ? log.gear : k === 'cool' ? log.series[COOL] : k === 'fuel' ? log.series[FUEL] : log.route);

function readings(log, t) {
  const S = log.series, sp = S[log.speed], speed = valueAt(sp, t, 5), g = valueAt(log.gear, t, 2, false);
  return {
    speed: sp && { label: log.speed === 'Speed (GPS)' ? 'GPS SPEED' : 'SPEED', unit: 'km/h', v: speed, max: maxOf(sp, 120, 20) },
    rpm: S[RPM] && { label: 'RPM', unit: 'x1000', v: valueAt(S[RPM], t, 5), max: maxOf(S[RPM], 6000, 1000), k: 1000, dec: 1 },
    gear: log.gear && { label: log.gear.est ? 'GEAR (EST.)' : 'GEAR', unit: '', v: speed != null && speed < 3 ? null : g, max: 6 },
    cool: S[COOL] && { label: 'COOLANT', unit: '°C', v: valueAt(S[COOL], t, 120), max: 130, hot: 108 },   // slow reading: hold it 2 minutes, then show a dash
    fuel: S[FUEL] && { label: 'FUEL', unit: 'L/h', v: valueAt(S[FUEL], t, 5), max: maxOf(S[FUEL], 10, 5), dec: 1 },
  };
}
const show = r => (r.v == null ? '–' : (r.v / (r.k || 1)).toFixed(r.dec || 0));
function txt(s, x, y, size, color, weight = 600) { ctx.font = `${weight} ${size}px ${FONT}`; ctx.fillStyle = color; ctx.fillText(s, x, y); }
function arc(x, y, r, lw, u, color) { ctx.beginPath(); ctx.arc(x, y, r, A0, A0 + (A1 - A0) * Math.max(0.0001, Math.min(1, u))); ctx.lineWidth = lw; ctx.strokeStyle = color; ctx.lineCap = 'round'; ctx.stroke(); }
const tone = (r, acc) => (r.hot && r.v >= r.hot ? '#ff5a4f' : acc);
function dial(r, x, y, rad, acc, col) {
  arc(x, y, rad, rad * 0.13, 1, 'rgba(255,255,255,.16)');
  if (r.v != null) arc(x, y, rad, rad * 0.13, r.v / r.max, tone(r, acc));
  txt(show(r), x, y - rad * 0.02, rad * 0.62, col, 700);
  txt(r.unit, x, y + rad * 0.42, rad * 0.22, 'rgba(255,255,255,.7)');
  txt(r.label, x, y + rad * 0.9, rad * 0.2, 'rgba(255,255,255,.7)');
}
function route(log, t, x, y, s, acc) {   // centred at x,y in an s x s box
  const R = log.route, X = i => x + (R.x[i] - 0.5) * s, Y = i => y + (R.y[i] - 0.5) * s, n = R.t.length, now = Math.max(0, idx(R.t, t)), step = Math.max(1, Math.floor(n / 800));
  const line = (to, color, lw) => { ctx.beginPath(); ctx.moveTo(X(0), Y(0)); for (let i = step; i < to; i += step) ctx.lineTo(X(i), Y(i)); ctx.lineTo(X(to), Y(to)); ctx.lineWidth = lw; ctx.lineJoin = ctx.lineCap = 'round'; ctx.strokeStyle = color; ctx.stroke(); };
  line(n - 1, 'rgba(255,255,255,.3)', 3); line(now, acc, 4);
  ctx.beginPath(); ctx.arc(X(now), Y(now), 6, 0, 7); ctx.fillStyle = '#fff'; ctx.fill();
}
// panel colour and transparency: c.obdPanel, c.obdClear (0 = solid, 100 = no background). Only the background: the numbers stay solid.
const isFull = c => ['hud', 'dash', 'race'].includes(c.obdLayout);   // cards over the whole picture, each one can be dragged
const panelOf = c => (c.obdLayout === 'hud' ? { color: c.obdPanel || '#dce3ea', clear: c.obdClear ?? 22 } : c.obdLayout === 'dash' ? { color: c.obdPanel || '#15171b', clear: c.obdClear ?? 8 } : c.obdLayout === 'race' ? { color: c.obdPanel || '#0b0c10', clear: c.obdClear ?? 12 } : { color: c.obdPanel || '#0a0c10', clear: c.obdClear ?? 38 });
const rgba = (hex, a) => `rgba(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(',')},${a})`;
const panelFill = c => { const p = panelOf(c); return rgba(p.color, 1 - p.clear / 100); };
function panel(w, h, r, fill) { ctx.fillStyle = fill; ctx.beginPath(); ctx.roundRect(-w / 2, -h / 2, w, h, r); ctx.fill(); }

// ---------- full-screen HUD: cards fixed to the edges of the picture; a card without data in the log is left out ----------
const CARDS = { trip: 'Trip time and sectors', map: 'Route', status: 'Status labels', sensors: 'Sensor values', trace: 'Trace (last 12 s)', main: 'Speed, gear and RPM', g: 'G-force' };
const RACE = { tower: 'Timing tower', track: 'Route', race: 'Race dash', force: 'Acceleration and brake bars' };
const cardsOf = c => ({ dash: DASH, race: RACE }[c.obdLayout] || CARDS);
const DASH = { nav: 'Map', panel: 'Instrument panel' }, PARTS = { dials: 'Speed and RPM dials', gear: 'Gear', slope: 'Road slope', clock: 'Clock', elapsed: 'Elapsed time', dist: 'Distance', alt: 'Altitude', accel: 'Acceleration', state: 'State (braking, cruising…)' };
const MONO = '"Space Mono", "Cascadia Mono", Consolas, "SF Mono", monospace', SECTOR = ['S1', 'S2', 'S3'];
const find = (log, re) => { const k = Object.keys(log.series).find(p => re.test(p) && log.series[p].t.length > 1); return k && log.series[k]; };
const SENSORS = [['BOOST', /boost/i, 2, 10], ['ECT', /^engine coolant temp/i, 0, 120], ['OIL', /oil temp/i, 0, 120], ['BAT', /voltage/i, 1, 30], ['POWER', /engine power/i, 0, 5], ['FUEL', /instant fuel rate/i, 1, 5], ['ALT', /^altitude/i, 0, 10], ['AVG', /^average speed/i, 0, 10]];   // name, reading, decimals, seconds to hold
const sensorsOf = log => log.sensors || (log.sensors = SENSORS.map(([n, re, dec, hold]) => ({ n, s: find(log, re), dec, hold })).filter(x => x.s).slice(0, 4));
const tripFor = log => (log.trip === undefined ? (log.trip = tripOf(log)) : log.trip);
const lightPanel = c => (p => parseInt(p.slice(1, 3), 16) * 0.3 + parseInt(p.slice(3, 5), 16) * 0.59 + parseInt(p.slice(5, 7), 16) * 0.11 > 120)(panelOf(c).color);
const hudInk = c => c.obdText || (lightPanel(c) ? '#15181d' : '#f4f6f8'), hudA = c => c.obdA || (c.obdLayout === 'dash' ? (lightPanel(c) ? '#1c7ed6' : '#8fd3f5') : c.obdLayout === 'race' ? (lightPanel(c) ? '#c2570c' : '#ff9f1c') : lightPanel(c) ? '#0b7a6b' : '#2dd4bf'), hudB = c => c.obdB || ({ dash: '#e5483a', race: '#e10600' }[c.obdLayout] || '#e11d48');   // until a colour is chosen it fits the panel: dark on light, light on dark
const hasCard = (log, k) => (k === 'map' || k === 'track' ? !!log.route : k === 'sensors' ? sensorsOf(log).length > 0 : k === 'status' || k === 'panel' ? true : k === 'nav' ? !!navOf(log) : !!log.speed);
const mmss = (s, d = 0) => { const k = 10 ** d, n = Math.floor(Math.max(0, s) * k) / k; return `${String(Math.floor(n / 60)).padStart(2, '0')}:${(n % 60).toFixed(d).padStart(d ? 3 + d : 2, '0')}`; };

function drawCards(c, log, t, sc) {
  const vw = W / sc, vh = H / sc, M = 18, tall = vh > vw, ink = hudInk(c), dim = rgba(ink, 0.62), A = hudA(c), B = hudB(c), p = panelOf(c), a = 1 - p.clear / 100;
  const on = k => c['hud_' + k] !== false && hasCard(log, k), tr = tripFor(log), S = log.series;
  const tx = (s, x, y, size, color = ink, align = 'left', weight = 600, font = MONO) => { ctx.font = `${weight} ${size}px ${font}`; ctx.textAlign = align; ctx.fillStyle = color; ctx.fillText(s, x, y); return ctx.measureText(s).width; };
  const card = (x, y, w, h, r) => {
    ctx.beginPath(); ctx.roundRect(x, y, w, h, r);
    ctx.fillStyle = rgba(p.color, a); ctx.fill();
    const g = ctx.createLinearGradient(0, y, 0, y + h); g.addColorStop(0, `rgba(255,255,255,${0.28 * a})`); g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = `rgba(255,255,255,${0.55 * a})`; ctx.stroke();
  };
  const line = (pts, color, lw) => { ctx.beginPath(); pts.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]))); ctx.lineWidth = lw; ctx.lineJoin = ctx.lineCap = 'round'; ctx.strokeStyle = color; ctx.stroke(); };
  const bar = (x, y, w, h, color) => { ctx.beginPath(); ctx.roundRect(x, y, Math.max(h, w), h, h / 2); ctx.fillStyle = color; ctx.fill(); };
  const i = tr ? idx(tr.t, t) : -1, cuts = tr && tr.cuts, sec = cuts ? (t < cuts[1] ? 0 : t < cuts[2] ? 1 : 2) : 0, km = i >= 0 ? tr.km[i] : 0;
  const cards = [];
  const zoom = k => (c.hudSize || {})[k] || 1;   // each card's own size
  const place = (k, x, y, w, h) => {   // end with ctx.restore()
    const z = zoom(k), o = (c.hudPos || {})[k] || { x: 0, y: 0 }, side = (v, room) => Math.round(2 * v / Math.max(1, room)) / 2;   // 0, 0.5 or 1: a card grows away from the edge it sits at
    const hx = x + (w - w * z) * side(x, vw - w), hy = y + (h - h * z) * side(y, vh - h);
    w *= z; h *= z;
    const px = Math.max(0, Math.min(vw - w, hx + o.x * vw)), py = Math.max(0, Math.min(vh - h, hy + o.y * vh));   // always inside the picture
    cards.push({ k, x: px, y: py, w, h, hx, hy });
    ctx.save(); ctx.translate(px, py); ctx.scale(z, z); ctx.translate(-x, -y);
  };
  ({ dash: drawDash, race: drawRace }[c.obdLayout] || drawHud)({ c, log, t, vw, vh, M, tall, ink, dim, A, B, p, a, on, tr, S, tx, card, line, bar, i, cuts, sec, km, zoom, place });
  hudNow = { id: c.id, sc, vw, vh, cards };
  if (!exporting && state.sel === c.id) {   // the cards can be dragged: show their edges while the clip is selected
    ctx.lineWidth = 1.5; ctx.strokeStyle = '#19d3c5'; ctx.setLineDash([7, 5]);
    for (const k of cards) ctx.strokeRect(k.x - 3, k.y - 3, k.w + 6, k.h + 6);
    ctx.setLineDash([]);
  }
}
function drawHud({ c, log, t, vw, vh, M, tall, ink, dim, A, B, a, on, tr, S, tx, card, line, bar, i, cuts, sec, km, zoom, place }) {
  let y = M;
  if (on('trip')) {
    place('trip', M, y, 278, 80);
    card(M, y, 278, 80, 12);
    tx('TRIP', M + 16, y + 24, 12, dim); tx(mmss(Math.min(t, log.dur), 1), M + 58, y + 24, 25, ink, 'left', 700);
    ctx.beginPath(); ctx.roundRect(M + 180, y + 11, 84, 25, 12.5); ctx.fillStyle = lightPanel(c) ? `rgba(255,255,255,${0.75 * a})` : 'rgba(255,255,255,.14)'; ctx.fill();
    tx(km.toFixed(1) + ' km', M + 222, y + 24, 13, ink, 'center', 700);
    if (cuts) SECTOR.forEach((n, k) => {
      const x = M + 16 + k * 83, from = cuts[k], to = cuts[k + 1], u = Math.max(0, Math.min(1, (t - from) / Math.max(0.1, to - from)));
      bar(x, y + 45, 78, 5, rgba(ink, 0.18)); if (u > 0) bar(x, y + 45, 78 * u, 5, k === 1 ? B : A);
      tx(n + ' ' + (t >= to ? mmss(to - from) : t >= from ? mmss(t - from) : '--:--'), x, y + 64, 12, dim);
    });
    ctx.restore();
    y += 80 * zoom('trip') + 10;
  }
  if (on('map')) {
    place('map', M, y, 222, 104);
    card(M, y, 222, 104, 12);
    const R = log.route, n = R.t.length, step = Math.max(1, Math.floor(n / 400)), P = q => [M + 14 + R.x[q] * 78, y + 13 + R.y[q] * 78], parts = [[], [], []];
    for (let q = 0; q < n; q += step) { const k = cuts ? (R.t[q] < cuts[1] ? 0 : R.t[q] < cuts[2] ? 1 : 2) : 0; if (!parts[k].length && k && parts[k - 1].length) parts[k].push(parts[k - 1][parts[k - 1].length - 1]); parts[k].push(P(q)); }
    parts.forEach((q, k) => q.length > 1 && line(q, [A, B, ink][k], 3));
    const now = P(Math.max(0, idx(R.t, t))); ctx.beginPath(); ctx.arc(now[0], now[1], 5.5, 0, 7); ctx.fillStyle = B; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    tx('SECTOR ' + (sec + 1), M + 110, y + 28, 13, dim, 'left', 700);
    if (tr) { tx(`${km.toFixed(1)}/${tr.total.toFixed(1)} km`, M + 110, y + 53, 12.5); tx('MAX ' + Math.round(i >= 0 ? tr.top[i] : 0) + ' km/h', M + 110, y + 78, 12.5); }
    ctx.restore();
  }
  y = M;
  if (on('status')) {
    const sp = S[log.speed], hz = log.hz || (log.hz = (s => { const n = s ? s.t.length : 0, d = n > 1 ? s.t[n - 1] - s.t[0] : 0; return d ? Math.max(1, Math.round(n / d)) : 0; })(S[RPM] || sp));
    let x = vw - M;
    place('status', x - 284, y, 284, 26);
    for (const [s, w, dot] of [[clock(log.clock0 + t), 90], [`${log.speed === 'Vehicle speed' ? 'OBD-II' : 'GPS'} ${hz}Hz`, 116, A], ['REC', 62, '#fff']]) {
      x -= w;
      if (dot === '#fff') { ctx.beginPath(); ctx.roundRect(x, y, w, 26, 13); ctx.fillStyle = rgba(B, Math.max(0.85, a)); ctx.fill(); } else card(x, y, w, 26, 13);
      if (dot) { ctx.beginPath(); ctx.arc(x + 14, y + 13, 3.5, 0, 7); ctx.fillStyle = dot; ctx.fill(); }
      tx(s, x + (dot ? w / 2 + 7 : w / 2), y + 14, 12.5, dot === '#fff' ? '#fff' : ink, 'center', 700);
      x -= 8;
    }
    ctx.restore();
    y += 26 * zoom('status') + 9;
  }
  if (on('sensors')) {
    const L = sensorsOf(log), w = L.length * 76 + 16, x = vw - M - w;
    place('sensors', x, y, w, 60);
    card(x, y, w, 60, 12);
    L.forEach((q, k) => {
      const v = valueAt(q.s, t, q.hold), cx = x + 8 + 76 * k + 38, u = /℃|°C/.test(q.s.u) ? '°C' : q.s.u, hot = q.n === 'ECT' && v >= 108;
      tx(q.n, cx, y + 19, 11.5, dim, 'center'); tx(v == null ? '–' : (q.n === 'BOOST' && v > 0 ? '+' : '') + v.toFixed(q.dec) + (u.length > 4 ? '' : u), cx, y + 41, 15, v == null ? dim : hot ? B : k % 3 ? ink : A, 'center', 700);
    });
    ctx.restore();
  }
  const sp = valueAt(S[log.speed], t, 5), rpm = valueAt(S[RPM], t, 5), low = vh - M;
  if (on('trace')) {
    const tps = find(log, /throttle position|accelerator pedal/i), brk = find(log, /brake/i), two = tps ? [['TPS', tps, 100, '%', 1], ['BRK', brk, 100, '%', 1]] : [['SPD', S[log.speed], maxOf(S[log.speed], 120, 20), '', 1], ['RPM', S[RPM], S[RPM] && maxOf(S[RPM], 4000, 1000), 'K', 1000]];
    const w = 300, h = 116, x = M, y0 = low - h, gx = x + 14, gy = y0 + 36, gw = w - 28, gh = h - 50;
    place('trace', x, y0, w, h);
    card(x, y0, w, h, 12);
    tx(tps ? 'PEDAL TRACE' : S[RPM] ? 'SPEED / RPM' : 'SPEED TRACE', x + 14, y0 + 20, 12, ink, 'left', 700);
    ctx.beginPath(); ctx.roundRect(gx, gy, gw, gh, 6); ctx.fillStyle = rgba(ink, 0.08); ctx.fill();
    let rx = x + w - 14;
    two.map((q, k) => [q, k]).reverse().forEach(([[n, s, max, u, div], k]) => {
      if (!s) return;
      const v = valueAt(s, t, 5), col = k ? B : A, run = [];
      rx -= tx(`${n} ${v == null ? '–' : (v / div).toFixed(div > 1 ? 1 : 0) + u}`, rx, y0 + 20, 12, col, 'right', 700) + 12;
      const flush = () => { if (run.length > 1) line(run, col, 2.5); run.length = 0; };
      for (let j = 0; j <= 60; j++) { const vv = valueAt(s, t - 12 + j * 0.2, 5); if (vv == null) flush(); else run.push([gx + 6 + (gw - 12) * j / 60, gy + gh - 6 - (gh - 12) * Math.max(0, Math.min(1, vv / max))]); }
      flush();
    });
    ctx.restore();
  }
  if (on('main')) {
    const gear = log.gear, w = gear ? 310 : 236, h = 108, x = vw / 2 - w / 2, y0 = low - h - (tall ? h + 22 : 0), tx0 = gear ? x + 190 : x + w / 2;   // on a tall picture the speed sits above the two lower cards
    place('main', x, y0, w, h);
    card(x, y0, w, h, h / 2);
    if (gear) {
      const g = sp != null && sp < 3 ? null : valueAt(gear, t, 2, false);
      ctx.beginPath(); ctx.arc(x + 56, y0 + h / 2, 30, 0, 7); ctx.fillStyle = B; ctx.fill();
      tx(gear.est ? 'GEAR~' : 'GEAR', x + 56, y0 + h / 2 - 13, 11, '#fff', 'center', 700); tx(g == null ? '–' : g.toFixed(0), x + 56, y0 + h / 2 + 9, 24, '#fff', 'center', 700);
    }
    const s = sp == null ? '–' : String(Math.round(sp)), sy = y0 + (S[RPM] ? 46 : 57), sw = tx(s, tx0 - 10, sy, 56, ink, 'center', 800);
    tx('KPH', tx0 - 4 + sw / 2, sy + 16, 12, dim);
    if (S[RPM]) {
      const bx = gear ? x + 102 : x + 34, bw = w - (gear ? 102 : 34) - 70, max = maxOf(S[RPM], 6000, 1000), u = rpm == null ? 0 : Math.min(1, rpm / max);
      bar(bx, y0 + 83, bw, 7, rgba(ink, 0.2));
      if (u > 0) { const g = ctx.createLinearGradient(bx, 0, bx + bw, 0); g.addColorStop(0, A); g.addColorStop(0.45, '#f59e0b'); g.addColorStop(0.8, B); bar(bx, y0 + 83, bw * u, 7, g); }
      tx(rpm == null ? '–' : (rpm / 1000).toFixed(1) + 'K', bx + bw + 10, y0 + 87, 13, dim, 'left', 700);
    }
    ctx.restore();
  }
  if (on('g') && tr) {
    const w = 200, h = 86, x = vw - M - w, y0 = low - h, cx = x + 50, cy = y0 + h / 2, r = 28, v = valueAt(tr.g, t, 5), q = idx(tr.g.t, t);
    place('g', x, y0, w, h);
    card(x, y0, w, h, h / 2);
    ctx.lineWidth = 1.5; ctx.strokeStyle = rgba(ink, 0.35);
    for (const k of [r, r / 2]) { ctx.beginPath(); ctx.arc(cx, cy, k, 0, 7); ctx.stroke(); }
    line([[cx - r, cy], [cx + r, cy]], rgba(ink, 0.35), 1); line([[cx, cy - r], [cx, cy + r]], rgba(ink, 0.35), 1);
    if (v != null) { ctx.beginPath(); ctx.arc(cx, cy - r * Math.max(-1, Math.min(1, v / 0.5)), 5, 0, 7); ctx.fillStyle = B; ctx.fill(); }   // up = speeding up, down = braking; the ring is 0.5 g (logs have no sideways g)
    tx('G-FORCE', x + 92, y0 + 21, 11.5, dim, 'left', 700);
    const gw = tx(v == null ? '–' : Math.abs(v).toFixed(2), x + 92, y0 + 44, 23, ink, 'left', 700); tx('G', x + 96 + gw, y0 + 48, 12, dim);
    tx('PEAK ' + (q >= 0 ? tr.peak[q] : 0).toFixed(2), x + 92, y0 + 67, 11.5, dim);
    ctx.restore();
  }
}

// ---------- map and instrument panel ----------
const DIN = 'Bahnschrift, "DIN Alternate", "Segoe UI", -apple-system, Arial, sans-serif';
function roadsOf(log, nav) {   // streets in the map's metres: [width, points, left, top, right, bottom]
  if (!log.ways) return [];
  return log.roads || (log.roads = log.ways.map(({ w, p }) => {
    const q = [];
    for (let i = 0; i < p.length; i += 2) q.push(nav.xy(p[i], p[i + 1]));
    const x = q.map(v => v[0]), y = q.map(v => v[1]);
    return [w, q, Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
  }));
}
function drawDash({ c, log, t, vw, vh, M, ink, dim, A, B, p, a, on, tr, S, tx, line, km, place }) {
  const part = k => c['dash_' + k] !== false, say = (s, x, y, size, color = ink, align = 'left', weight = 600) => tx(s, x, y, size, color, align, weight, DIN), faint = rgba(ink, 0.16), none = '–';
  const sheet = (x, y, w, h) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, 14); ctx.fillStyle = rgba(p.color, a); ctx.fill(); ctx.lineWidth = 1; ctx.strokeStyle = rgba(ink, 0.22 * a); ctx.stroke(); };
  if (on('nav')) {   // north is up and the car stays in the middle
    const nav = navOf(log), at = placeAt(nav, t), w = 230, h = 262, x = M, y = M, mx = x + 8, my = y + 8, mw = w - 16, mh = 214, cx = mx + mw / 2, cy = my + mh / 2;
    const wide = c.obdMapW || 550, z = mw / wide, half = wide / 2 * 1.05, X = v => cx + (v - at.x) * z, Y = v => cy + (v - at.y) * z;
    place('nav', x, y, w, h); sheet(x, y, w, h);
    ctx.save(); ctx.beginPath(); ctx.roundRect(mx, my, mw, mh, 8); ctx.clip(); ctx.fillStyle = rgba(ink, 0.05); ctx.fill();
    const grid = wide > 800 ? 200 : 100;
    for (let g = Math.ceil((at.x - half) / grid) * grid; g < at.x + half; g += grid) line([[X(g), my], [X(g), my + mh]], rgba(ink, 0.06), 1);
    for (let g = Math.ceil((at.y - half) / grid) * grid; g < at.y + half; g += grid) line([[mx, Y(g)], [mx + mw, Y(g)]], rgba(ink, 0.06), 1);
    const near = roadsOf(log, nav).filter(r => r[2] < at.x + half && r[4] > at.x - half && r[3] < at.y + half && r[5] > at.y - half);
    ctx.lineJoin = ctx.lineCap = 'round';
    for (const [grow, color] of [[2, rgba(ink, 0.34)], [0, p.color]]) for (const k of [1, 2, 3]) {   // light edges with the panel colour inside
      ctx.beginPath();
      for (const r of near) if (r[0] === k) r[1].forEach((q, n) => (n ? ctx.lineTo(X(q[0]), Y(q[1])) : ctx.moveTo(X(q[0]), Y(q[1]))));
      ctx.lineWidth = k * 1.5 + grow; ctx.strokeStyle = color; ctx.stroke();
    }
    const me = [X(at.x), Y(at.y)], pts = q => q.map(d => [X(d[1]), Y(d[2])]);
    line([me, ...pts(nav.D.slice(at.j + 1))], rgba(ink, 0.2), 4); line([...pts(nav.D.slice(0, at.j + 1)), me], A, 4);
    const glow = ctx.createRadialGradient(...me, 2, ...me, 20); glow.addColorStop(0, rgba(B, 0.7)); glow.addColorStop(1, rgba(B, 0)); ctx.fillStyle = glow; ctx.fillRect(me[0] - 20, me[1] - 20, 40, 40);
    ctx.save(); ctx.translate(...me); ctx.rotate(at.deg * Math.PI / 180);
    ctx.beginPath(); ctx.moveTo(0, -11); ctx.lineTo(7, 8); ctx.lineTo(0, 4); ctx.lineTo(-7, 8); ctx.closePath(); ctx.fillStyle = B; ctx.fill(); ctx.lineWidth = 1.8; ctx.strokeStyle = '#fff'; ctx.stroke(); ctx.restore();
    ctx.beginPath(); ctx.arc(mx + mw - 18, my + 18, 11, 0, 7); ctx.fillStyle = rgba(ink, 0.16); ctx.fill(); say('N', mx + mw - 18, my + 19, 11, ink, 'center', 700);
    const m = [200, 100, 50, 20].find(v => v * z <= mw * 0.36), bx = mx + 9, by = my + mh - 13;
    line([[bx, by], [bx + m * z, by]], dim, 1.2); for (const q of [bx, bx + m * z]) line([[q, by - 4], [q, by + 4]], dim, 1.2); say(m + ' m', bx + 6 + m * z, by + 1, 10.5, dim);
    if (log.ways) say('© OpenStreetMap', mx + mw - 5, my + mh - 6, 7, dim, 'right', 400);
    ctx.restore();
    const fy = y + h - 19, deg = Math.round(at.deg) % 360;
    say('GPS', x + 11, fy, 10, dim); say(`${['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8]} ${deg}°`, x + 37, fy, 16); say((at.m / 1000).toFixed(2) + ' km', x + w - 11, fy, 16, ink, 'right');
    ctx.restore();
  }
  if (!on('panel')) return;
  const sp = valueAt(S[log.speed], t, 5), alt = find(log, /^altitude/i), height = valueAt(alt, t, 30), g = tr && valueAt(tr.g, t, 5), signed = (v, d) => (v < 0 ? '−' : v > 0 ? '+' : '') + Math.abs(v).toFixed(d);
  const dials = part('dials') ? [S[log.speed] && [sp, maxOf(S[log.speed], 120, 20), 20, 1, 'km/h'], S[RPM] && [valueAt(S[RPM], t, 5), maxOf(S[RPM], 6000, 1000) + 1000, 1000, 1000, 'rpm']].filter(Boolean) : [];
  const gear = part('gear') && log.gear, slope = part('slope') && alt && tr;
  const tiles = [   // part, whether the log has it, text, name
    ['clock', true, () => clock(log.clock0 + t), 'Clock'], ['elapsed', true, () => mmss(Math.min(t, log.dur)), 'Elapsed'],
    ['dist', tr, () => km.toFixed(2) + ' km', 'Distance'], ['alt', alt, () => (height == null ? none : Math.round(height) + ' m'), 'Altitude (GPS)'],
    ['accel', tr, () => (g == null ? none : signed(+g.toFixed(2), 2) + ' g'), S['Vehicle acceleration'] ? 'Acceleration' : 'Accel (from speed)'],
    ['state', tr, () => (sp == null || g == null ? none : sp < 2 ? 'Stopped' : g <= -0.08 ? 'Braking' : g <= -0.03 ? 'Slowing' : g >= 0.03 ? 'Speeding up' : 'Cruising'), 'State'],
  ].filter(q => q[1] && part(q[0]));
  const hD = dials.length ? 124 : 0, hG = gear || slope ? 66 : 0, w = 244, h = hD + hG + Math.ceil(tiles.length / 2) * 47 + 8;
  if (h === 8) return;
  const x = vw - M - w, y = vh - M - h, L = x + 12, R = x + w - 12;
  place('panel', x, y, w, h); sheet(x, y, w, h);
  dials.forEach(([v, max, step, div, unit], n) => {
    const cx = dials.length > 1 ? x + 65 + n * 114 : x + w / 2, cy = y + 64, r = 46, ang = u => A0 + (A1 - A0) * Math.max(0, Math.min(1, u)), rim = (u, d) => [cx + Math.cos(ang(u)) * d, cy + Math.sin(ang(u)) * d];
    const ring = (from, to, color, lw) => { ctx.beginPath(); ctx.arc(cx, cy, r, ang(from), ang(to)); ctx.lineWidth = lw; ctx.lineCap = 'butt'; ctx.strokeStyle = color; ctx.stroke(); };
    ring(0, 1, rgba(ink, 0.22), 1.5);
    if (unit === 'rpm') ring(1 - 500 / max, 1, B, 4);   // the top of the scale, not this engine's real limit (no log has it)
    if (v != null) ring(0, v / max, A, 4);
    const every = max / step > 10 ? 2 : 1;
    for (let q = 0; q <= max; q += step / 2) {
      const big = q % step === 0;
      line([rim(q / max, r - (big ? 8 : 5)), rim(q / max, r - 1)], rgba(ink, big ? 0.9 : 0.45), big ? 1.8 : 1);
      if (big && q / step % every === 0) say(String(q / div), ...rim(q / max, r - 16), 8.5, rgba(ink, 0.8), 'center');
    }
    if (v != null) line([[cx, cy], rim(v / max, r - 5)], B, 2);
    ctx.beginPath(); ctx.arc(cx, cy, 3.5, 0, 7); ctx.fillStyle = B; ctx.fill();
    say(v == null ? none : String(div > 1 ? Math.round(v / 10) * 10 : Math.round(v)), cx, cy + 33, 18, ink, 'center', 700); say(unit, cx, cy + 48, 9, dim, 'center');
  });
  let yy = y + hD + 4;
  if (hG) {
    if (hD) line([[L, yy], [R, yy]], faint, 1);
    if (gear) { const v = sp != null && sp < 3 ? null : valueAt(gear, t, 2, false); say(v == null ? none : v.toFixed(0), L, yy + 27, 38, B, 'left', 700); say(gear.est ? 'Gear (est.)' : 'Gear', L, yy + 54, 9, dim); }
    if (slope) {
      const v = slopeAt(alt, tr, t), pc = v == null ? null : Math.round(v * 100), path = q => { ctx.beginPath(); q.forEach((d, n) => (n ? ctx.lineTo(...d) : ctx.moveTo(...d))); ctx.closePath(); ctx.fill(); };
      ctx.save(); ctx.translate(gear ? x + 106 : x + 56, yy + 41); ctx.rotate(-(v || 0) * 2);   // tilted twice as much as the road, so a small slope can be seen
      line([[-40, 0], [40, 0]], rgba(ink, 0.6), 1.2); ctx.translate(0, -2);
      ctx.fillStyle = B; path([[-31, -5], [-31, -14], [-28, -17], [-20, -18], [-13, -27], [8, -27], [17, -18], [29, -16], [32, -12], [32, -5]]);
      ctx.fillStyle = p.color; path([[-15, -18], [-10, -24.5], [-3, -24.5], [-3, -18]]); path([[0, -18], [0, -24.5], [7, -24.5], [13, -18]]);
      for (const q of [-18, 19]) { ctx.beginPath(); ctx.arc(q, -5, 5.5, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); }
      ctx.restore();
      say(pc == null ? none : pc ? `${signed(pc, 0)}% ${pc > 0 ? 'up' : 'down'}` : 'Level', R, yy + 24, 14, ink, 'right'); say('Road slope (est.)', R, yy + 42, 9, dim, 'right');
    }
    yy += hG;
  }
  tiles.forEach(([, , v, name], n) => {
    const cx = L + (n % 2) * 116, cy = yy + Math.floor(n / 2) * 47;
    if (hD || hG || n > 1) line([[cx, cy], [cx + 104, cy]], faint, 1);
    say(v(), cx, cy + 18, 15); say(name, cx, cy + 35, 9, dim);
  });
  ctx.restore();
}

// ---------- touring car: timing tower, route, race dash with shift lights, acceleration and brake bars ----------
const LEDS = ['#22c55e', '#22c55e', '#22c55e', '#22c55e', '#facc15', '#facc15', '#facc15', '#facc15', '#ef4444', '#ef4444', '#ef4444', '#ef4444'], BEST = '#a21caf';
function drawRace({ c, log, t, vw, vh, M, tall, ink, dim, A, B, p, a, on, tr, S, tx, line, i, cuts, km, place }) {
  const say = (s, x, y, size, color = ink, align = 'left', weight = 700) => tx(s, x, y, size, color, align, 'italic ' + weight, DIN), none = '–', low = vh - M;
  const shape = (q, fill) => { ctx.beginPath(); q.forEach((d, n) => (n ? ctx.lineTo(...d) : ctx.moveTo(...d))); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); };
  const body = (x, y, w, h, k = 12) => { shape([[x + k, y], [x + w - k, y], [x + w, y + k], [x + w, y + h - k], [x + w - k, y + h], [x + k, y + h], [x, y + h - k], [x, y + k]], rgba(p.color, a)); ctx.lineWidth = 1.2; ctx.strokeStyle = rgba(ink, 0.28 * a); ctx.stroke(); };
  const tab = (x, y, w, h, fill) => shape([[x + 6, y], [x + w, y], [x + w - 6, y + h], [x, y + h]], fill);   // slanted label
  const sp = valueAt(S[log.speed], t, 5), rpm = valueAt(S[RPM], t, 5), top = tr && i >= 0 ? tr.top[i] : 0;
  if (on('tower')) {   // the drive split into 3 equal distances; purple = the fastest one so far
    const w = 226, h = 148, x = M, y = M, from = k => (k ? cuts[k] : Math.max(0, tr.t[0])), took = k => cuts[k + 1] - from(k), done = cuts ? [0, 1, 2].filter(k => t >= cuts[k + 1]) : [], best = done.length > 1 ? done.reduce((m, k) => (took(k) < took(m) ? k : m)) : -1;
    place('tower', x, y, w, h); body(x, y, w, h);
    tab(x + 10, y + 9, 82, 21, B); say('TIMING', x + 51, y + 20, 13, '#fff', 'center', 800); say(clock(log.clock0 + t), x + w - 12, y + 20, 15, ink, 'right');
    if (cuts) [0, 1, 2].forEach(k => {
      const yy = y + 38 + k * 25, now = t >= from(k) && t < cuts[k + 1], ended = t >= cuts[k + 1];
      shape([[x + 10, yy], [x + w - 10, yy], [x + w - 10, yy + 22], [x + 10, yy + 22]], now ? rgba(A, 0.28) : rgba(ink, 0.07));
      say('S' + (k + 1), x + 19, yy + 12, 14, now ? A : ink); say(ended || now ? Math.round(tr.total / 3 / Math.max(1, ended ? took(k) : Infinity) * 3600) || '' : '', x + 120, yy + 12, 12, dim, 'right'); if (ended) say('km/h', x + 124, yy + 12, 9, dim);
      if (k === best) tab(x + w - 74, yy + 2, 62, 18, BEST);
      say(ended ? mmss(took(k), 1) : now ? mmss(t - from(k), 1) : '--:--', x + w - 18, yy + 12, 14, k === best ? '#fff' : ended || now ? ink : dim, 'right');
    });
    say('TOTAL', x + 14, y + h - 16, 10, A); say(`${km.toFixed(1)} / ${tr.total.toFixed(1)} km`, x + 56, y + h - 16, 13); say(mmss(Math.min(t, log.dur)), x + w - 14, y + h - 16, 16, ink, 'right');
    ctx.restore();
  }
  if (on('track')) {
    const w = 190, h = 170, x = vw - M - w, y = M, R = log.route, n = R.t.length, step = Math.max(1, Math.floor(n / 500)), P = q => [x + 37 + R.x[q] * 116, y + 42 + R.y[q] * 116], now = Math.max(0, idx(R.t, t)), path = to => { const q = []; for (let k = 0; k < to; k += step) q.push(P(k)); q.push(P(to)); return q; };
    place('track', x, y, w, h); body(x, y, w, h);
    tab(x + 10, y + 9, 70, 21, B); say('ROUTE', x + 45, y + 20, 13, '#fff', 'center', 800);
    line(path(n - 1), rgba(ink, 0.9), 5); line(path(n - 1), rgba(p.color, 1), 2.4); line(path(now), A, 3.4);
    const s = P(0), m = P(now); shape([[s[0] - 4, s[1] - 4], [s[0] + 4, s[1] - 4], [s[0] + 4, s[1] + 4], [s[0] - 4, s[1] + 4]], ink);
    ctx.beginPath(); ctx.arc(...m, 6, 0, 7); ctx.fillStyle = B; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.restore();
  }
  if (on('race')) {
    const w = 480, h = 172, x = vw / 2 - w / 2, y = low - h, cx = x + w / 2, cy = y + 85, r = 50, rev = S[RPM], max = rev ? maxOf(rev, 6000, 1000) : maxOf(S[log.speed], 120, 20), v = rev ? rpm : sp, u = v == null ? 0 : Math.min(1, v / max), ang = q => A0 + (A1 - A0) * q;
    place('race', x, y, w, h); body(x, y, w, h, 18);
    if (rev) {   // shift lights: from half of the highest RPM in this log up to that RPM
      const peak = rev.peak || (rev.peak = rev.v.reduce((m, q) => Math.max(m, q), 0)), lit = rpm == null ? 0 : Math.round((rpm / peak - 0.5) * 2 * LEDS.length);
      LEDS.forEach((q, k) => { ctx.beginPath(); ctx.arc(cx + (k - 5.5) * 18, y + 15, 5, 0, 7); ctx.fillStyle = k < lit ? q : rgba(ink, 0.16); ctx.fill(); });
    }
    const ring = (f, to, color, lw, rad = r) => { ctx.beginPath(); ctx.arc(cx, cy, rad, ang(f), ang(to)); ctx.lineWidth = lw; ctx.lineCap = 'butt'; ctx.strokeStyle = color; ctx.stroke(); };
    ring(0, 1, rgba(ink, 0.2), 13); if (u > 0) ring(0, u, A, 13); if (rev) ring(0.9, 1, B, 2.5, r + 9);   // red = the top of the scale, not the engine's real limit
    for (let q = 0; q <= max; q += rev ? 1000 : 20) { const g = ang(q / max); line([[cx + Math.cos(g) * (r - 7), cy + Math.sin(g) * (r - 7)], [cx + Math.cos(g) * (r + 7), cy + Math.sin(g) * (r + 7)]], p.color, 2); }
    const kmh = sp == null ? none : String(Math.round(sp)), gear = log.gear && (sp != null && sp < 3 ? null : valueAt(log.gear, t, 2, false)), L = x + 22;
    if (rev && log.gear) { say(gear == null ? none : gear.toFixed(0), cx - 2, cy - 2, 54, ink, 'center', 800); say(log.gear.est ? 'GEAR (EST.)' : 'GEAR', cx, cy + 35, 8.5, A, 'center'); }
    else if (rev) { say(rpm == null ? none : (rpm / 1000).toFixed(1), cx - 2, cy - 2, 34, ink, 'center', 800); say('x1000 RPM', cx, cy + 35, 8.5, A, 'center'); }
    else { say(kmh, cx - 2, cy - 2, 42, ink, 'center', 800); say('KM/H', cx, cy + 35, 10, A, 'center'); }
    if (rev) { say('SPEED', L, y + 40, 11, A); const sw = say(kmh, L - 2, y + 72, 56, ink, 'left', 800); say('KM/H', L + sw + 6, y + 86, 11, dim); say('RPM', L, y + 114, 11, A); say(rpm == null ? none : String(Math.round(rpm / 10) * 10), L + 30, y + 113, 18); }
    else { const past = tr && i >= 0 ? t - tr.t[0] : 0; say('AVERAGE', L, y + 44, 11, A); const sw = say(past > 5 ? String(Math.round(km / past * 3600)) : none, L - 2, y + 74, 48, ink, 'left', 800); say('KM/H', L + sw + 6, y + 86, 11, dim); }
    sensorsOf(log).filter(q => rev || q.n !== 'AVG').forEach((q, k) => {   // without RPM the average is already on the left
      const sx = x + 322 + (k % 2) * 80, sy = y + 40 + Math.floor(k / 2) * 46, z = valueAt(q.s, t, q.hold), unit = /℃|°C/.test(q.s.u) ? '°C' : q.s.u, hot = q.n === 'ECT' && z >= 108;
      say({ ECT: 'WATER TMP', OIL: 'OIL TMP', BAT: 'BATTERY', AVG: 'AVERAGE' }[q.n] || q.n, sx, sy, 10, A); const zw = say(z == null ? none : z.toFixed(q.dec), sx, sy + 20, 22, z == null ? dim : hot ? B : ink); if (z != null) say(unit, sx + zw + 3, sy + 24, 9, dim);
    });
    shape([[x + 1, y + 134], [x + w - 1, y + 134], [x + w - 1, y + h - 18], [x + w - 18, y + h - 1], [x + 18, y + h - 1], [x + 1, y + h - 18]], rgba(ink, 0.1));
    [['RUNNING TIME', mmss(Math.min(t, log.dur), 1), L, 'left'], ['DISTANCE', km.toFixed(2) + ' km', cx, 'center'], ['TOP SPEED', Math.round(top) + ' km/h', x + w - 22, 'right']].forEach(([n, q, sx, at]) => { say(n, sx, y + 143, 9, A, at); say(q, sx, y + 158, 16, ink, at); });
    ctx.restore();
  }
  if (on('force') && tr) {   // pedals when the log has them, else how hard the car speeds up and brakes
    const thr = find(log, /throttle position|accelerator pedal/i), brk = find(log, /brake/i), g = valueAt(tr.g, t, 5), q = idx(tr.g.t, t), w = 132, h = 172, x = vw - M - w, y = low - h - (tall ? h + 12 : 0);   // on a tall picture it sits above the dash
    const bars = thr ? [['THR', valueAt(thr, t, 5), 100, '#22c55e'], ...(brk ? [['BRK', valueAt(brk, t, 5), 100, B]] : [])] : [['ACC', g == null ? null : Math.max(0, g), 0.5, '#22c55e'], ['BRK', g == null ? null : Math.max(0, -g), 0.5, B]];
    place('force', x, y, w, h); body(x, y, w, h);
    bars.forEach(([n, v, full, color], k) => {
      const bx = x + 14 + k * 27, by = y + 14, bh = h - 46, f = Math.max(0, Math.min(1, (v || 0) / full));
      shape([[bx, by], [bx + 19, by], [bx + 19, by + bh], [bx, by + bh]], rgba(ink, 0.14)); if (f > 0) shape([[bx, by + bh * (1 - f)], [bx + 19, by + bh * (1 - f)], [bx + 19, by + bh], [bx, by + bh]], color);
      for (let m = 1; m < 10; m++) line([[bx, by + bh * m / 10], [bx + 19, by + bh * m / 10]], p.color, 1.2);
      say(n, bx + 9.5, y + h - 17, 11, v == null ? dim : ink, 'center');
    });
    const gx = x + 74; say('G-FORCE', gx, y + 22, 10, A); say(g == null ? none : Math.abs(g).toFixed(2), gx, y + 44, 24, ink, 'left', 800); say('PEAK', gx, y + 72, 10, A); say((q >= 0 ? tr.peak[q] : 0).toFixed(2), gx, y + 90, 18); if (!thr) { say('FULL BAR', gx, y + 112, 8.5, dim); say('0.5 g', gx, y + 124, 10, dim); }
    ctx.restore();
  }
}

// ---------- drag a HUD card on the picture (runs before the app's own canvas dragging) ----------
let hudNow = null;   // the cards as last drawn
function cardAt(e) {
  const c = hudNow && state.clips.find(o => o.id === hudNow.id);
  if (!c || !isFull(c) || !active(c, state.t) || trackState[c.track].hidden) return null;
  const p = canvasPoint(e), x = p.x / hudNow.sc, y = p.y / hudNow.sc, k = hudNow.cards.findLast(q => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
  return k ? { c, k, x, y } : null;
}
canvas.addEventListener('pointermove', e => { if (!e.buttons && cardAt(e)) { canvas.style.cursor = 'move'; e.stopImmediatePropagation(); } }, true);
canvas.addEventListener('pointerdown', e => {
  const hit = e.button === 0 && cardAt(e);
  if (!hit) return;
  e.preventDefault(); e.stopImmediatePropagation();
  canvas.setPointerCapture(e.pointerId);
  const { c, k, x, y } = hit, { sc, vw, vh } = hudNow;
  if (state.sel !== c.id) { state.sel = c.id; renderTimeline(); renderInspector(); draw(); }
  let moved = false;
  const onMove = ev => {
    const p = canvasPoint(ev);
    let nx = p.x / sc - x, ny = p.y / sc - y;
    if (!moved) { if (Math.hypot(nx, ny) * sc < 3) return; moved = true; pushHistory(); }
    nx = Math.max(0, Math.min(vw - k.w, k.x + nx)); ny = Math.max(0, Math.min(vh - k.h, k.y + ny));
    if (!ev.altKey) {   // snap to the margins, the centre and the card's own place; Alt skips
      const snap = (v, to) => to.find(q => Math.abs(q - v) < 8) ?? v;
      nx = snap(nx, [k.hx, 18, (vw - k.w) / 2, vw - 18 - k.w]); ny = snap(ny, [k.hy, 18, (vh - k.h) / 2, vh - 18 - k.h]);
    }
    c.hudPos = { ...(c.hudPos || {}), [k.k]: { x: +((nx - k.hx) / vw).toFixed(4), y: +((ny - k.hy) / vh).toFixed(4) } };
    draw();
  };
  const onUp = () => {
    for (const [n, f] of [['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp]]) canvas.removeEventListener(n, f);
    if (moved) renderInspector();
  };
  for (const [n, f] of [['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp]]) canvas.addEventListener(n, f);
}, true);

function drawObd(c) {
  c = withKf(c, state.t);
  const log = dataOf(c), t = log && logTime(c, state.t), X = W * (c.x ?? 50) / 100, Y = H * (c.y ?? 82) / 100, sc = (c.size || 56) / 56 * Math.min(W / 1280, H / 720), acc = c.accent || '#19d3c5', col = c.color || '#ffffff';
  const layout = LAYOUTS[c.obdLayout] ? c.obdLayout : 'bar', hud = isFull(c), list = log ? Object.keys(WIDGETS).filter(k => c['obd_' + k] !== false && has(log, k)) : [];
  const wOf = k => (layout === 'numbers' ? 150 : k === 'gear' ? 120 : 180);
  let w = 0, h = 0;
  if (layout === 'speedo') w = h = 290; else { w = list.reduce((n, k) => n + wOf(k), 0) + 30; h = layout === 'numbers' ? 104 : 190; }
  const note = !log ? 'OBD2 log missing: select this clip and choose the log file' : t == null ? 'OBD2: this video is not synced to the log yet' : !hud && !list.length ? 'OBD2: no gauges chosen' : null;
  if (note) { if (exporting) return; w = 620; h = 60; }   // notes are for the editor only, never in the export
  if (hud && !note) {   // covers the whole picture, so it has no drag box: the clips under it stay clickable
    ctx.save(); ctx.globalAlpha = (c.opacity ?? 1) * fadeFactor(c, state.t); ctx.textBaseline = 'middle';
    const s = (c.size || 56) / 56 * (H > W ? W / 720 : Math.min(W / 1280, H / 720));
    ctx.scale(s, s); drawCards(c, log, t, s); ctx.restore();
    return;
  }
  boxes.set(c.id, { cx: X, cy: Y, w: w * sc, h: h * sc, rot: c.rot || 0 });
  ctx.save();
  ctx.globalAlpha = (c.opacity ?? 1) * fadeFactor(c, state.t);
  ctx.translate(X, Y); ctx.rotate((c.rot || 0) * Math.PI / 180); ctx.scale(sc, sc);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  if (note) { panel(w, h, 14, 'rgba(10,12,16,.62)'); txt(note, 0, 1, 22, '#ffd166'); ctx.restore(); return; }
  const R = readings(log, t);
  if (layout === 'speedo') {
    ctx.beginPath(); ctx.arc(0, 0, 145, 0, 7); ctx.fillStyle = panelFill(c); ctx.fill();
    const on = k => list.includes(k);
    if (on('rpm')) { arc(0, 0, 128, 10, 1, 'rgba(255,255,255,.16)'); if (R.rpm.v != null) arc(0, 0, 128, 10, R.rpm.v / R.rpm.max, '#ff9f43'); txt(show(R.rpm) + ' x1000 rpm', 0, 112, 15, '#ff9f43'); }
    if (on('speed')) { arc(0, 0, 106, 16, 1, 'rgba(255,255,255,.16)'); if (R.speed.v != null) arc(0, 0, 106, 16, R.speed.v / R.speed.max, acc); txt(show(R.speed), 0, -8, 84, col, 700); txt('km/h', 0, 44, 20, 'rgba(255,255,255,.7)'); }
    if (on('gear')) txt(R.gear.v == null ? '–' : show(R.gear), 0, 80, 34, col, 700);
  } else {
    panel(w, h, 22, panelFill(c));
    let x = -w / 2 + 15;
    for (const k of list) {
      const cw = wOf(k), cx = x + cw / 2, r = R[k];
      x += cw;
      if (k === 'map') route(log, t, cx, 0, Math.min(cw, h) - 34, acc);
      else if (layout === 'numbers') { txt(r.label, cx, -32, 15, 'rgba(255,255,255,.7)'); txt(show(r), cx, 4, 42, tone(r, col), 700); txt(r.unit, cx, 36, 15, 'rgba(255,255,255,.7)'); }
      else if (k === 'gear') { txt(show(r), cx, -6, 82, col, 700); txt(r.label, cx, 68, 15, 'rgba(255,255,255,.7)'); }
      else dial(r, cx, 4, 76, acc, col);
    }
  }
  ctx.restore();
}
const baseDraw = window.drawFxClip, baseInspector = window.fxInspector;
window.drawFxClip = c => (c.fxType === 'obd' ? drawObd(c) : baseDraw(c));

// ---------- inspector ----------
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const clock = s => [s / 3600 % 24, s / 60 % 60, s % 60].map(n => String(Math.floor(n)).padStart(2, '0')).join(':');
function syncInfo(c) {   // the part that follows the playhead
  const log = dataOf(c), t = log && active(c, state.t) ? logTime(c, state.t) : null;
  if (t == null) return 'Put the playhead on the video to see the log time here.';
  if (t < 0 || t > log.dur) return `The log does not cover this moment (${t < 0 ? 'it starts later' : 'it has ended'}).`;
  const sp = valueAt(log.series[log.speed], t, 5);
  return `At the playhead the log is at ${clock(log.clock0 + t)}${sp == null ? '' : `, ${Math.round(sp)} km/h`}.`;
}
const GAP = { clock: 'It is lined up with the car log by the clock.', zone: 'Its clock is in another time zone, so it was lined up by the nearest match: please check it.', start: 'Its times do not match the car log, so both start together: please check it.' };
const fitText = (car, gps) => (dayGap(car, gps) ? `Warning: these files are from different days (${dayGap(car, gps)}), so the map and the gauges may not belong together.` : GAP[gapOf(car, gps).by]);
// ---------- sync by watching the video: how much the picture moves, compared with the speed in the log ----------
let watching = null;   // text on the button while a video is being watched; '' = asked to stop
async function watchVideo(asset) {   // -> [second, movement] about 300 times over the whole file, or null when stopped
  const v = document.createElement('video'), seen = [];
  v.muted = true; v.preload = 'auto'; v.src = asset.url;
  try {
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('this browser cannot open the video')); });
    const g = Object.assign(document.createElement('canvas'), { width: STAB_W, height: STAB_H }).getContext('2d', { willReadFrequently: true }), end = asset.dur - 0.3, step = Math.max(0.5, end / 300);
    for (let t = 0; t < end; t += step) {
      if (!watching) return null;
      await seekTo(v, t); const a = stabGray(g, v);
      await seekTo(v, t + 0.2); const b = stabGray(g, v);
      let diff = 0, light = 0;
      for (let i = 0; i < a.length; i++) { diff += Math.abs(a[i] - b[i]); light += a[i]; }
      seen.push([t, diff / (light + a.length * 8)]);   // by brightness, so a dark road counts like a bright one
      if (watching) watching = `Stop (${Math.round(t / end * 100)} % done)`;
      const el = document.querySelector('[data-obd=watch]'); if (el && watching) el.textContent = watching;
    }
    return seen;
  } finally { v.removeAttribute('src'); v.load(); }
}
async function syncWithVideo(id, v) {
  watching = 'Stop (0 % done)'; renderInspector();
  let say = 'Stopped. Nothing was changed.';
  try {
    const seen = await watchVideo(v.asset), c = state.clips.find(o => o.id === id), log = c && dataOf(c);
    if (seen && log) {
      const m = matchMotion(seen, log);
      if (!m || m.r < 0.6 || m.r - m.next < 0.1) say = 'The movement in the video fits no single place in the log, so nothing was changed. This needs a few stops and starts in the video. Use "Car starts moving here" instead.';
      else {
        pushHistory(); setSync(c, v.name, m.d);
        say = m.r - m.next >= 0.2 ? `Synced: the video starts at ${clock(log.clock0 + m.d)} in the log.` : `Best match: the video starts at ${clock(log.clock0 + m.d)} in the log, but it is not certain. Please check it against the picture.`;
      }
    }
  } catch (e) { say = 'Could not sync with the video: ' + e.message; }
  watching = null; renderInspector(); draw(); toast(say);
}
window.fxInspector = c => {
  if (c.fxType !== 'obd') return baseInspector(c);
  const log = dataOf(c), car = logOf(c.obdLog), gps = logOf(c.obdGps), v = videoAt(c, state.t), off = v && (c.obdSync || {})[v.name];
  const rng = (f, label, min, max, step, d) => `<label>${label}</label><input type="range" min="${min}" max="${max}" step="${step}" data-f="${f}" value="${c[f] ?? d}">`;
  const hud = isFull(c), dash = c.obdLayout === 'dash', color = (f, label, d) => `<label>${label}</label><input type="color" data-f="${f}" value="${c[f] || d}">`, pn = panelOf(c);
  const num = (f, label) => `<label>${label}</label><input type="number" step="0.01" data-f="${f}" value="${(+c[f]).toFixed(2)}">`;
  return `<h3>OBD2 gauges</h3><p class="muted">${log ? `${car.gps ? 'GPS track' : 'Log'}: ${esc(log.name)} (${clock(log.clock0)}, ${(log.dur / 60).toFixed(1)} min)` : 'The log file is not in this browser. Choose it again.'}</p>${log && lacksOf(log) ? `<p class="muted">${lacksOf(log)}</p>` : ''}`
    + `<div class="row" style="justify-content:flex-start"><button type="button" data-obd="log">${!log ? 'Choose the log file…' : car.gps ? 'Add a car log (CSV)…' : 'Use another log…'}</button><button type="button" data-obd="gps">${c.obdGps || (car && car.gps) ? 'Use another GPS file…' : 'Add a GPS file…'}</button>${c.obdGps ? '<button type="button" data-obd="nogps">Remove GPS</button>' : ''}</div>`
    + (c.obdGps ? `<p class="muted">${gps ? `GPS track: ${esc(gps.name)}. ${car ? fitText(car, gps) : ''}` : 'The GPS file is not in this browser. Choose it again.'}</p>${car && gps ? '<div class="row" style="justify-content:flex-start"><button type="button" data-obd="match" title="Compares the speed in both files and moves the GPS track to where they fit">Sync GPS with OBD2</button></div>' : ''}<label>Move the GPS track by hand (s, minus = earlier)</label><input type="number" step="0.1" data-f="obdGpsOff" value="${c.obdGpsOff || 0}">` : '')
    + `<label>Layout</label><select data-f="obdLayout">${Object.entries(LAYOUTS).map(([k, n]) => `<option value="${k}" ${(c.obdLayout || 'bar') === k ? 'selected' : ''}>${n}</option>`).join('')}</select>`
    + (log && hud ? Object.entries(cardsOf(c)).map(([k, n]) => `<label${hasCard(log, k) ? '' : ' class="muted"'}><input type="checkbox" data-f="hud_${k}" ${!hasCard(log, k) ? 'disabled' : c['hud_' + k] !== false ? 'checked' : ''}> ${n}${hasCard(log, k) ? '' : k === 'nav' && log.route ? ' (choose the log file again to get it)' : ' (not in this log)'}</label>${hasCard(log, k) ? `<input type="range" min="50" max="250" step="5" data-obdsize="${k}" value="${Math.round(((c.hudSize || {})[k] || 1) * 100)}" title="Size of this card" aria-label="${n}: size">` : ''}`).join('') : log ? Object.entries(WIDGETS).map(([k, n]) => `<label${has(log, k) ? '' : ' class="muted"'}><input type="checkbox" data-f="obd_${k}" ${!has(log, k) ? 'disabled' : c['obd_' + k] !== false ? 'checked' : ''}> ${n}${has(log, k) ? '' : ' (not in this log)'}</label>`).join('') : '')
    + (log && dash ? `<h3>On the instrument panel</h3>${Object.entries(PARTS).map(([k, n]) => `<label><input type="checkbox" data-f="dash_${k}" ${c['dash_' + k] !== false ? 'checked' : ''}> ${n}</label>`).join('')}` : '')
    + (log && dash && navOf(log) ? `<h3>Map</h3>${rng('obdMapW', 'Area shown (metres across)', 200, 1200, 50, 550)}<div class="row" style="justify-content:flex-start"><button type="button" data-obd="ways">${log.ways ? 'Load the streets again' : 'Load streets (online)'}</button></div><p class="muted">${log.ways ? 'Streets © OpenStreetMap contributors, saved in this browser.' : 'Without streets the map shows only your route. Loading them sends your route once to overpass-api.de, a public OpenStreetMap service.'}</p>` : '')
    + (hud ? `<p class="muted">Drag a card on the picture to move it. It snaps to the edges and the centre; hold Alt to place it freely. The slider under each card sets its size.</p><div class="row" style="justify-content:flex-start"><button type="button" data-obd="reset" ${c.hudPos || c.hudSize ? '' : 'disabled'}>Reset positions and sizes</button></div>` : '')
    + `<h3>Sync with the video</h3>`
    + (v ? `<p class="muted">${esc(v.name)}: ${off == null ? 'not synced yet' : 'synced'}. The gauges follow this file, so you can cut, move or speed up the video afterwards.</p>`
      + (log && log.speed ? `<div class="row" style="justify-content:flex-start"><button type="button" data-obd="watch" title="Compares the movement in the picture with the speed in the log. Best with a video of 10 minutes or more that has some stops">${watching || 'Sync with video'}</button></div>` : '')
      + `<label>Log time when this video file starts (s)</label><input type="number" step="0.1" id="obd-off" data-name="${esc(v.name)}" value="${off == null ? '' : off.toFixed(2)}">`
      + (log && pullAways(log.series[log.speed]).length ? `<p class="muted">By hand: stop the playhead on the frame where the car starts to move, then press:</p><div class="row" style="justify-content:flex-start"><button type="button" data-obd="move">Car starts moving here</button><button type="button" data-obd="prev" title="Use the earlier time the car pulled away">◀ Earlier start</button><button type="button" data-obd="next" title="Use the later time the car pulled away">Later start ▶</button></div>` : '')
      : '<p class="muted">No video at the playhead. Move the playhead onto the video to sync it.</p>')
    + `<p class="muted" id="obd-now">${syncInfo(c)}</p>`
    + `<h3>Look</h3>` + num('start', 'Start (s)') + num('dur', 'Duration (s)') + (hud ? rng('size', 'Size of all cards', 30, 90, 1, 56) : rng('x', 'Position X (%)', 0, 100, 1, 50) + rng('y', 'Position Y (%)', 0, 100, 1, 82) + rng('size', 'Size', 8, 300, 1, 56))
    + `<label>Panel transparency (%)</label><input type="range" min="0" max="100" step="1" data-f="obdClear" value="${pn.clear}">` + rng('opacity', 'Opacity of everything', 0, 1, 0.01, 1) + color('obdPanel', 'Panel colour', pn.color)
    + (hud ? color('obdText', 'Text colour', hudInk(c)) + color('obdA', dash ? 'Colour 1 (driven route, dials)' : c.obdLayout === 'race' ? 'Colour 1 (labels, RPM ring, driven route)' : 'Colour 1 (sectors, trace)', hudA(c)) + color('obdB', dash ? 'Colour 2 (arrow, needles, gear, car)' : c.obdLayout === 'race' ? 'Colour 2 (titles, brake, position)' : 'Colour 2 (gear, REC, dots)', hudB(c)) : color('accent', 'Gauge colour', '#19d3c5') + color('color', 'Number colour', '#ffffff'))
    + rng('fadeIn', 'Fade in (s)', 0, 5, 0.1, 0) + rng('fadeOut', 'Fade out (s)', 0, 5, 0.1, 0);
};
const sel = () => { const c = selClip(); return c && c.fxType === 'obd' ? c : null; };
let shownVideo = null;
const baseKf = window.kfSync;   // runs after every redraw: keep the sync lines in step with the playhead
window.kfSync = () => {
  baseKf();
  const el = document.getElementById('obd-now'), c = sel();
  if (!el || !c) return;
  el.textContent = syncInfo(c);
  const v = videoAt(c, state.t), name = v && v.name, box = document.getElementById('obd-off');
  if (!state.playing && (box ? box.dataset.name : null) !== name && shownVideo !== name) { shownVideo = name; renderInspector(); }
  if (shownVideo !== name) shownVideo = null;
};
$('#inspector').addEventListener('input', e => {
  const c = sel(), v = parseFloat(e.target.value);
  if (e.target.id !== 'obd-off' || !c || isNaN(v)) return;
  setSync(c, e.target.dataset.name, v); draw();
});
$('#inspector').addEventListener('input', e => {
  const c = sel(), k = e.target.dataset.obdsize;
  if (!c || !k) return;
  c.hudSize = { ...(c.hudSize || {}), [k]: e.target.value / 100 };
  const b = $('#inspector').querySelector('[data-obd=reset]'); if (b) b.disabled = false;
  draw();
});
$('#inspector').addEventListener('change', e => { if (sel() && ['obdLayout', 'obdPanel'].includes(e.target.dataset.f)) renderInspector(); });   // each layout has its own options
$('#inspector').addEventListener('click', e => {
  const b = e.target.closest('[data-obd]'), c = sel();
  if (!b || !c) return;
  if (b.dataset.obd === 'log' || b.dataset.obd === 'gps') { pick(b.dataset.obd === 'gps', c.id); return; }
  if (b.dataset.obd === 'nogps') { pushHistory(); for (const o of sameLog(c)) { delete o.obdGps; delete o.obdGpsOff; } renderInspector(); draw(); return; }
  if (b.dataset.obd === 'watch') {
    const v = videoAt(c, state.t);
    if (watching) watching = ''; else if (v && watching === null) syncWithVideo(c.id, v);
    return;
  }
  if (b.dataset.obd === 'match') {
    const car = logOf(c.obdLog), gps = logOf(c.obdGps), m = matchSpeed(car, gps);
    if (!m || m.r < 0.9) return toast('The speeds in the two files do not match, so nothing was moved. Check that both are from the same drive, or move the GPS track by hand.');
    pushHistory();
    for (const o of sameLog(c)) o.obdGpsOff = +(m.d - gapOf(car, gps).d).toFixed(1);
    renderInspector(); draw(); toast(`GPS and OBD2 are in sync (${Math.round(m.r * 100)} % match): the GPS track was moved by ${c.obdGpsOff} s from its clock time.`);
    return;
  }
  if (b.dataset.obd === 'ways') { loadWays(c, b); return; }
  if (b.dataset.obd === 'reset') { pushHistory(); delete c.hudPos; delete c.hudSize; renderInspector(); draw(); return; }
  const log = dataOf(c), v = videoAt(c, state.t);
  if (!log || !v) return;
  const now = ((c.obdSync || {})[v.name] || 0) + v.src, all = pullAways(log.series[log.speed]), near = all.reduce((a, x) => (Math.abs(x - now) < Math.abs(a - now) ? x : a));
  const k = b.dataset.obd, to = k === 'move' ? near : k === 'prev' ? all.filter(x => x < now - 0.5).pop() : all.find(x => x > now + 0.5);
  if (to == null) return toast(`There is no ${k === 'prev' ? 'earlier' : 'later'} start in this log.`);
  setSync(c, v.name, to - v.src);
  renderInspector(); draw();
  toast(`Synced: the car pulls away at ${clock(log.clock0 + to)} in the log.`);
});

// ---------- streets for the map (only when the user presses the button) ----------
async function loadWays(c, button) {
  const id = c.obdGps || c.obdLog, log = logOf(id), nav = log && navOf(log);
  if (!nav) return;
  const last = nav.D[nav.D.length - 1], step = Math.max(100, last[3] / 300), line = [];   // at most about 300 points of the route
  for (const q of nav.D) if (!line.length || q === last || q[3] - line[line.length - 1][3] >= step) line.push(q);
  const pos = line.map(q => { const i = idx(log.route.t, q[0]); return log.route.la[i].toFixed(5) + ',' + log.route.lo[i].toFixed(5); }).join(',');
  button.disabled = true; button.textContent = 'Loading streets…';
  try {
    const res = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: new URLSearchParams({ data: `[out:json][timeout:60];way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street)(_link)?$"](around:800,${pos});out tags geom;` }) });
    if (!res.ok) throw new Error(res.status === 429 || res.status === 504 ? 'the map service is busy, try again in a minute' : 'the map service answered ' + res.status);
    const ways = (await res.json()).elements.filter(e => e.geometry).map(e => ({ w: /^(motorway|trunk|primary)$/.test(e.tags.highway) ? 3 : /^(secondary|tertiary)$/.test(e.tags.highway) ? 2 : 1, p: Float64Array.from(e.geometry.flatMap(g => [g.lat, g.lon])) }));
    if (!ways.length) throw new Error('the map has no streets here');
    logs.set(id, { ...log, ways, roads: undefined });   // a new object, so a log combined with it is put together again
    await idb('kv', 'readwrite', st => st.put(ways, 'obdmap:' + id)).catch(() => toast('The streets could not be saved in the browser: load them again after a reload.'));
    toast(`${ways.length} streets added to the map.`);
  } catch (e) { alert('Could not load the streets: ' + e.message); }
  renderInspector(); draw();
}

// ---------- add ----------
let target = null, wantGps = false;   // the clip that gets the chosen file (null: the Add menu), and whether a GPS file was asked for
const GPS_FILE = /\.(gpx|kml|tcx|nmea|nma)$/i;
const file = document.createElement('input');
file.type = 'file'; file.hidden = true; file.id = 'file-obd';
document.body.append(file);
function pick(gps, id) { wantGps = gps; target = id; file.accept = gps ? '.gpx,.kml,.tcx,.nmea,.nma,.csv,.txt' : '.csv,.txt,text/csv'; file.click(); }
$('#btn-obd').onclick = () => pick(false, null);
$('#btn-gps').onclick = () => pick(true, null);
file.onchange = () => { const f = file.files[0]; file.value = ''; if (f) addLog(f, wantGps, target); };
addEventListener('drop', e => {   // a log dropped on the timeline or the media list
  const f = [...e.dataTransfer.files].find(q => GPS_FILE.test(q.name) || /\.csv$/i.test(q.name)), on = f && e.target.closest && e.target.closest('.lane, #bin');
  if (!on) return;
  e.preventDefault(); e.stopImmediatePropagation(); on.classList.remove('over', 'drop');
  addLog(f, GPS_FILE.test(f.name), null);
}, true);
async function addLog(f, gps, clipId) {
  let id;
  try { id = await importLog(f, gps); } catch (e) { alert(`Could not read ${f.name}: ${e.message}`); return; }
  const all = state.clips.filter(c => c.fxType === 'obd'), here = all.find(c => c.id === (clipId ?? state.sel)) || all.find(c => active(c, state.t)), base = here && logOf(here.obdLog), old = clipId != null && here;
  pushHistory();
  if (gps && base && !base.gps) {   // a GPS file for gauges that already have a car log
    for (const c of sameLog(here)) { c.obdGps = id; c.obdGpsOff = 0; }
    afterEdit(); toast('GPS track added to the gauges. ' + fitText(base, logOf(id)));
  } else if (!gps && base && base.gps) {   // a car log for a GPS track: the track stays, and the sync moves to the car log's time
    const { d } = gapOf(logOf(id), base);
    for (const c of sameLog(here)) { c.obdGps = c.obdLog; c.obdGpsOff = 0; c.obdLog = id; c.obdSync = Object.fromEntries(Object.entries(c.obdSync || {}).map(([k, v]) => [k, +(v + d).toFixed(2)])); }
    afterEdit(); toast('Car log added to the GPS track. ' + fitText(logOf(id), logOf(here.obdGps)));
  } else if (old) {
    const relink = !base || old.obdLog === id;
    for (const c of sameLog(old)) { c.obdLog = id; if (!relink) { c.obdSync = {}; delete c.obdGps; delete c.obdGpsOff; } }   // another drive needs its own sync; a lost log that is found again keeps it
    const v = videoAt(old, state.t);
    if (!relink && v) setSync(old, v.name, 0);
    afterEdit(); toast(relink ? 'Log loaded.' : 'Log changed. Now sync it with the video in the Inspector.');
  } else {
    let track = TRACKS.findIndex((t, k) => t.kind === 'text' && t.name === 'OBD2' && LANE_ORDER.includes(k));
    if (track < 0) { const keep = activeTrack.text; addLayer('text'); track = TRACKS.length - 1; TRACKS[track].name = 'OBD2'; activeTrack.text = keep; buildLabels(); }   // captions keep going on the text layer
    const start = laneEnd(track), dur = Math.max(totalDur() - start, 0) || logs.get(id).dur;
    const c = { ...newTextClip('', start, Math.max(1, dur)), track, fxType: 'obd', label: gps ? 'GPS track' : 'OBD2 gauges', obdLog: id, obdLayout: gps ? 'dash' : 'bar', obdSync: {}, x: 50, y: 82, accent: '#19d3c5' };
    state.clips.push(c); state.sel = c.id;
    const v = videoAt(c, active(c, state.t) ? state.t : start);
    if (v) setSync(c, v.name, 0);
    afterEdit(); toast(gps ? 'GPS track added. Now sync it with the video in the Inspector.' : 'OBD2 gauges added. Now sync them with the video in the Inspector.');
  }
}
draw();   // a restored project may already hold gauges
})();
