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

/* Per-edge road class from the ways file (route options,
 * Phase 2, 30 Dec 2026): the class is a property of the way's
 * ref, not its hw class — Phase 1 measured the cross-tab over
 * all 280,431 ways and A-refs sit on trunk/primary/secondary
 * alike. Codes mirror the Phase 1 rig: 0 MOTORWAY (hw
 * motorway/motorway_link), 1 A-ROAD (ref ^A\d), 2 B-ROAD
 * (ref ^B\d), 3 MINOR (the unnumbered fabric). The per-way
 * class is computed once per ways file and cached on it. */
function bwEdgeClasses(G, ways) {
  if (!ways._wcls) {
    const wcls = new Uint8Array(ways.nW);
    for (let w = 0; w < ways.nW; w++) {
      const h = ways.hw[w];
      if (h === 1 || h === 2) { wcls[w] = 0; continue; }
      const ref = ways.ref(w);
      wcls[w] = /^A\d/.test(ref) ? 1 : /^B\d/.test(ref) ? 2 : 3;
    }
    ways._wcls = wcls;
  }
  const cls = new Uint8Array(G.NE);
  for (let e = 0; e < G.NE; e++) cls[e] = ways._wcls[G.eway[e]];
  return cls;
}

/* Route policies (Phase 2) — the exact semantics the Phase 1
 * rig measured against this pack (nav-options-rig/rig.js).
 * Keys are lexicographic tuples; non-time keys are centimetres
 * (Math.round(m*100)), the last key is time in seconds. Only
 * B ROADS ONLY refuses (its allow() is a hard exclusion);
 * the rest are preference orderings, honest by disclosure.
 *   default     [dual_cm, time]   — the standing engine
 *   fastest     [time]
 *   nomotorways [motorway_cm, dual_cm, time]
 *   noaroads    [a-road_cm, dual_cm, time]
 *   bonly       FABRIC: B-ref'd ways + the minor fabric, any
 *               dual-flagged metre refused; [minor_cm, time]
 *               so B roads form the backbone. */
function bwPolicyFor(name, G) {
  const cm = (m) => Math.round(m * 100);
  const cls = G.cls || null;
  switch (name) {
    case 'fastest':
      return { nkeys: 1, allow: () => true,
               keys: (e) => [G.etime[e]] };
    case 'nomotorways':
      return { nkeys: 3, allow: () => true,
               keys: (e) => [cls[e] === 0 ? cm(G.elen[e]) : 0,
                             cm(G.edual[e]), G.etime[e]] };
    case 'noaroads':
      return { nkeys: 3, allow: () => true,
               keys: (e) => [cls[e] === 1 ? cm(G.elen[e]) : 0,
                             cm(G.edual[e]), G.etime[e]] };
    case 'bonly':
      return { nkeys: 2,
               allow: (e) => (cls[e] === 2 || cls[e] === 3) &&
                             G.edual[e] === 0,
               keys: (e) => [cls[e] === 3 ? cm(G.elen[e]) : 0,
                             G.etime[e]] };
    default:
      return { nkeys: 2, allow: () => true,
               keys: (e) => [cm(G.edual[e]), G.etime[e]] };
  }
}

/* Lexicographic tuple A* — the Phase 1 rig's router in
 * structure. The default policy's ordering is the one the old
 * packed-float weight encoded (round(dual_m*100)*1e7 +
 * time_s); the rig reproduced the frozen benchmark figures
 * with this router exactly. An optional policy (bwPolicyFor)
 * re-keys the search. Returns path edges + measured totals
 * (per-class metres when G.cls is attached), or null. */
