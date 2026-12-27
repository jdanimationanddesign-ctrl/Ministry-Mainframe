/* byways-worker.js — Byways on-device pack worker for the Newton board.
 * GENERATED from pack_builder/pack_core.js + worker_main.js by build_worker.sh — edit the sources, not this file. */
/* Byways pack core — shared loader + lexicographic A* router.
 * Used by the board worker (byways-worker.js) and by the benchmark
 * gate (gate_pack.js). No DOM, no fetch of its own: the caller
 * supplies tile bytes through loadTile(tileName) -> Promise<Uint8Array>
 * (the RAW gzipped tile bytes, i.e. base64 already decoded).
 *
 * Tile binary layout (little-endian), byways-pack/1:
 *   u32 nJ, u32 nE, u32 nC
 *   juncGlobal u32[nJ]
 *   jlat i32[nJ], jlon i32[nJ]           (degrees * 1e7)
 *   jmain u8[nJ]
 *   edgeStart u32[nJ+1]                  (CSR over the tile's junctions)
 *   eto u32[nE]                          (global junction index)
 *   etime f32[nE], elen f32[nE], edual f32[nE]   (seconds, metres)
 *   eway u32[nE]                         (region way index)
 *   echain u32[nE]                       (global chain id)
 *   erev u8[nE]                          (1 = chain geometry reversed)
 *   chainIds u32[nC]
 *   chainStart u32[nC+1]                 (offsets into pts)
 *   pts i32[totalPts*2]                  (lat, lon pairs * 1e7)
 * Ways file layout:
 *   u32 nW, osm i64[nW], dual u8[nW], hw u8[nW],
 *   refOff u32[nW+1], nameOff u32[nW+1], refBlob, nameBlob (UTF-8)
 */
'use strict';
const BW_LEX = 1e7, BW_SCALE = 1e7, BW_VMAX = 31.3;

