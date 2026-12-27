// Gir appen siste AIS-posisjon for bilferjene som brukes på Vassøy-sambandet.
// Henter fra BarentsWatch/Kystverket. Tar ikke imot noe fra brukeren, og svarer bare på disse båtene.
const FERRIES = [259551000 /* Rygerbuen */, 257273400 /* Rygerfjell */];
const ORIGIN = "https://trondaa05.github.io";
const CACHE_MS = 10000;

let token = null, tokenEnds = 0;
let last = null, lastAt = 0;

async function getToken(env) {
  if (token && Date.now() < tokenEnds) return token;
  // Tåler mellomrom fra innliming, og en klient-ID som er limt inn i URL-kodet form
  let id = env.AIS_CLIENT_ID.trim();
  if (/%(40|3a)/i.test(id)) id = decodeURIComponent(id);
  const r = await fetch("https://id.barentswatch.no/connect/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials", scope: "ais",
      client_id: id, client_secret: env.AIS_CLIENT_SECRET.trim(),
    }),
  });
  if (!r.ok) {
    // Bare feilkoden fra BarentsWatch (f.eks. invalid_client), aldri nøklene
    const code = String((await r.json().catch(() => ({}))).error || "").replace(/[^a-z_]/g, "");
    throw new Error(`token ${r.status} ${code}${id.includes(":") ? "" : ", klient-ID mangler kolon"}`);
  }
  const j = await r.json();
  token = j.access_token;
  tokenEnds = Date.now() + (j.expires_in - 60) * 1000;
  return token;
}

async function positions(env) {
  if (last && Date.now() - lastAt < CACHE_MS) return last;
  const r = await fetch("https://live.ais.barentswatch.no/v1/latest/combined", {
    method: "POST",
    headers: { Authorization: "Bearer " + (await getToken(env)), "Content-Type": "application/json" },
    body: JSON.stringify({ mmsi: FERRIES }),
  });
  if (r.status === 401) token = null;
  if (!r.ok) throw new Error("ais " + r.status);
  last = (await r.json())
    .filter((v) => FERRIES.includes(v.mmsi) && v.latitude != null && v.longitude != null)
    .map((v) => ({
      mmsi: v.mmsi, name: v.name, lat: v.latitude, lon: v.longitude,
      knots: v.speedOverGround ?? null, course: v.courseOverGround ?? v.trueHeading ?? null, time: v.msgtime,
    }));
  lastAt = Date.now();
  return last;
}

// ---- Faktiske turer, regnet ut fra ferjas spor siste døgn ----
const QUAYS = { V: [58.998375, 5.782465], S: [58.97212, 5.740109] };
const AT_QUAY_M = 110; // ferja ligger 30-60 m fra kaipunktet, reserveferja ligger fortøyd 150 m unna
const TRIPS_CACHE_MS = 30000;
let lastTrips = null, lastTripsAt = 0;

function quayOf(p) {
  if (p.knots > 1.6) return null;
  for (const k in QUAYS) {
    const q = QUAYS[k];
    if (Math.hypot((p.lat - q[0]) * 111320, (p.lon - q[1]) * 57400) < AT_QUAY_M) return k;
  }
  return null;
}

// Punktene kommer omtrent hvert minutt. Avgang og ankomst settes midt mellom punktene før og etter.
export function findTrips(pts) {
  const trips = [];
  let quay = null, open = null, prev = null;
  for (const p of pts) {
    const q = quayOf(p);
    if (q) {
      if (open) {
        if (q !== open.from) trips.push({ ...open, arr: Math.round((prev.t + p.t) / 2) });
        open = null;
      }
      quay = q;
    } else if (quay && prev) {
      open = { from: quay, dep: Math.round((prev.t + p.t) / 2) };
      quay = null;
    }
    prev = p;
  }
  if (open) trips.push({ ...open, arr: null });
  return { trips, at: quay, seen: prev ? prev.t : 0 };
}

async function track(env, mmsi) {
  const r = await fetch("https://historic.ais.barentswatch.no/v1/historic/trackslast24hours/" + mmsi, {
    headers: { Authorization: "Bearer " + (await getToken(env)) },
  });
  if (r.status === 401) token = null;
  if (!r.ok) throw new Error("spor " + r.status);
  return (await r.json())
    .filter((v) => v.latitude != null && v.longitude != null)
    .map((v) => ({ t: Math.round(new Date(v.msgtime) / 1000), lat: v.latitude, lon: v.longitude, knots: v.speedOverGround || 0 }))
    .sort((a, b) => a.t - b.t);
}

// Tider er sekunder siden 1970. "now" er ferja som sist gikk en tur.
async function ferryTrips(env) {
  if (lastTrips && Date.now() - lastTripsAt < TRIPS_CACHE_MS) return lastTrips;
  const all = await Promise.all(FERRIES.map(async (m) => ({ mmsi: m, ...findTrips(await track(env, m)) })));
  const active = all.filter((v) => v.trips.length).sort((a, b) => b.trips.at(-1).dep - a.trips.at(-1).dep)[0];
  lastTrips = {
    trips: all.flatMap((v) => v.trips).sort((a, b) => a.dep - b.dep),
    now: active ? { mmsi: active.mmsi, at: active.at, seen: active.seen } : null,
  };
  lastTripsAt = Date.now();
  return lastTrips;
}

export default {
  async fetch(req, env) {
    const headers = { "Access-Control-Allow-Origin": ORIGIN, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    if (req.method !== "GET") return new Response('{"error":"method"}', { status: 405, headers });
    if (!env.AIS_CLIENT_ID || !env.AIS_CLIENT_SECRET) return new Response('{"error":"nøkler mangler"}', { status: 503, headers });
    try {
      if (new URL(req.url).pathname === "/turer") return new Response(JSON.stringify(await ferryTrips(env)), { headers });
      return new Response(JSON.stringify(await positions(env)), { headers });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e.message) }), { status: 502, headers });
    }
  },
};
