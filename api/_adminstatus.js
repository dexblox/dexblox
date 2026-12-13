// Status sistem + daftar perangkat login admin (bukan endpoint — diawali "_" jadi di-skip Vercel).
// Dipanggil dari api/order-list.js:
//   GET /api/order-list?status=1   -> cek semua sistem + daftar perangkat yang sedang login
//   GET /api/order-list?login=1    -> mencatat perangkat baru (registerDevice)
//   GET /api/order-list?logout=1   -> menghapus perangkat ini dari daftar (unregisterDevice)
// Semua butuh header x-admin-pass (sudah dicek di order-list.js).
//
// Perangkat dicatat di Redis: admin:dev:<id> (kedaluwarsa otomatis bersama sesi 30 hari) + indeks admin:devices.
// <id> = 16 karakter pertama tanda tangan token sesi, jadi satu token = satu perangkat. Tidak dikirim ke browser.
const { kvGet, kvPost, kvZadd, kvZrem, kvZrangeRev, kvDel } = require('./_kv');
const { clientIp } = require('./_ratelimit');

const IDX = 'admin:devices';
const DEV = id => 'admin:dev:' + id;
const MAX_LIST = 50;

function parseSession(tok) {
  const m = /^s1\.(\d{10,15})\.([a-f0-9]{64})$/.exec(String(tok || ''));
  return m ? { exp: Number(m[1]), id: m[2].slice(0, 16) } : null;
}
const tokenOf = req => String(req.headers['x-admin-pass'] || '');
const cleanIp = req => clientIp(req).replace(/[^0-9a-fA-F:.]/g, '').slice(0, 45) || 'tidak diketahui';

// "Android (SM-A525F) · Chrome", "Windows · Edge", dst.
function uaLabel(ua) {
  ua = String(ua || '');
  let os = /Android/i.test(ua) ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua) ? 'iOS'
    : /Windows/i.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/i.test(ua) ? 'macOS'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Linux/i.test(ua) ? 'Linux' : 'Perangkat';
  if (os === 'Android') {
    const m = /Android[^;)]*;\s*([^;)]+)/.exec(ua);
    const model = m && m[1].trim();
    if (model && model !== 'K' && !/^Linux/i.test(model)) os += ' (' + model.slice(0, 24) + ')';
  }
  const br = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome|CriOS/.test(ua) ? 'Chrome'
    : /Safari/.test(ua) ? 'Safari' : 'Browser';
  return os + ' · ' + br;
}

async function saveDevice(rec) {
  const ttl = Math.max(60, Math.floor((rec.exp - Date.now()) / 1000));
  await kvPost(['set', DEV(rec.id), JSON.stringify(rec), 'ex', String(ttl)]);
}

// Catat perangkat dari token sesi. legacy = true bila sesinya dibuat sebelum fitur ini ada.
async function registerDevice(req, token, legacy) {
  const s = parseSession(token); if (!s) return null;
  const now = Date.now(), ip = cleanIp(req);
  const rec = {
    id: s.id, ip, lastIp: ip,
    label: uaLabel(req.headers['user-agent']),
    createdAt: now, lastSeen: now, exp: s.exp, legacy: !!legacy
  };
  await saveDevice(rec);
  await kvZadd(IDX, now, s.id);
  return rec;
}

async function unregisterDevice(req) {
  const s = parseSession(tokenOf(req)); if (!s) return;
  await kvDel(DEV(s.id));
  await kvZrem(IDX, s.id);
}

async function listDevices(currentId) {
  const ids = (await kvZrangeRev(IDX, 0, MAX_LIST - 1)) || [];
  const now = Date.now();
  const recs = await Promise.all(ids.map(async id => {
    const r = await kvGet(DEV(id));
    if (!r || typeof r !== 'object' || !(r.exp > now)) { try { await kvZrem(IDX, id); } catch (_) {} return null; }
    return r;
  }));
  return recs.filter(Boolean)
    .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
    .map(r => ({
      ip: r.lastIp || r.ip, loginIp: r.ip, label: r.label,
      createdAt: r.createdAt, lastSeen: r.lastSeen,
      legacy: !!r.legacy, current: r.id === currentId
    }));
}

/* ── Pengecekan sistem ───────────────────────────────────────────────── */
async function timed(key, name, fn) {
  const t0 = Date.now();
  try { return { key, name, ok: true, detail: String(await fn()), ms: Date.now() - t0 }; }
  catch (e) { return { key, name, ok: false, detail: String((e && e.message) || e).slice(0, 200), ms: Date.now() - t0 }; }
}

function runChecks() {
  return Promise.all([
    timed('api', 'Server API', async () => 'Berjalan · Node ' + process.version),

    timed('redis', 'Database (Redis / KV)', async () => {
      await kvGet('health:ping');            // 1 perintah GET; error bila env KV kosong / Redis tidak terjangkau
      return 'Terhubung';
    }),

    timed('buatqris', 'Pembayaran QRIS (BuatQris)', async () => {
      if (!process.env.BUATQRIS_ACCOUNT_ID || !process.env.BUATQRIS_SECRET_TOKEN)
        throw new Error('BUATQRIS_ACCOUNT_ID / BUATQRIS_SECRET_TOKEN belum diisi di Vercel');
      const r = await fetch('https://api.buatqris.site', { signal: AbortSignal.timeout(6000) });
      if (r.status >= 500) throw new Error('Server BuatQris membalas HTTP ' + r.status);
      return 'Kunci terisi · server BuatQris terjangkau';
    }),

    timed('roblox', 'Roblox API (cek username / avatar)', async () => {
      const r = await fetch('https://users.roblox.com/v1/users/1', { signal: AbortSignal.timeout(6000) });
      if (r.status === 429) return 'Terjangkau (dibatasi sementara oleh Roblox)';
      if (!r.ok) throw new Error('Roblox membalas HTTP ' + r.status);
      return 'Terjangkau';
    }),

    timed('media', 'Penyimpanan Media', async () =>
      process.env.BLOB_READ_WRITE_TOKEN ? 'Vercel Blob aktif' : 'Memakai cadangan Redis (maks 700 KB per file)')
  ]);
}

async function statusHandler(req, res) {
  try {
    const token = tokenOf(req), s = parseSession(token);

    // Perangkat yang sedang membuka tab ini: perbarui "terakhir aktif" / IP, atau catat bila belum ada
    // (sesi yang dibuat sebelum fitur ini ada akan muncul di sini pada saat pertama membuka tab Sistem).
    let devices = [], devErr = null;
    const [systems] = await Promise.all([
      runChecks(),
      (async () => {
        try {
          if (s) {
            const cur = await kvGet(DEV(s.id));
            if (cur && typeof cur === 'object') {
              cur.lastSeen = Date.now(); cur.lastIp = cleanIp(req);
              await saveDevice(cur);
            } else {
              await registerDevice(req, token, true);
            }
          }
          devices = await listDevices(s && s.id);
        } catch (e) { devErr = String((e && e.message) || e).slice(0, 160); }
      })()
    ]);

    res.status(200).json({
      checkedAt: Date.now(),
      ok: systems.every(x => x.ok),
      systems,
      devices: { count: devices.length, list: devices, error: devErr }
    });
  } catch (e) {
    res.status(500).json({ error: 'Gagal memeriksa sistem: ' + String((e && e.message) || e).slice(0, 200) });
  }
}

module.exports = { registerDevice, unregisterDevice, statusHandler };
