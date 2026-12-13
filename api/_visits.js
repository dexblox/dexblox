// Hitung kunjungan website oleh pembeli (bukan endpoint — diawali "_" jadi di-skip Vercel).
//   GET /api/catalog?visit=1&m=<model hp>  -> dicatat (dipanggil halaman toko 1x per sesi browser, lihat index.html)
//   readVisits() -> dipakai tab Sistem di panel admin (lewat _adminstatus.js)
// Data di Redis:
//   visit:total       jumlah seluruh kunjungan          visit:d:YYYY-MM-DD  kunjungan per hari (WIB, disimpan 60 hari)
//   visit:uniq        HyperLogLog pengunjung unik       visit:recent        100 kunjungan terakhir (IP + perangkat)
//   visit:seen:<hash> penanda 30 menit supaya refresh / spam dari perangkat yang sama tidak dihitung ulang
// Hemat perintah Redis: kunjungan yang dihitung = 5 perintah; kunjungan ganda (≤30 menit) = 1 perintah.
const crypto = require('crypto');
const { kvGet, kvPost, kvZrangeRev } = require('./_kv');
const { clientIp } = require('./_ratelimit');

const BOT = /bot|crawl|spider|slurp|facebookexternalhit|preview|monitor|uptime|headless|lighthouse|pingdom|curl|wget|python-requests|httpclient|axios|node-fetch|vercel/i;
const cleanIp = req => clientIp(req).replace(/[^0-9a-fA-F:.]/g, '').slice(0, 45) || 'tidak diketahui';
const dayKey = ts => new Date((ts || Date.now()) + 7 * 3600 * 1000).toISOString().slice(0, 10);   // hari menurut WIB

// "Android (SM-A525F) · Chrome", "iPhone · Safari", "Windows · Edge", dst.
// model = nama HP dari Client Hints browser (UA Chrome modern menyembunyikannya), opsional.
function uaLabel(ua, model) {
  ua = String(ua || '');
  let os = /Android/i.test(ua) ? 'Android'
    : /iPhone|iPod/i.test(ua) ? 'iPhone'
    : /iPad/i.test(ua) ? 'iPad'
    : /Windows/i.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/i.test(ua) ? 'macOS'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Linux/i.test(ua) ? 'Linux' : 'Perangkat';
  if (os === 'Android') {
    const m = /Android[^;)]*;\s*([^;)]+)/.exec(ua);
    let mod = String(model || '').trim() || (m && m[1].trim()) || '';
    if (mod && mod !== 'K' && !/^Linux/i.test(mod)) os += ' (' + mod.slice(0, 24) + ')';
  }
  const br = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome|CriOS/.test(ua) ? 'Chrome'
    : /Safari/.test(ua) ? 'Safari' : 'Browser';
  return os + ' · ' + br;
}

async function recordVisit(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua || BOT.test(ua)) return res.status(204).end();
    const ip = cleanIp(req);
    const model = String((req.query && req.query.m) || '').replace(/[^\w .\-]/g, '').trim().slice(0, 24);
    const h = crypto.createHash('sha1').update(ip + '|' + ua).digest('hex').slice(0, 16);
    const first = await kvPost(['set', 'visit:seen:' + h, '1', 'nx', 'ex', '1800']);   // null = perangkat ini baru saja dihitung
    if (first) {
      const now = Date.now(), dk = 'visit:d:' + dayKey(now);
      const [total, day] = await Promise.all([
        kvPost(['incr', 'visit:total']),
        kvPost(['incr', dk]),
        kvPost(['pfadd', 'visit:uniq', h]),
        kvPost(['zadd', 'visit:recent', String(now), JSON.stringify({ t: now, ip, l: uaLabel(ua, model) })])
      ]);
      if (Number(day) === 1) await kvPost(['expire', dk, String(60 * 86400)]);
      if (Number(total) % 20 === 0) await kvPost(['zremrangebyrank', 'visit:recent', '0', '-101']);   // sisakan 100 terbaru
    }
  } catch (_) { /* kunjungan gagal dicatat tidak boleh mengganggu pembeli */ }
  return res.status(204).end();
}

async function readVisits() {
  const [total, today, uniq, recent] = await Promise.all([
    kvGet('visit:total'),
    kvGet('visit:d:' + dayKey()),
    kvPost(['pfcount', 'visit:uniq']),
    kvZrangeRev('visit:recent', 0, 29)
  ]);
  const list = (recent || []).map(s => { try { return JSON.parse(s); } catch (_) { return null; } })
    .filter(x => x && x.t).map(x => ({ t: x.t, ip: x.ip, label: x.l }));
  return { total: Number(total) || 0, today: Number(today) || 0, unique: Number(uniq) || 0, recent: list };
}

module.exports = { recordVisit, readVisits, uaLabel, cleanIp };