function bwRoute(G, src, dst, pol) {
  pol = pol || bwPolicyFor('default', G);
  const NJ = G.NJ, K = pol.nkeys;
  const dist = new Array(NJ).fill(null);
  const prevE = new Int32Array(NJ).fill(-1);
  const prevN = new Int32Array(NJ).fill(-1);
  const hp = [], hn = [];
  const cmp = (a, b) => {
    for (let i = 0; i < K; i++)
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return 0;
  };
  const push = (p, n) => {
    hp.push(p); hn.push(n);
    let i = hp.length - 1;
    while (i > 0) {
      const par = (i - 1) >> 1;
      if (cmp(hp[par], hp[i]) <= 0) break;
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
        if (l < hp.length && cmp(hp[l], hp[m]) < 0) m = l;
        if (r < hp.length && cmp(hp[r], hp[m]) < 0) m = r;
        if (m === i) break;
        [hp[m], hp[i]] = [hp[i], hp[m]];
        [hn[m], hn[i]] = [hn[i], hn[m]];
        i = m;
      }
    }
    return [tp, tn];
  };
  const havS = (n) => bwHavM(G, n, dst) / BW_VMAX;
  const zero = new Array(K).fill(0);
  dist[src] = zero;
  const f0 = zero.slice(); f0[K - 1] += havS(src);
  push(f0, src);
  while (hp.length) {
    const [f, u] = pop();
    const g = dist[u];
    const gu = g.slice(); gu[K - 1] += havS(u);
    if (cmp(f, gu) > 0) continue;
    if (u === dst) break;
    for (let e = G.indptr[u]; e < G.indptr[u + 1]; e++) {
      if (!pol.allow(e)) continue;
      const w = pol.keys(e);
      const nd = g.slice();
      for (let i = 0; i < K; i++) nd[i] += w[i];
      const v = G.to[e];
      if (dist[v] === null || cmp(nd, dist[v]) < 0) {
        dist[v] = nd; prevE[v] = e; prevN[v] = u;
        const fv = nd.slice(); fv[K - 1] += havS(v);
        push(fv, v);
      }
    }
  }
  if (dist[dst] === null) return null;
  const edges = [];
  let cur = dst;
  while (cur !== src) {
    edges.push(prevE[cur]);
    cur = prevN[cur];
  }
  edges.reverse();
  let distM = 0, dualM = 0, timeS = 0;
  const per = G.cls ? [0, 0, 0, 0] : null;
  for (const e of edges) {
    distM += G.elen[e]; dualM += G.edual[e]; timeS += G.etime[e];
    if (per) per[G.cls[e]] += G.elen[e];
  }
  return { edges, distM, dualM, timeS, per };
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
                     bwSnap, bwRoute, bwPathGeometry, BW_SCALE, BW_LEX,
                     bwEdgeClasses, bwPolicyFor };
}

/* ---------- Byways worker main (appended after pack_core.js) ----------
 * Protocol: {type:'route', id, base, from:{lat,lng}, to:{lat,lng},
 *             policy}
 *      ->   {id, covered:true, result:{pts, steps, totalDur, source,
 *             dualM, distM, policy, classM, packDate, stubFromM,
 *             stubToM}}
 *        or {id, covered:true, policyNoRoute:true, policy, packDate}
 *             (B ROADS ONLY's refusal: the pack answered, the option
 *             allows no route — never a fallback trigger)
 *        or {id, covered:false, reason}
 * The policy is one of bwPolicyFor's names ('default' when
 * absent). Ways load BEFORE routing now: the router needs the
 * per-edge class (bwEdgeClasses) the policies are keyed on.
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
  let man = null;
  try {
    const r = await fetch(base + 'manifest.json');
    if (!r.ok) throw new Error('manifest');
    man = await r.json();
    /* R2 REPAIR (sat nav build, 30 Dec 2026): the manifest is
       cached in IndexedDB on every successful fetch, so a
       worker that starts with the tether down can still route
       from the tiles and ways already cached on the device —
       item 04's open seam, closed: the fetch is no longer the
       single point of failure for the whole pack. */
    bwIdbPut('manifest/' + base, JSON.stringify(man));
  } catch (e) {
    const cached = await bwIdbGet('manifest/' + base);
    if (cached) man = JSON.parse(cached);
    else throw e;
  }
  bwMan = man;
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

/* Attach the per-edge road class to a merged graph (route
 * options, Phase 2). Ways load before routing from here on:
 * the policies are keyed on the class of every edge. */
