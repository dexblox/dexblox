// GET/POST /api/order-list  (header x-admin-pass)  ->  { orders: [...], stats: {...} }
const { kvGet, kvZrem, kvZrangeRev, kvUsage } = require('./_kv');
const { isAdmin, makeSession, refreshOrder } = require('./_orders');
const { rateLimit } = require('./_ratelimit');
const { registerDevice, unregisterDevice, statusHandler } = require('./_adminstatus');
const { getOwn, saveSettings, summary } = require('./_ownqris');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method tidak diizinkan' });

  const rl = await rateLimit(req, 'olist', 30, 60);
  if (!rl.ok) return res.status(429).json({ error: 'Terlalu banyak permintaan' });
  if (!isAdmin(req)) return res.status(401).json({ error: 'Password admin salah' });

  // GET /api/order-list?status=1 -> status sistem (hijau/merah) + daftar perangkat login admin (lihat _adminstatus.js)
  if (req.query && req.query.status) return statusHandler(req, res);

  // GET /api/order-list?logout=1 -> hapus perangkat ini dari daftar perangkat login
  if (req.query && req.query.logout) {
    try { await unregisterDevice(req); } catch (_) {}
    return res.status(200).json({ ok: true });
  }

  // GET  /api/order-list?ownqris=1                  -> pengaturan QRIS sendiri (aktif? nama merchant)
  // POST /api/order-list?ownqris=1 {qris?, enabled?} -> simpan; respons memuat pratinjau QR Rp1.000 untuk dites dengan scan
  if (req.query && req.query.ownqris) {
    try {
      if (req.method === 'POST') {
        const b = (req.body && typeof req.body === 'object') ? req.body : {};
        return res.status(200).json({ success: true, own: await saveSettings(b) });
      }
      return res.status(200).json({ own: summary(await getOwn(), true) });
    } catch (e) { return res.status(400).json({ success: false, error: String((e && e.message) || e).slice(0, 240) }); }
  }

  // GET /api/order-list?usage=1 -> pemakaian Redis (memori, kunci, perintah bulan ini); dipanggil manual dari panel admin
  if (req.query && req.query.usage) {
    try { return res.status(200).json({ usage: await kvUsage() }); }
    catch (e) { return res.status(500).json({ error: 'Gagal membaca pemakaian: ' + String((e && e.message) || e).slice(0, 200) }); }
  }

  try {
    const ids = (await kvZrangeRev('orders:index', 0, 199)) || []; // 200 pesanan terbaru
    let gatewayBudget = 12; // batasi jumlah cek ke BuatQris per permintaan
    const records = await Promise.all(ids.map(async (id) => {
      const rec = await kvGet(`order:${id}`);
      if (!rec) { try { await kvZrem('orders:index', id); } catch (_) {} return null; }
      if (rec.status === 'expired') return refreshOrder(rec);   // hanya merapikan riwayat yang sudah > 7 hari
      if (rec.status === 'unpaid') {
        const allow = gatewayBudget > 0; if (allow) gatewayBudget--;
        return refreshOrder(rec, { allowGateway: allow });
      }
      return rec;
    }));

    const orders = records.filter(Boolean);
    const stats = { total: orders.length, unpaid: 0, paid: 0, done: 0, cancel: 0, expired: 0, revenue: 0, revenueToday: 0 };
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    for (const o of orders) {
      if (stats[o.status] != null) stats[o.status]++;
      if (o.status === 'paid' || o.status === 'done') {
        stats.revenue += Number(o.amount) || 0;
        if ((o.paidAt || o.createdAt) >= startOfDay.getTime()) stats.revenueToday += Number(o.amount) || 0;
      }
    }
    const out = { orders, stats };
    if (req.query && req.query.login) {
      out.session = makeSession(); // login baru -> beri token sesi (30 hari)
      try { await registerDevice(req, out.session); } catch (e) { console.error('registerDevice:', e); } // catat perangkat + IP
    }
    return res.status(200).json(out);
  } catch (e) {
    console.error('order-list:', e);
    return res.status(500).json({ error: 'Gagal mengambil daftar pesanan: ' + String((e && e.message) || e).slice(0, 220) });
  }
};
