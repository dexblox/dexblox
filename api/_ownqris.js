// QRIS sendiri (mis. GoPay Merchant): QRIS statis diubah jadi QRIS dinamis bernominal + KODE UNIK per pesanan.
// Bukan endpoint (diawali "_" jadi di-skip Vercel). Dipakai oleh:
//   buatqris-create.js  -> createOwn()      membuat transaksi (txn_id "OWN-...")
//   buatqris-status.js  -> status "OWN-..." dibaca dari pesanan di server (admin menandai "Sudah bayar")
//   order-list.js       -> ?ownqris=1       pengaturan admin (simpan QRIS statis, aktif/nonaktif)
// Pengaturan disimpan di Redis `pay:own` = { enabled, qris, name, city, updatedAt }.
//
// Cara kerja nominal: total = harga + kode unik (1–999). Kode dikunci di Redis selama pesanan aktif
// (`ownq:amt:<total>`) sehingga tidak ada dua pesanan belum-bayar dengan total yang sama; admin tinggal
// mencocokkan nominal di notifikasi GoPay dengan nominal di daftar pesanan.
const crypto = require('crypto');
const { kvGet, kvSet, kvPost } = require('./_kv');
const { qrSvgDataUri } = require('./_qr');

const SETTING_KEY = 'pay:own';
const TTL_MIN = 30;            // sama dengan UNPAID_TTL pesanan
const MAX_AMOUNT = 10000000;   // batas QRIS per transaksi

// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) — dipakai tag 63 pada QRIS/EMV
function crc16(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function parseTlv(s) {
  const out = []; let i = 0;
  while (i < s.length) {
    const tag = s.slice(i, i + 2), lenTxt = s.slice(i + 2, i + 4);
    if (!/^\d\d$/.test(tag) || !/^\d\d$/.test(lenTxt)) throw new Error('Format QRIS tidak valid (struktur tag rusak)');
    const len = parseInt(lenTxt, 10), val = s.substr(i + 4, len);
    if (val.length !== len) throw new Error('Format QRIS tidak valid (panjang data tidak cocok)');
    out.push([tag, val]); i += 4 + len;
  }
  return out;
}
const tlv = (t, v) => t + String(v.length).padStart(2, '0') + v;

// Periksa teks QRIS statis. Return { payload, name, city, isStatic } atau lempar Error berpesan Indonesia.
function validateQris(raw) {
  const p = String(raw || '').replace(/[\r\n\t]/g, '').trim();   // spasi di tengah (mis. nama merchant) harus dipertahankan
  if (p.length < 60 || p.length > 700) throw new Error('Teks QRIS tidak valid (panjang tidak wajar). Salin seluruh teks hasil scan QR, diawali 000201');
  if (!p.startsWith('000201')) throw new Error('Teks QRIS harus diawali 000201. Ini bukan isi QRIS.');
  if (!/6304[0-9A-Fa-f]{4}$/.test(p)) throw new Error('Teks QRIS tidak lengkap (bagian akhir 6304xxxx tidak ada)');
  if (crc16(p.slice(0, -4)) !== p.slice(-4).toUpperCase()) throw new Error('Kode pengaman (CRC) QRIS tidak cocok. Pastikan teks disalin utuh tanpa ada yang terpotong.');
  const items = parseTlv(p), get = t => (items.find(x => x[0] === t) || [])[1] || '';
  const method = get('01');
  if (method !== '11' && method !== '12') throw new Error('Jenis QRIS tidak dikenali');
  return { payload: p.slice(0, -4) + p.slice(-4).toUpperCase(), name: get('59'), city: get('60'), isStatic: method === '11' };
}

// QRIS statis -> dinamis dengan nominal tertentu (rupiah bulat)
function toDynamic(payload, amount) {
  amount = Math.round(Number(amount));
  if (!Number.isFinite(amount) || amount < 1 || amount > MAX_AMOUNT) throw new Error('Nominal tidak valid');
  const items = parseTlv(payload).filter(([t]) => t !== '63' && t !== '54');
  items.forEach(x => { if (x[0] === '01') x[1] = '12'; });          // 11 = statis, 12 = dinamis
  let at = items.findIndex(x => x[0] === '53'); at = at >= 0 ? at + 1 : items.findIndex(x => x[0] > '54');
  if (at < 0) at = items.length;
  items.splice(at, 0, ['54', String(amount)]);                       // tag 54 = nominal transaksi
  const body = items.map(x => tlv(x[0], x[1])).join('') + '6304';
  return body + crc16(body);
}

async function getOwn() {
  const s = await kvGet(SETTING_KEY);
  return s && typeof s === 'object' ? s : null;
}
const ownActive = s => !!(s && s.enabled && s.qris);

// Kunci total (harga + kode unik 1–999) supaya unik di antara pesanan yang masih aktif
async function reserveTotal(price, txnId) {
  const ttl = String((TTL_MIN + 5) * 60);
  const tried = new Set();
  for (let n = 0; n < 20; n++) {
    let code; do { code = crypto.randomInt(1, 1000); } while (tried.has(code) && tried.size < 999);
    tried.add(code);
    const total = price + code;
    if (total > MAX_AMOUNT) continue;
    const ok = await kvPost(['set', 'ownq:amt:' + total, txnId, 'nx', 'ex', ttl]);
    if (ok) return { code, total };
  }
  throw new Error('Sedang banyak transaksi dengan nominal serupa. Coba lagi sebentar.');
}

// Buat transaksi QRIS sendiri. Return objek `payment` dengan bentuk yang sama seperti respons BuatQris.
async function createOwn(own, price) {
  const txnId = 'OWN-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
  const { code, total } = await reserveTotal(price, txnId);
  const dyn = toDynamic(own.qris, total);
  return {
    txn_id: txnId,
    fee: code,                       // di layar pembeli tampil sebagai "Kode Unik"
    total_payment: total,
    payment_number: null,
    qr_image: qrSvgDataUri(dyn, 'M'),
    payment_url: null,
    expired_at: new Date(Date.now() + TTL_MIN * 60000).toISOString(),
    own: true
  };
}

// Simpan pengaturan dari admin. body: { qris?: string, enabled?: boolean }. Return ringkasan + pratinjau QR Rp1.000.
async function saveSettings(body) {
  const cur = (await getOwn()) || {};
  const next = { enabled: !!cur.enabled, qris: cur.qris || '', name: cur.name || '', city: cur.city || '' };
  if (typeof body.qris === 'string' && body.qris.trim()) {
    const v = validateQris(body.qris);
    next.qris = v.payload; next.name = v.name; next.city = v.city;
  }
  if (typeof body.enabled === 'boolean') {
    if (body.enabled && !next.qris) throw new Error('Isi dulu teks QRIS sebelum mengaktifkan.');
    next.enabled = body.enabled;
  }
  next.updatedAt = Date.now();
  await kvSet(SETTING_KEY, next);
  return summary(next, true);
}

function summary(s, withPreview) {
  s = s || {};
  const out = { enabled: !!(s.enabled && s.qris), hasQris: !!s.qris, name: s.name || '', city: s.city || '', updatedAt: s.updatedAt || null };
  if (withPreview && s.qris) { try { out.preview = qrSvgDataUri(toDynamic(s.qris, 1000), 'M'); } catch (_) {} }
  return out;
}

module.exports = { crc16, parseTlv, validateQris, toDynamic, getOwn, ownActive, createOwn, saveSettings, summary };
