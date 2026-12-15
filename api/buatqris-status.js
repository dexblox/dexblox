// Vercel Serverless Function — cek status transaksi BuatQris.
// Catatan: BuatQris membatasi 1 cek / 20 detik per transaksi (HTTP 429 + retry_after).
const { rateLimit } = require('./_ratelimit');
const { kvGet, kvSet } = require('./_kv');

const API = 'https://api.buatqris.site';

module.exports = async function handler(req, res) {
  // Batas: 20 cek status per menit per IP
  const rl = await rateLimit(req, 'status', 20, 60);
  if (!rl.ok) return res.status(200).json({ transaction: { status: 'pending' }, retry_after: rl.retryAfter });

  const txnId = String((req.query && req.query.txn_id) || '').trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(txnId)) return res.status(400).json({ error: 'txn_id tidak valid' });

  // QRIS sendiri (OWN-...): tidak ada gateway. Lunas = admin sudah menandai pesanan "Sudah bayar" (status paid/done).
  if (txnId.startsWith('OWN-')) {
    let st = 'pending';
    try {
      const orderId = await kvGet(`txn:${txnId}`);
      const rec = orderId ? await kvGet(`order:${orderId}`) : null;
      if (rec && (rec.status === 'paid' || rec.status === 'done')) st = 'completed';
      else if (rec && rec.status === 'expired') st = 'expired';
      else if (rec && rec.status === 'cancel') st = 'cancelled';
    } catch (_) { /* KV bermasalah: anggap belum lunas */ }
    return res.status(200).json({ transaction: { status: st, raw_status: st } });
  }

  const accountId = process.env.BUATQRIS_ACCOUNT_ID;
  const secret = process.env.BUATQRIS_SECRET_TOKEN;
  if (!accountId || !secret) return res.status(500).json({ error: 'Konfigurasi pembayaran belum lengkap' });

  const form = new URLSearchParams({
    action: 'api_check_status',
    account_id: accountId,
    secret_token: secret,
    transaction_id: txnId
  });

  try {
    const r = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    const j = await r.json();

    if (r.status === 429 || (j && j.error === 'rate_limited')) {
      return res.status(200).json({ transaction: { status: 'pending' }, retry_after: Number(j && j.retry_after) || 20 });
    }
    if (!j || !j.success || !j.data) {
      return res.status(200).json({ transaction: { status: 'pending' } });
    }
    const st = String(j.data.status || 'pending');

    // Pembayaran lunas -> tandai pesanan "paid" di server (sumber kebenaran, bukan browser pembeli)
    if (st === 'success') {
      try {
        const orderId = await kvGet(`txn:${txnId}`);
        if (orderId) {
          const rec = await kvGet(`order:${orderId}`);
          if (rec && rec.status === 'unpaid') {
            rec.status = 'paid'; rec.paidAt = Date.now();
            await kvSet(`order:${orderId}`, rec);
          }
        }
      } catch (_) { /* KV bermasalah: pembeli tetap dianggap lunas di browser */ }
    }
    // Frontend memakai status 'completed' sebagai tanda lunas.
    return res.status(200).json({
      transaction: { status: st === 'success' ? 'completed' : st, raw_status: st }
    });
  } catch (e) {
    return res.status(200).json({ transaction: { status: 'pending' } });
  }
};