async function bwEnsureClass(G) {
  if (G.cls) return G;
  const ways = await bwEnsureWays();
  G.cls = bwEdgeClasses(G, ways);
  return G;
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

/* Roundabouts, derived from the graph itself (sat nav build,
 * 30 Dec 2026). The pack carries no junction=roundabout flag —
 * its ways hold osm id, dual flag, highway class, ref and name,
 * nothing more — so a roundabout is recognised by what it IS in
 * the graph: a maximal run of consecutive edges all on ONE way
 * (the circulatory carriageway is a single OSM way, split at its
 * junctions into edges that keep its index), traversed over a
 * short length, whose points stay within a small radius of their
 * own centroid while sweeping a wide, one-signed arc around it.
 * The exit number is counted, not guessed: walking the loop from
 * the entry junction, every loop junction that offers an arm OFF
 * the loop (an outgoing edge on a different way) is one exit
 * passed; the junction the path leaves by is the exit taken.
 * Known limits, stated plainly: mini-roundabouts mapped as a
 * single node carry no loop and are NOT detected (they read as
 * ordinary turns); circulatory carriageways mapped as several
 * ways, and gyratories wider than the radius bound, likewise;
 * an arm joining the loop at the entry node itself is not
 * counted (its place in the circulation order is ambiguous in
 * the graph); a one-way arm pointing INTO a loop junction is
 * invisible to the count (the graph's CSR is read outgoing). */
function bwFindRoundabouts(G, path, edges) {
  const found = new Map();   // entry junction k -> {exit, endK}
  const E = edges.length, n = path.jSeq.length;
  let a = 0;
  while (a < E) {
    const w = G.eway[edges[a]];
    let b = a;
    while (b + 1 < E && G.eway[edges[b + 1]] === w) b++;
    // candidate run: edges [a..b] on way w; entered at junction
    // a, left at junction b+1. Needs an entry (a >= 1) and an
    // exit junction inside the path (b+1 <= n-1, and the path
    // must actually leave: b+1 < E).
    if (b > a && a >= 1 && b + 1 < E && b + 1 <= n - 1) {
      const len = path.jAt[b + 1] - path.jAt[a];
      if (len >= 18 && len <= 200) {
        const i0 = path.jPtIdx[a], i1 = path.jPtIdx[b + 1];
        let cx = 0, cy = 0, cnt = 0;
        for (let i = i0; i <= i1; i++) { cx += path.pts[i][1]; cy += path.pts[i][0]; cnt++; }
        cx /= cnt; cy /= cnt;
        const kx = 111320 * Math.cos(cy * Math.PI / 180), ky = 110540;
        let rMax = 0, sweep = 0, sweepAbs = 0, prevA = null;
        for (let i = i0; i <= i1; i++) {
          const dx = (path.pts[i][1] - cx) * kx, dy = (path.pts[i][0] - cy) * ky;
          const r = Math.hypot(dx, dy);
          if (r > rMax) rMax = r;
          const ang = Math.atan2(dy, dx);
          if (prevA !== null) {
            let d = ang - prevA;
            while (d > Math.PI) d -= 2 * Math.PI;
            while (d < -Math.PI) d += 2 * Math.PI;
            sweep += d; sweepAbs += Math.abs(d);
          }
          prevA = ang;
        }
        if (rMax <= 40 && Math.abs(sweep) >= 1.1 &&
            sweepAbs > 0 && Math.abs(sweep) >= 0.75 * sweepAbs) {
          // count the exits: arms off the loop, in order
          let exits = 0, arms = 0;
          for (let j = a + 1; j <= b + 1; j++) {
            const node = path.jSeq[j], seen = new Set();
            for (let e = G.indptr[node]; e < G.indptr[node + 1]; e++)
              if (G.eway[e] !== w) seen.add(G.eway[e]);
            if (seen.size) { exits++; arms += seen.size; }
          }
          if (exits >= 1 && arms >= 2)
            found.set(a, { exit: exits, endK: b + 1 });
        }
      }
    }
    a = b + 1;
  }
  return found;
}

/* Maneuvers from the junction sequence: a step at every junction
 * where the road turns by >= 18 degrees, or the road changes with a
 * turn of >= 6 degrees — plus the start and arrival steps. Types use
 * the Valhalla numbering the board's chase HUD already renders.
 * Sat nav build (30 Dec 2026): roundabout traversals (above) are
 * replaced by ONE step at the entry junction carrying the counted
 * exit (step.rb, type 26); leaving or joining a motorway, and
 * leaving a dual carriageway by a slip road, are tagged (step.mw:
 * 'exit' / 'join') with their own wording, so the route card can
 * draw the exit marker the manoeuvre actually is. */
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
  const rbs = bwFindRoundabouts(G, path, edges);
  for (let k = 1; k < n - 1; k++) {
    const rb = rbs.get(k);
    if (rb) {
      const wayOff = G.eway[edges[rb.endK]];
      const lblOff = bwRoadLabel(wayOff);
      /* the exit count stays in the DATA (rb) for the future
         cross-check against full junction topology; it is not
         SHOWN until that check exists (Department settlement
         D5, 30 Dec 2026) — a count that can include driveways
         must not be spoken as fact */
      steps.push({ text: 'At the roundabout, take the exit' +
          (lblOff ? ' onto ' + lblOff : ''),
        start: path.jAt[k], type: 26, rb: rb.exit,
        streets: bwStreets(wayOff), point: path.pts[path.jPtIdx[k]] });
      k = rb.endK;   // the loop's own junctions emit nothing
      continue;
    }
    const pi = path.jPtIdx[k];
    const pIn = path.pts[Math.max(0, pi - 1)], pHere = path.pts[pi];
    const pOut = path.pts[Math.min(path.pts.length - 1, pi + 1)];
    const bIn = bwBearing(pIn, pHere), bOut = bwBearing(pHere, pOut);
    const turn = ((bOut - bIn + 540) % 360) - 180;
    const wayOut = G.eway[edges[k]];
    const wayIn = G.eway[edges[k - 1]];
    const a = Math.abs(turn);
    /* THE KEEP FIX (Department settlement D6(1), 30 Dec 2026 —
       FIX FIRST): the old gate spoke at any bend of 18 degrees
       or more, even where the road simply bends on the same
       way: on the Long View loop 92 of 185 instructions were
       'keep', and most were bends, not manoeuvres. A step now
       requires a DECISION POINT: either the route changes way
       (with a real deflection, or a shallow one where another
       way genuinely offers an alternative), or — staying on
       the same way — a true turn (45 degrees or more) at a
       junction that offers an alternative. A bend in our own
       road, however sharp the surveyor drew it, is not a
       manoeuvre and earns no instruction. */
    let alt = false;
    const node = path.jSeq[k];
    for (let e = G.indptr[node]; e < G.indptr[node + 1]; e++) {
      if (G.eway[e] !== wayOut && G.eway[e] !== wayIn) { alt = true; break; }
    }
    /* the FORK TEST for anything gentler than a turn: a keep
       is a real instruction only where another arm continues
       meaningfully straighter than the line we take — where
       going "straight on" would leave our road. If our line
       is the straightest thing at the junction, the road is
       simply continuing (whatever its name or way id), and
       silence is the correct instruction. Arm bearings are
       node-to-next-junction: an approximation at long, curving
       arms, honest for a keep/no-keep decision. */
    let fork = false;
    if (a < 45) {
      for (let e = G.indptr[node]; e < G.indptr[node + 1]; e++) {
        if (G.to[e] === path.jSeq[k + 1]) continue;
        const tb = bwBearing(pHere,
          [G.jlat[G.to[e]] / BW_SCALE, G.jlon[G.to[e]] / BW_SCALE]);
        const straight = Math.abs(((tb - bIn + 540) % 360) - 180);
        if (straight < a - 4) { fork = true; break; }
      }
    }
    let emit;
    if (a >= 165) emit = true;
    else if (a >= 45) emit = (wayOut !== wayIn) || alt;
    else emit = fork;
    if (!emit && bwWays) {
      /* a motorway / dual-carriageway exit or join is a
         manoeuvre whatever the gate said — its geometry often
         reads as a shallow fork with no alternative arm */
      const hwI = bwWays.hw[wayIn], hwO = bwWays.hw[wayOut];
      if ((hwI === 1 && hwO === 2) || (hwI === 2 && hwO === 1) ||
          (hwI !== 1 && bwWays.dual[wayIn] &&
           (hwO === 2 || hwO === 4 || hwO === 8 ||
            hwO === 11 || hwO === 13))) emit = true;
    }
    if (!emit) continue;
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
    /* motorway / dual-carriageway exits and motorway joins:
       a class change the geometry alone reads as a keep or a
       slight turn, but the manoeuvre it IS has a name */
    let mw = null;
    if (bwWays) {
      const hwIn = bwWays.hw[wayIn], hwOut = bwWays.hw[wayOut];
      if (hwIn === 1 && hwOut === 2) {
        mw = 'exit';
        const mLbl = bwRoadLabel(wayIn);
        text = 'Leave the ' + (mLbl || 'motorway') +
          (lbl ? ' onto ' + lbl : '');
      } else if (hwIn === 2 && hwOut === 1) {
        mw = 'join';
        text = 'Join the ' + (lbl || 'motorway');
      } else if (hwIn !== 1 && bwWays.dual[wayIn] &&
                 (hwOut === 2 || hwOut === 4 || hwOut === 8 ||
                  hwOut === 11 || hwOut === 13)) {
        mw = 'exit';
        text = 'Take the exit' + (lbl ? ' onto ' + lbl : '');
      }
    }
    const st = { text, start: path.jAt[k], type,
      streets: bwStreets(wayOut), point: pHere };
    if (mw) st.mw = mw;
    steps.push(st);
  }
  steps.push({ text: 'Arrive at destination',
    start: path.jAt[n - 1], type: 4, streets: [],
    point: path.pts[path.pts.length - 1] });
  return steps;
}

