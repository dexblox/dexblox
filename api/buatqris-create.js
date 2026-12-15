// Vercel Serverless Function — buat transaksi QRIS via BuatQris Open API.
// Env wajib (Vercel → Settings → Environment Variables):
//   BUATQRIS_ACCOUNT_ID, BUATQRIS_SECRET_TOKEN
// Env opsional: BUATQRIS_FEE_BY ("buyer" | "user", default "buyer"), BUATQRIS_METHOD (mis. qris_two)
const { rateLimit } = require('./_ratelimit');
const { resolveItem } = require('./_catalog');
const { kvPost } = require('./_kv');
const { getOwn, ownActive, createOwn } = require('./_ownqris');

const API = 'https://api.buatqris.site';

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });

  // Batas: 6 pembuatan QR per menit per IP (cegah spam transaksi)
  const rl = await rateLimit(req, 'create', 6, 60);
  if (!rl.ok) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    return res.status(429).json({ success: false, error: 'Terlalu banyak permintaan. Coba lagi ' + rl.retryAfter + ' detik lagi.' });
  }

  const body = typeof req.body === 'string' ? safeJson(req.body) : (req.body || {});
  const orderId = String(body.order_id || '').slice(0, 40);
  const amount = Math.round(Number(body.amount));
  if (!orderId || !Number.isFinite(amount) || amount < 1000 || amount > 5000000)
    return res.status(400).json({ success: false, error: 'Nominal tidak valid (min Rp1.000)' });

  // Harga dicocokkan dengan daftar harga SERVER (bukan angka dari browser).
  // Donasi (item "donasi") bebas nominal; paket lain wajib persis sama dengan harga resmi.
  const itemId = String(body.item || '').slice(0, 60);
  let official = null;
  if (itemId !== 'donasi') {
    official = await resolveItem(itemId);
    if (!official) return res.status(400).json({ success: false, error: 'Paket tidak dikenal. Muat ulang halaman lalu coba lagi.' });
    if (official.price !== amount) {
      return res.status(409).json({ success: false, error: 'Harga paket sudah berubah. Muat ulang halaman untuk melihat harga terbaru.' });
    }
  }

  // QRIS sendiri aktif (Admin → Sistem): pakai QRIS statis milik toko + kode unik, tanpa BuatQris.
  let own = null;
  try { own = await getOwn(); } catch (e) { console.error('getOwn:', e); }
  if (ownActive(own)) {
    try {
      const payment = await createOwn(own, amount);
      if (official) {
        try {
          await kvPost(['SET', 'txnitem:' + payment.txn_id, JSON.stringify({ item: official.id, amount: official.price, produk: official.produk, payTotal: payment.total_payment, uniq: payment.fee }), 'EX', '86400']);
        } catch (e) { console.error('txnitem:', e); }
      }
      return res.status(200).json({ success: true, payment });
    } catch (e) {
      return res.status(502).json({ success: false, error: String((e && e.message) || 'Gagal membuat transaksi').slice(0, 200) });
    }
  }

  const accountId = process.env.BUATQRIS_ACCOUNT_ID;
  const secret = process.env.BUATQRIS_SECRET_TOKEN;
  if (!accountId || !secret) return res.status(500).json({ success: false, error: 'Konfigurasi pembayaran belum lengkap' });

  // Semua transaksi (termasuk donasi): biaya ditanggung pembeli. Permintaan dari browser diabaikan.
  const feeBy = process.env.BUATQRIS_FEE_BY === 'user' ? 'user' : 'buyer';

  const form = new URLSearchParams({
    action: 'api_create_qris',
    account_id: accountId,
    secret_token: secret,
    amount: String(amount),
    description: ('Meng Store ' + orderId).slice(0, 100),
    fee_by: feeBy,
    app_name: 'Meng Store'
  });
  if (process.env.BUATQRIS_METHOD) form.set('qris_method', process.env.BUATQRIS_METHOD);
  if (process.env.BUATQRIS_TEST === '1') form.set('test', '1');

  try {
    const r = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    const j = await r.json();
    if (!j || !j.success || !j.data) {
      return res.status(502).json({ success: false, error: (j && j.message) || 'Gagal membuat transaksi' });
    }
    const d = j.data;
    const total = Number(d.total_amount) || amount;
    // Catat paket resmi untuk transaksi ini; order-save memakainya (bukan teks dari browser).
    if (official) {
      try {
        await kvPost(['SET', 'txnitem:' + String(d.transaction_id), JSON.stringify({ item: official.id, amount: official.price, produk: official.produk }), 'EX', '86400']);
      } catch (e) { console.error('txnitem:', e); }
    }
    return res.status(200).json({
      success: true,
      payment: {
        txn_id: String(d.transaction_id),
        fee: Math.max(total - amount, 0),   // biaya admin + kode unik yang ditanggung pembeli
        total_payment: total,
        payment_number: null,               // BuatQris tidak memberi string QRIS mentah
        qr_image: d.qr_url || d.qris_image || null,
        payment_url: d.payment_url || null,
        expired_at: d.expired_at || null
      }
    });
  } catch (e) {
    return res.status(502).json({ success: false, error: 'Gateway pembayaran tidak merespons' });
  }
};

function safeJson(s) { try { return JSON.parse(s); } catch (_) { return {}; } }