async function bwGunzip(bytes) {
  const ds = new DecompressionStream('gzip');
  const buf = await new Response(
    new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
  return new Uint8Array(buf);
}

function bwParseTile(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  const u32 = () => { const v = dv.getUint32(o, true); o += 4; return v; };
  const nJ = u32(), nE = u32(), nC = u32();
  const take = (T, n) => {
    const a = new T(buf.buffer, buf.byteOffset + o, n);
    o += n * T.BYTES_PER_ELEMENT; return a;
  };
  const junc = take(Uint32Array, nJ);
  const jlat = take(Int32Array, nJ);
  const jlon = take(Int32Array, nJ);
  const jmain = take(Uint8Array, nJ);
  o += (4 - nJ % 4) % 4; // alignment padding after u8 sections
  const edgeStart = take(Uint32Array, nJ + 1);
  const eto = take(Uint32Array, nE);
  const etime = take(Float32Array, nE);
  const elen = take(Float32Array, nE);
  const edual = take(Float32Array, nE);
  const eway = take(Uint32Array, nE);
  const echain = take(Uint32Array, nE);
  const erev = take(Uint8Array, nE);
  o += (4 - nE % 4) % 4; // alignment padding after u8 sections
  const chainIds = take(Uint32Array, nC);
  const chainStart = take(Uint32Array, nC + 1);
  const nPts = chainStart[nC];
  const pts = take(Int32Array, nPts * 2);
  return { nJ, nE, nC, junc, jlat, jlon, jmain, edgeStart,
           eto, etime, elen, edual, eway, echain, erev,
           chainIds, chainStart, pts };
}

function bwParseWays(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  const nW = dv.getUint32(o, true); o += 4;
  o += 4; // padding: 8-align the i64 array
  const take = (T, n) => {
    const a = new T(buf.buffer, buf.byteOffset + o, n);
    o += n * T.BYTES_PER_ELEMENT; return a;
  };
  const osm = take(BigInt64Array, nW);
  const dual = take(Uint8Array, nW);
  const hw = take(Uint8Array, nW);
  o += (4 - (2 * nW) % 4) % 4; // alignment padding
  const refOff = take(Uint32Array, nW + 1);
  const nameOff = take(Uint32Array, nW + 1);
  const refBlob = buf.subarray(o, o + refOff[nW]); o += refOff[nW];
  const nameBlob = buf.subarray(o, o + nameOff[nW]);
  const dec = new TextDecoder('utf-8');
  // offsets are BYTE offsets into the UTF-8 blobs: decode per-string
  // byte slices (a whole-blob decode + substring would misalign on
  // any non-ASCII character).
  return { nW, osm, dual, hw,
    ref(i) {
      return dec.decode(refBlob.subarray(refOff[i], refOff[i + 1]));
    },
    name(i) {
      return dec.decode(nameBlob.subarray(nameOff[i], nameOff[i + 1]));
    } };
}

/* Merge a set of parsed tiles into one routable structure.
 * Junction identity is the global junction index from the pack. */
function bwMerge(tiles) {
  const jmap = new Map(); // global idx -> local idx
  let NJ = 0;
  for (const t of tiles) for (let i = 0; i < t.nJ; i++)
    if (!jmap.has(t.junc[i])) jmap.set(t.junc[i], NJ++);
  const jlat = new Int32Array(NJ), jlon = new Int32Array(NJ),
        jmain = new Uint8Array(NJ);
  const counts = new Uint32Array(NJ);
  const chains = new Map(); // chain id -> pts Int32Array slice view info
  for (const t of tiles) {
    for (let i = 0; i < t.nJ; i++) {
      const l = jmap.get(t.junc[i]);
      jlat[l] = t.jlat[i]; jlon[l] = t.jlon[i]; jmain[l] = t.jmain[i];
      counts[l] += t.edgeStart[i + 1] - t.edgeStart[i];
    }
    for (let c = 0; c < t.nC; c++) {
      if (!chains.has(t.chainIds[c]))
        chains.set(t.chainIds[c],
          { pts: t.pts, start: t.chainStart[c], end: t.chainStart[c + 1] });
    }
  }
  const indptr = new Uint32Array(NJ + 1);
  for (let i = 0; i < NJ; i++) indptr[i + 1] = indptr[i] + counts[i];
  const NE = indptr[NJ];
  const to = new Uint32Array(NE), etime = new Float32Array(NE),
        elen = new Float32Array(NE), edual = new Float32Array(NE),
        eway = new Uint32Array(NE), echain = new Uint32Array(NE),
        erev = new Uint8Array(NE);
  const fill = new Uint32Array(indptr.subarray(0, NJ));
  for (const t of tiles) {
    for (let i = 0; i < t.nJ; i++) {
      const l = jmap.get(t.junc[i]);
      for (let e = t.edgeStart[i]; e < t.edgeStart[i + 1]; e++) {
        const g = fill[l]++;
        to[g] = jmap.get(t.eto[e]);
        etime[g] = t.etime[e]; elen[g] = t.elen[e]; edual[g] = t.edual[e];
        eway[g] = t.eway[e]; echain[g] = t.echain[e]; erev[g] = t.erev[e];
      }
    }
  }
  return { NJ, NE, jmap, jlat, jlon, jmain, indptr, to, etime, elen,
           edual, eway, echain, erev, chains };
}

function bwSnap(G, lat, lon) {
  const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110540;
  let best = -1, bd = Infinity;
  for (let i = 0; i < G.NJ; i++) {
    if (!G.jmain[i]) continue;
    const dx = (G.jlon[i] / BW_SCALE - lon) * kx;
    const dy = (G.jlat[i] / BW_SCALE - lat) * ky;
    const d2 = dx * dx + dy * dy;
    if (d2 < bd) { bd = d2; best = i; }
  }
  return { node: best, metres: Math.sqrt(bd) };
}

function bwHavM(G, a, b) {
  const kx = 111320 * Math.cos(G.jlat[a] / BW_SCALE * Math.PI / 180);
  const dx = (G.jlon[b] - G.jlon[a]) / BW_SCALE * kx;
  const dy = (G.jlat[b] - G.jlat[a]) / BW_SCALE * 110540;
  return Math.hypot(dx, dy);
}

/* Lexicographic A*: weight = round(dual_m*100)*1e7 + time_s — identical
 * to byways.py. Returns path edges or null. */
function bwRoute(G, src, dst) {
  const NJ = G.NJ;
  const dist = new Float64Array(NJ).fill(Infinity);
  const prevE = new Int32Array(NJ).fill(-1);
  const prevN = new Int32Array(NJ).fill(-1);
  const hp = [], hn = [];
  const push = (p, n) => {
    hp.push(p); hn.push(n);
    let i = hp.length - 1;
    while (i > 0) {
      const par = (i - 1) >> 1;
      if (hp[par] <= hp[i]) break;
      [hp[par], hp[i]] = [hp[i], hp[par]];
      [hn[par], hn[i]] = [hn[i], hn[par]];
      i = par;
    }
  };
  const pop = () => {
    const tp = hp[0], tn = hn[0];
    const lp = hp.pop(), ln = hn.pop();
    if (hp.length) {
      hp[0] = lp; hn[0] = ln;
      let i = 0;
      for (;;) {
        let l = 2 * i + 1, r = l + 1, m = i;
        if (l < hp.length && hp[l] < hp[m]) m = l;
        if (r < hp.length && hp[r] < hp[m]) m = r;
        if (m === i) break;
        [hp[m], hp[i]] = [hp[i], hp[m]];
        [hn[m], hn[i]] = [hn[i], hn[m]];
        i = m;
      }
    }
    return [tp, tn];
  };
  dist[src] = 0;
  push(bwHavM(G, src, dst) / BW_VMAX, src);
  while (hp.length) {
    const [f, u] = pop();
    const g = dist[u];
    if (f > g + bwHavM(G, u, dst) / BW_VMAX + 1e-9) continue;
    if (u === dst) break;
    for (let e = G.indptr[u]; e < G.indptr[u + 1]; e++) {
      const dl = G.edual[e];
      const w = dl > 0 ? Math.round(dl * 100) * BW_LEX + G.etime[e]
                       : G.etime[e];
      const nd = g + w, v = G.to[e];
      if (nd < dist[v]) {
        dist[v] = nd; prevE[v] = e; prevN[v] = u;
        push(nd + bwHavM(G, v, dst) / BW_VMAX, v);
      }
    }
  }
  if (!isFinite(dist[dst])) return null;
  const edges = [];
  let cur = dst;
  while (cur !== src) {
    edges.push(prevE[cur]);
    cur = prevN[cur];
  }
  edges.reverse();
  let distM = 0, dualM = 0, timeS = 0;
  for (const e of edges) {
    distM += G.elen[e]; dualM += G.edual[e]; timeS += G.etime[e];
  }
  return { edges, distM, dualM, timeS };
}

/* Assemble polyline [[lat,lon],...] and per-junction cumulative metres
 * for a routed path. Junction sequence = src, then each edge's target. */
function bwPathGeometry(G, src, edges) {
  const pts = [[G.jlat[src] / BW_SCALE, G.jlon[src] / BW_SCALE]];
  const jAt = [0]; // cumulative metres at each junction on the path
  const jPtIdx = [0]; // index into pts of each junction on the path
  let cum = 0;
  let cur = src;
  const jSeq = [src];
  for (const e of edges) {
    const ch = G.chains.get(G.echain[e]);
    if (ch) {
      const n = ch.end - ch.start;
      if (G.erev[e]) {
        for (let i = n - 1; i >= 0; i--) {
          pts.push([ch.pts[(ch.start + i) * 2] / BW_SCALE,
                    ch.pts[(ch.start + i) * 2 + 1] / BW_SCALE]);
        }
      } else {
        for (let i = 0; i < n; i++) {
          pts.push([ch.pts[(ch.start + i) * 2] / BW_SCALE,
                    ch.pts[(ch.start + i) * 2 + 1] / BW_SCALE]);
        }
      }
    }
    cur = G.to[e];
    jSeq.push(cur);
    pts.push([G.jlat[cur] / BW_SCALE, G.jlon[cur] / BW_SCALE]);
    jPtIdx.push(pts.length - 1);
    cum += G.elen[e];
    jAt.push(cum);
  }
  return { pts, jSeq, jAt, jPtIdx };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { bwGunzip, bwParseTile, bwParseWays, bwMerge,
                     bwSnap, bwRoute, bwPathGeometry, BW_SCALE, BW_LEX };
}

/* ---------- Byways worker main (appended after pack_core.js) ----------
 * Protocol: {type:'route', id, base, from:{lat,lng}, to:{lat,lng}}
 *      ->   {id, covered:true, result:{pts, steps, totalDur, source,
 *             dualM, distM, packDate, stubFromM, stubToM}}
 *        or {id, covered:false, reason}
 * Tiles are cached in IndexedDB (gz bytes, keyed by file + sha256);
 * the merged graph is rebuilt whenever the loaded tile set grows.
 * Routing starts with the corridor tiles around the journey and
 * expands to the whole pack if the route touches the corridor edge
 * or cannot be found — the refusal claim is only ever made from the
 * largest graph searched.
 */
let bwBase = null, bwMan = null, bwWays = null;
const bwTileBytes = new Map();   // tile name -> gz Uint8Array
let bwLoaded = new Set();        // tile names merged into bwG
let bwG = null;

function bwIdb() {
  return new Promise((res, rej) => {
    const rq = indexedDB.open('newton-byways', 1);
    rq.onupgradeneeded = () => {
      rq.result.createObjectStore('tiles');
    };
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
async function bwIdbGet(key) {
  try {
    const db = await bwIdb();
    return await new Promise((res, rej) => {
      const rq = db.transaction('tiles').objectStore('tiles').get(key);
      rq.onsuccess = () => res(rq.result || null);
      rq.onerror = () => rej(rq.error);
    });
  } catch (e) { return null; }
}
async function bwIdbPut(key, val) {
  try {
    const db = await bwIdb();
    await new Promise((res, rej) => {
      const rq = db.transaction('tiles', 'readwrite')
        .objectStore('tiles').put(val, key);
      rq.onsuccess = () => res();
      rq.onerror = () => rej(rq.error);
    });
  } catch (e) { /* cache is an optimisation; memory copy still serves */ }
}

function bwB64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  const CH = 1 << 20;
  for (let i = 0; i < bin.length; i += CH) {
    const end = Math.min(bin.length, i + CH);
    for (let j = i; j < end; j++) out[j] = bin.charCodeAt(j);
  }
  return out;
}

async function bwLoadManifest(base) {
  if (bwMan && bwBase === base) return bwMan;
  const r = await fetch(base + 'manifest.json');
  if (!r.ok) throw new Error('manifest');
  bwMan = await r.json();
  bwBase = base;
  bwTileBytes.clear(); bwLoaded = new Set(); bwG = null; bwWays = null;
  return bwMan;
}

async function bwTileGz(name) {
  if (bwTileBytes.has(name)) return bwTileBytes.get(name);
  const info = bwMan.tiles[name];
  if (!info) return null;
  const key = bwMan.region + '/' + name + '/' + info.sha256;
  let gz = await bwIdbGet(key);
  if (!gz) {
    const r = await fetch(bwBase + info.file);
    if (!r.ok) throw new Error('tile fetch ' + name);
    gz = bwB64ToBytes(await r.text());
    bwIdbPut(key, gz);
  }
  bwTileBytes.set(name, gz);
  return gz;
}

async function bwEnsureTiles(names) {
  const want = names.filter(n => bwMan.tiles[n]);
  const missing = want.filter(n => !bwLoaded.has(n));
  if (!missing.length && bwG) return bwG;
  for (const n of want) await bwTileGz(n);
  const all = [...new Set([...bwLoaded, ...want])];
  const parsed = [];
  for (const n of all) parsed.push(bwParseTile(await bwGunzip(bwTileBytes.get(n))));
  bwG = bwMerge(parsed);
  bwLoaded = new Set(all);
  return bwG;
}

async function bwEnsureWays() {
  if (bwWays) return bwWays;
  const info = bwMan.ways;
  const key = bwMan.region + '/ways/' + info.sha256;
  let gz = await bwIdbGet(key);
  if (!gz) {
    const r = await fetch(bwBase + info.file);
    if (!r.ok) throw new Error('ways fetch');
    gz = bwB64ToBytes(await r.text());
    bwIdbPut(key, gz);
  }
  bwWays = bwParseWays(await bwGunzip(gz));
  return bwWays;
}

function bwTileName(lat, lon) {
  const g = bwMan.grid;
  const r = Math.min(g.rows - 1, Math.max(0,
    Math.floor((lat - g.lat0) / g.step)));
  const c = Math.min(g.cols - 1, Math.max(0,
    Math.floor((lon - g.lon0) / g.step)));
  return 't' + r + c;
}
function bwCorridorTiles(from, to, margin) {
  const g = bwMan.grid;
  const la0 = Math.min(from.lat, to.lat) - margin;
  const la1 = Math.max(from.lat, to.lat) + margin;
  const lo0 = Math.min(from.lng, to.lng) - margin;
  const lo1 = Math.max(from.lng, to.lng) + margin;
  const out = [];
  for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
    const tLa0 = g.lat0 + r * g.step, tLo0 = g.lon0 + c * g.step;
    if (tLa0 + g.step < la0 || tLa0 > la1 ||
        tLo0 + g.step < lo0 || tLo0 > lo1) continue;
    const n = 't' + r + c;
    if (bwMan.tiles[n]) out.push(n);
  }
  return out;
}

function bwBearing(a, b) {
  const kx = 111320 * Math.cos(a[0] * Math.PI / 180);
  const dx = (b[1] - a[1]) * kx, dy = (b[0] - a[0]) * 110540;
  return (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
}
const bwCompass = ['north', 'north-east', 'east', 'south-east',
                   'south', 'south-west', 'west', 'north-west'];
function bwRoadLabel(wayIdx) {
  if (!bwWays || wayIdx === undefined) return '';
  const name = bwWays.name(wayIdx), ref = bwWays.ref(wayIdx);
  if (name && ref) return name + ' (' + ref + ')';
  return name || ref || '';
}
function bwStreets(wayIdx) {
  if (!bwWays || wayIdx === undefined) return [];
  const out = [];
  const ref = bwWays.ref(wayIdx), name = bwWays.name(wayIdx);
  if (ref) out.push(ref);
  if (name) out.push(name);
  return out;
}

/* Maneuvers from the junction sequence: a step at every junction
 * where the road turns by >= 18 degrees, or the road changes with a
 * turn of >= 6 degrees — plus the start and arrival steps. Types use
 * the Valhalla numbering the board's chase HUD already renders. */
function bwSteps(G, path, edges) {
  const steps = [];
  const n = path.jSeq.length;
  const firstWay = G.eway[edges[0]];
  const dir = bwCompass[Math.round(
    bwBearing(path.pts[0], path.pts[Math.min(3, path.pts.length - 1)]) / 45) % 8];
  const lbl0 = bwRoadLabel(firstWay);
  steps.push({ text: 'Head ' + dir + (lbl0 ? ' on ' + lbl0 : ''),
    start: 0, type: 1, streets: bwStreets(firstWay),
    point: path.pts[0] });
  for (let k = 1; k < n - 1; k++) {
    const pi = path.jPtIdx[k];
    const pIn = path.pts[Math.max(0, pi - 1)], pHere = path.pts[pi];
    const pOut = path.pts[Math.min(path.pts.length - 1, pi + 1)];
    const bIn = bwBearing(pIn, pHere), bOut = bwBearing(pHere, pOut);
    const turn = ((bOut - bIn + 540) % 360) - 180;
    const wayOut = G.eway[edges[k]];
    const wayIn = G.eway[edges[k - 1]];
    const a = Math.abs(turn);
    if (!(a >= 18 || (wayOut !== wayIn && a >= 6))) continue;
    const lbl = bwRoadLabel(wayOut);
    let text, type;
    if (a >= 165) { text = 'Make a U-turn'; type = 11; }
    else if (turn > 0 && a >= 100) { text = 'Turn sharp right'; type = 10; }
    else if (turn < 0 && a >= 100) { text = 'Turn sharp left'; type = 13; }
    else if (turn > 0 && a >= 45) { text = 'Turn right'; type = 9; }
    else if (turn < 0 && a >= 45) { text = 'Turn left'; type = 14; }
    else if (turn > 0) { text = 'Keep right'; type = 8; }
    else if (turn < 0) { text = 'Keep left'; type = 15; }
    else { text = 'Continue'; type = 2; }
    if (lbl) text += (type === 2 || type === 8 || type === 15)
      ? ' on ' + lbl : ' onto ' + lbl;
    steps.push({ text, start: path.jAt[k], type,
      streets: bwStreets(wayOut), point: pHere });
  }
  steps.push({ text: 'Arrive at destination',
    start: path.jAt[n - 1], type: 4, streets: [],
    point: path.pts[path.pts.length - 1] });
  return steps;
}

async function bwDoRoute(msg) {
  const { from, to } = msg;
  await bwLoadManifest(msg.base);
  const bb = bwMan.bbox;
  const inside = (p) => p.lat >= bb[0] && p.lat <= bb[1] &&
                        p.lng >= bb[2] && p.lng <= bb[3];
  if (!inside(from) || !inside(to))
    return { covered: false, reason: 'outside-pack' };
  let names = bwCorridorTiles(from, to, 0.10);
  let G = await bwEnsureTiles(names);
  let so = bwSnap(G, from.lat, from.lng);
  let sd = bwSnap(G, to.lat, to.lng);
  if (so.node < 0 || sd.node < 0 || so.metres > 2000 || sd.metres > 2000)
    return { covered: false, reason: 'snap' };
  let r = bwRoute(G, so.node, sd.node);
  // Corridor-edge check: if the line leaves the corridor tile area,
  // or no route was found, expand to the whole pack and re-route —
  // the measured claim is only made from the largest graph searched.
  let touches = false;
  if (r) {
    const g = bwMan.grid;
    const la0 = Math.min(from.lat, to.lat) - 0.10 + 0.02;
    const la1 = Math.max(from.lat, to.lat) + 0.10 - 0.02;
    const lo0 = Math.min(from.lng, to.lng) - 0.10 + 0.02;
    const lo1 = Math.max(from.lng, to.lng) + 0.10 - 0.02;
    const path = bwPathGeometry(G, so.node, r.edges);
    touches = path.pts.some(p => p[0] < la0 || p[0] > la1 ||
                                 p[1] < lo0 || p[1] > lo1);
    if (!touches) {
      await bwEnsureWays();
      return { covered: true, result: await bwFinish(G, r, so, sd) };
    }
  }
  const all = Object.keys(bwMan.tiles);
  if (all.length > bwLoaded.size) {
    G = await bwEnsureTiles(all);
    so = bwSnap(G, from.lat, from.lng);
    sd = bwSnap(G, to.lat, to.lng);
    if (so.node < 0 || sd.node < 0 || so.metres > 2000 || sd.metres > 2000)
      return { covered: false, reason: 'snap' };
    r = bwRoute(G, so.node, sd.node);
  }
  if (!r) return { covered: false, reason: 'no-route' };
  await bwEnsureWays();
  return { covered: true, result: await bwFinish(G, r, so, sd) };
}

async function bwFinish(G, r, so, sd) {
  const path = bwPathGeometry(G, so.node, r.edges);
  const steps = bwSteps(G, path, r.edges);
  return { pts: path.pts, steps, totalDur: Math.round(r.timeS),
    source: 'byways', dualM: r.dualM, distM: r.distM,
    packDate: bwMan.extract_date,
    lastResort: r.dualM > 0,
    stubFromM: Math.round(so.metres), stubToM: Math.round(sd.metres) };
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type !== 'route') return;
  try {
    const out = await bwDoRoute(msg);
    self.postMessage(Object.assign({ id: msg.id }, out));
  } catch (e) {
    self.postMessage({ id: msg.id, covered: false,
      reason: 'error:' + (e && e.message || e) });
  }
};