async function bwDoRoute(msg) {
  const { from, to } = msg;
  const policy = msg.policy || 'default';
  await bwLoadManifest(msg.base);
  const bb = bwMan.bbox;
  const inside = (p) => p.lat >= bb[0] && p.lat <= bb[1] &&
                        p.lng >= bb[2] && p.lng <= bb[3];
  if (!inside(from) || !inside(to))
    return { covered: false, reason: 'outside-pack' };
  let names = bwCorridorTiles(from, to, 0.10);
  let G = await bwEnsureTiles(names);
  await bwEnsureClass(G);
  let so = bwSnap(G, from.lat, from.lng);
  let sd = bwSnap(G, to.lat, to.lng);
  if (so.node < 0 || sd.node < 0 || so.metres > 2000 || sd.metres > 2000)
    return { covered: false, reason: 'snap' };
  let r = bwRoute(G, so.node, sd.node, bwPolicyFor(policy, G));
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
      return { covered: true, result: await bwFinish(G, r, so, sd, policy) };
    }
  }
  const all = Object.keys(bwMan.tiles);
  if (all.length > bwLoaded.size) {
    G = await bwEnsureTiles(all);
    await bwEnsureClass(G);
    so = bwSnap(G, from.lat, from.lng);
    sd = bwSnap(G, to.lat, to.lng);
    if (so.node < 0 || sd.node < 0 || so.metres > 2000 || sd.metres > 2000)
      return { covered: false, reason: 'snap' };
    r = bwRoute(G, so.node, sd.node, bwPolicyFor(policy, G));
  }
  if (!r) {
    if (policy === 'bonly') {
      // B ROADS ONLY's refusal is the pack ANSWERING: if the
      // standing engine completes the journey on the same
      // largest graph, the option — not the map — said no.
      // The board states the refusal and never falls back.
      const rd = bwRoute(G, so.node, sd.node,
                         bwPolicyFor('default', G));
      if (rd) return { covered: true, policyNoRoute: true,
                       policy: 'bonly',
                       packDate: bwMan.extract_date };
    }
    return { covered: false, reason: 'no-route' };
  }
  await bwEnsureWays();
  return { covered: true, result: await bwFinish(G, r, so, sd, policy) };
}

async function bwFinish(G, r, so, sd, policy) {
  const path = bwPathGeometry(G, so.node, r.edges);
  const steps = bwSteps(G, path, r.edges);
  return { pts: path.pts, steps, totalDur: Math.round(r.timeS),
    source: 'byways', dualM: r.dualM, distM: r.distM,
    policy: policy || 'default',
    classM: r.per ? { mw: r.per[0], a: r.per[1], b: r.per[2],
                      minor: r.per[3] } : null,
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
