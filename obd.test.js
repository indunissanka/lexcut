'use strict';
// node obd.test.js
const assert = require('assert'), { parseLog, parseGps, gapOf, combine, navOf, placeAt, slopeAt, dayGap, matchSpeed, matchMotion, valueAt, pullAways, tripOf, lacksOf } = require('./obd.js');
// one row per reading, with positions and a repeated row
const a = parseLog('"SECONDS";"PID";"VALUE";"UNITS";"LATITUDE";"LONGTITUDE";\n"100";"Speed (GPS)";"0";"km/h";"6.1";"80.1";\n"101";"Speed (GPS)";"0";"km/h";"6.1";"80.1";\n"102";"Speed (GPS)";"10";"km/h";"6.2";"80.1";\n"102";"Engine coolant temperature";"50";"℃";"6.2";"80.1";\n');
assert.equal(a.speed, 'Speed (GPS)'); assert.equal(a.clock0, 100); assert.equal(a.dur, 2); assert.equal(a.route.t.length, 2);
assert.equal(valueAt(a.series['Speed (GPS)'], 1.5, 5), 5);                          // between two readings
assert.equal(valueAt(a.series['Engine coolant temperature'], 60, 120), 50);          // held
assert.equal(valueAt(a.series['Engine coolant temperature'], 200, 120), null);       // too old: no false value
assert.equal(valueAt(a.series['Engine coolant temperature'], 1, 120), null);         // before the first reading
assert.deepEqual(pullAways(a.series['Speed (GPS)']), [1]);
// a time column plus one column per reading, past midnight, with two clear gears (10 and 20 km/h per 1000 rpm)
let w = 'time,"Engine RPM (rpm)","Vehicle speed (km/h)",\n';
for (let i = 0; i < 80; i++) { const s = 86380 + i, d = s % 86400, g = i < 40 ? 10 : 20; w += `${String(Math.floor(d / 3600)).padStart(2, '0')}:${String(Math.floor(d / 60) % 60).padStart(2, '0')}:${String(d % 60).padStart(2, '0')}.000,2000,${2 * g},\n`; }
const b = parseLog(w);
assert.equal(b.dur, 79); assert.equal(b.route, null); assert.equal(b.gear.est, true);
assert.equal(valueAt(b.gear, 10, 2, false), 1); assert.equal(valueAt(b.gear, 70, 2, false), 2);
const tr = tripOf(parseLog('time,"Vehicle speed (km/h)"\n' + Array.from({ length: 301 }, (_, i) => `00:0${Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}.0,36`).join('\n')));   // 5 min at 36 km/h = 3 km
assert.ok(Math.abs(tr.total - 3) < 0.01); assert.ok(Math.abs(tr.cuts[1] - 100) <= 1 && Math.abs(tr.cuts[2] - 200) <= 1); assert.equal(tr.top[300], 36); assert.equal(tr.peak[300], 0);
assert.equal(lacksOf(a), 'Not recorded in this log: RPM, gear, fuel rate.'); assert.ok(!/speed|RPM/.test(lacksOf(b)));
assert.throws(() => parseLog('a,b\n1,2\n'), /time column/);
// GPS files: 100 s due east at 10 m/s (36 km/h), climbing 2 %, one point every 5 s
const T0 = Date.UTC(2026, 11, 8, 0, 35, 0), LAT = 10, dLon = 10 / (111320 * Math.cos(LAT * Math.PI / 180)), pt = Array.from({ length: 21 }, (_, i) => ({ t: new Date(T0 + i * 5000), lo: 20 + dLon * i * 5, e: 50 + i }));
const files = {
  gpx: `<gpx><trk><trkseg>${pt.map(p => `<trkpt lon='${p.lo}' lat="${LAT}"><ele>${p.e}</ele><time>${p.t.toISOString()}</time></trkpt>`).join('\n')}</trkseg></trk></gpx>`,
  kml: `<kml xmlns:gx="x"><gx:Track>${pt.map(p => `<when>${p.t.toISOString()}</when>`).join('')}${pt.map(p => `<gx:coord>${p.lo} ${LAT} ${p.e}</gx:coord>`).join('')}</gx:Track></kml>`,
  tcx: pt.map(p => `<Trackpoint><Time>${p.t.toISOString()}</Time><Position><LatitudeDegrees>${LAT}</LatitudeDegrees><LongitudeDegrees>${p.lo}</LongitudeDegrees></Position><AltitudeMeters>${p.e}</AltitudeMeters></Trackpoint>`).join(''),
  nmea: pt.map(p => { const h = p.t.toISOString().slice(11, 19).replace(/:/g, '') + '.00', lo = `0${Math.floor(p.lo)}${((p.lo % 1) * 60).toFixed(6).padStart(9, '0')}`; return `$GPGGA,${h},1000.0000,N,${lo},E,1,08,0.9,${p.e},M,,M,,*47\r\n$GPRMC,${h},A,1000.0000,N,${lo},E,19.438,090.0,081226,,*00`; }).join('\r\n'),
  csv: 'time,latitude,longitude,altitude\n' + pt.map(p => `${p.t.toISOString()},${LAT},${p.lo},${p.e}`).join('\n'),
};
for (const [n, text] of Object.entries(files)) {
  const g = parseGps(text), d = new Date(T0), nav = navOf(g), at = placeAt(nav, 52);
  assert.equal(g.dur, 100, n); assert.equal(g.clock0, d.getHours() * 3600 + d.getMinutes() * 60, n);   // local time, like the car log
  assert.ok(Math.abs(valueAt(g.series['Speed (GPS)'], 50, 5) - 36) < 0.2, n); assert.ok(Math.abs(at.deg - 90) < 0.1 && Math.abs(at.x - 520) < 1, n);
  assert.ok(Math.abs(slopeAt(g.series['Altitude (GPS)'], tripOf(g), 50) - 0.02) < 0.002, n);
}
assert.throws(() => parseGps('<gpx><trkpt lat="1" lon="2"/><trkpt lat="1" lon="3"/></gpx>'), /no times/);
assert.throws(() => parseGps('<gpx></gpx>'), /no GPS track/); assert.throws(() => parseGps('a,b\n1,2'), /latitude/);
// a car log without a route + a GPS file: lined up by the clock, by the time zone, or by the start
const gp = parseGps(files.gpx), car = { ...b, clock0: gp.clock0 - 20 };
assert.deepEqual(gapOf(car, gp), { d: 20, by: 'clock' }); assert.deepEqual(gapOf({ ...car, clock0: (car.clock0 + 5.5 * 3600) % 86400 }, gp), { d: 20, by: 'zone' }); assert.equal(gapOf({ ...car, clock0: gp.clock0 - 450 }, gp).by, 'start');
assert.equal(dayGap({ name: '2026-12-07 08-36-11.csv' }, { day: '2026-12-08' }), '2026-12-07 and 2026-12-08'); assert.equal(dayGap({ name: 'x.csv' }, gp), '');
const both = combine(car, gp, 3);
assert.equal(both.speed, 'Vehicle speed'); assert.equal(both.route.t[0], 23); assert.equal(both.gear, car.gear); assert.equal(car.route, null);
// the same drive in both files, the GPS file 37.4 s later: found from the speed curves
const wave = t => 40 + 25 * Math.sin(t / 17) + 12 * Math.sin(t / 5.3), logOfWave = (key, at, dur) => ({ dur, clock0: 0, speed: key, series: { [key]: { t: Float32Array.from({ length: dur + 1 }, (_, i) => i), v: Float32Array.from({ length: dur + 1 }, (_, i) => wave(i + at)) } } });
const hit = matchSpeed(logOfWave('Vehicle speed', 0, 400), logOfWave('Speed (GPS)', 37.4, 300));
assert.ok(Math.abs(hit.d - 37.4) < 0.15 && hit.r > 0.99); assert.equal(matchSpeed({ ...b, speed: null }, gp), null);
// a video that starts 80 s into a drive with stops at uneven times, seen as picture movement
const stops = t => (Math.sin(t * t / 9000 + t / 20) < -0.3 ? 0 : 45), drive = { dur: 900, speed: 'Vehicle speed', series: { 'Vehicle speed': { t: Float32Array.from({ length: 901 }, (_, i) => i), v: Float32Array.from({ length: 901 }, (_, i) => stops(i)) } } };
const film = matchMotion(Array.from({ length: 300 }, (_, i) => [i * 2, stops(i * 2 + 80) ? 0.1 + 0.03 * Math.sin(i * 7) : 0.01]), drive);
assert.ok(Math.abs(film.d - 80) < 1.1 && film.r > 0.8 && film.r - film.next > 0.2, JSON.stringify(film)); assert.ok(!(matchMotion(Array.from({ length: 300 }, (_, i) => [i * 2, 0.01]), drive)?.r >= 0.6));   // a still picture fits nowhere
for (const f of process.argv.slice(2)) { const l = parseLog(require('fs').readFileSync(f, 'utf8')); console.log(f, { min: +(l.dur / 60).toFixed(1), speed: l.speed, gears: l.gear && Math.max(...l.gear.v), route: l.route && l.route.t.length, starts: pullAways(l.series[l.speed]).length, series: Object.keys(l.series).length }); }
console.log('ok');
