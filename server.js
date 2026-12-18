import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, CATEGORIES, ORDER_STATUS, VEHICLES, hashPassword, verifyPassword, seedIfEmpty } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3000;
const FEE_PERCENT = Number(process.env.PLATFORM_FEE_PERCENT ?? 5); // عمولة المنصة على قيمة المنتجات
const TZ_OFFSET_MS = 3 * 3600 * 1000; // توقيت السعودية UTC+3
const SLOT_HOURS = 2;

if (process.env.SEED !== '0' && seedIfEmpty()) {
  console.log('تمت إضافة بيانات تجريبية (حسابات الأسر: *@demo.sa، كلمة المرور demo1234)');
}

// ---------------- أدوات مساعدة ----------------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg, status = 400) => new HttpError(status, msg);

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v));
const intIn = (v, min, max) => {
  const n = num(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};
const round2 = (n) => Math.round(n * 100) / 100;
const phoneOk = (p) => /^\+?\d{9,15}$/.test(p);
const normPhone = (p) => str(p, 20).replace(/[\s\-()]/g, '');
const timeOk = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const pad = (n) => String(n).padStart(2, '0');
const fromMin = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

// "الآن" بتوقيت الرياض ممثلاً كحقول UTC
const nowRiyadh = () => new Date(Date.now() + TZ_OFFSET_MS);
const dateStr = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

function genSlots(f) {
  const out = [];
  const end = toMin(f.slot_end);
  for (let s = toMin(f.slot_start); s + SLOT_HOURS * 60 <= end; s += SLOT_HOURS * 60) {
    out.push({ start: s, value: `${fromMin(s)}-${fromMin(s + SLOT_HOURS * 60)}` });
  }
  return out;
}

const ACTIVE_STATUSES = "('new','accepted','preparing','ready','on_the_way','delivered')";
function usedCapacity(familyId, date) {
  return db.prepare(`SELECT COUNT(*) c FROM orders WHERE family_id=? AND scheduled_date=? AND status IN ${ACTIVE_STATUSES}`).get(familyId, date).c;
}

// أيام الحجز المتاحة لأسرة (14 يوم قادمة) بناءً على ساعات التجهيز المطلوبة
function buildAvailability(f, leadHours) {
  const lead = Math.max(leadHours, f.min_lead_hours);
  const earliestMs = Date.now() + TZ_OFFSET_MS + lead * 3600 * 1000;
  const days = new Set(f.working_days.split(',').filter(Boolean).map(Number));
  const slots = genSlots(f);
  const today = nowRiyadh();
  const out = [];
  for (let i = 0; i < 14; i++) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
    const ds = dateStr(d);
    const working = days.has(d.getUTCDay());
    const remaining = Math.max(0, f.daily_capacity - usedCapacity(f.id, ds));
    const daySlots = slots.map((s) => {
      const slotMs = d.getTime() + s.start * 60000;
      return { value: s.value, ok: working && remaining > 0 && slotMs >= earliestMs };
    });
    out.push({ date: ds, weekday: d.getUTCDay(), working, remaining, full: working && remaining === 0, slots: daySlots });
  }
  return out;
}

function publicFamily(f, extra = {}) {
  return {
    id: f.id, name: f.name, category: f.category, category_label: CATEGORIES[f.category]?.label,
    city: f.city, bio: f.bio, emoji: f.emoji, color: f.color,
    allows_pickup: !!f.allows_pickup, allows_delivery: !!f.allows_delivery, delivery_fee: f.delivery_fee,
    is_open: !!f.is_open, min_lead_hours: f.min_lead_hours, working_days: f.working_days,
    slot_start: f.slot_start, slot_end: f.slot_end, ...extra,
  };
}

function ratingOf(familyId) {
  const r = db.prepare('SELECT COUNT(*) n, AVG(rating) a FROM reviews WHERE family_id=?').get(familyId);
  return { rating_count: r.n, rating_avg: r.n ? Math.round(r.a * 10) / 10 : null };
}

function orderWithItems(o) {
  const items = db.prepare('SELECT product_id, name, price, qty FROM order_items WHERE order_id=?').all(o.id);
  const driver = o.driver_id ? db.prepare('SELECT id,name,phone,vehicle FROM drivers WHERE id=?').get(o.driver_id) : null;
  return { ...o, items, driver };
}

// ---------------- الجلسات ----------------
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
// أسماء الكوكيز ومدة الجلسة (بالساعات) لكل دور: أسرة / مندوب / أدمن
const COOKIE = { family: 'sid', driver: 'dsid', admin: 'asid' };
const TTL_H = { family: 720, driver: 720, admin: 12 };
function getSession(req, role) {
  const token = parseCookies(req)[COOKIE[role]];
  if (!token) return null;
  return db.prepare("SELECT ref_id FROM auth_sessions WHERE token=? AND role=? AND created_at > datetime('now', ?)").get(token, role, `-${TTL_H[role]} hours`) || null;
}
const getFamily = (req) => { const x = getSession(req, 'family'); return x ? db.prepare('SELECT * FROM families WHERE id=?').get(x.ref_id) || null : null; };
const getDriver = (req) => { const x = getSession(req, 'driver'); return x ? db.prepare('SELECT * FROM drivers WHERE id=?').get(x.ref_id) || null : null; };
const getAdmin = (req) => getSession(req, 'admin');
function startSession(req, res, role, refId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO auth_sessions (token, role, ref_id) VALUES (?,?,?)').run(token, role, refId);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE[role]}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${TTL_H[role] * 3600}${secure}`);
}
function endSession(c, role) {
  const token = parseCookies(c.req)[COOKIE[role]];
  if (token) db.prepare('DELETE FROM auth_sessions WHERE token=?').run(token);
  c.res.setHeader('Set-Cookie', `${COOKIE[role]}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

// ---------------- تحديد المعدل (بسيط، في الذاكرة) ----------------
const hits = new Map();
function rateLimit(req, key, max, windowMs) {
  const ip = req.headers['x-forwarded-for']?.split(',').pop().trim() || req.socket.remoteAddress;
  const k = `${key}:${ip}`;
  const now = Date.now();
  const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) throw bad('محاولات كثيرة، حاول بعد قليل', 429);
  arr.push(now);
  hits.set(k, arr);
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

// ---------------- المسارات ----------------
const routes = [];
const route = (method, p, handler, opts = {}) =>
  routes.push({ method, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, auth: opts.auth || false });

route('GET', '/api/meta', () => ({ categories: CATEGORIES, fee_percent: FEE_PERCENT, vehicles: VEHICLES, statuses: ORDER_STATUS }));

// --- حسابات الأسر ---
route('POST', '/api/auth/register', (c) => {
  rateLimit(c.req, 'register', 10, 3600e3);
  const b = c.body;
  const email = str(b.email, 120).toLowerCase();
  const password = typeof b.password === 'string' ? b.password : '';
  const name = str(b.name, 60), city = str(b.city, 40), bio = str(b.bio, 500);
  const phone = normPhone(b.phone), category = str(b.category, 20);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad('البريد الإلكتروني غير صحيح');
  if (password.length < 8) throw bad('كلمة المرور لازم تكون 8 خانات على الأقل');
  if (name.length < 2) throw bad('اكتب اسم الأسرة / المشروع');
  if (!CATEGORIES[category]) throw bad('اختر نوع النشاط');
  if (city.length < 2) throw bad('اكتب المدينة');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (db.prepare('SELECT 1 FROM families WHERE email=?').get(email)) throw bad('هذا البريد مسجّل من قبل', 409);
  const colors = ['#b5541c', '#c2487a', '#d99a1e', '#6b4a8c', '#2f7d7a', '#3f7d3a'];
  const r = db.prepare(`INSERT INTO families (email,password_hash,name,category,city,bio,phone,emoji,color,approval)
    VALUES (?,?,?,?,?,?,?,?,?,'pending')`).run(email, hashPassword(password), name, category, city, bio, phone,
    CATEGORIES[category].emoji, colors[Math.floor(Math.random() * colors.length)]);
  startSession(c.req, c.res, 'family', r.lastInsertRowid);
  return { ok: true, id: Number(r.lastInsertRowid) };
});

route('POST', '/api/auth/login', (c) => {
  rateLimit(c.req, 'login', 15, 15 * 60e3);
  const email = str(c.body.email, 120).toLowerCase();
  const password = typeof c.body.password === 'string' ? c.body.password : '';
  const f = db.prepare('SELECT * FROM families WHERE email=?').get(email);
  if (!f || !verifyPassword(password, f.password_hash)) throw bad('البريد أو كلمة المرور غير صحيحة', 401);
  startSession(c.req, c.res, 'family', f.id);
  return { ok: true };
});

route('POST', '/api/auth/logout', (c) => { endSession(c, 'family'); return { ok: true }; });

route('GET', '/api/me', (c) => {
  const f = getFamily(c.req);
  return f ? { family: { ...publicFamily(f), email: f.email, phone: f.phone, approval: f.approval, suspended: !!f.suspended } } : { family: null };
});

// --- تصفح الأسر ---
route('GET', '/api/families', (c) => {
  const { category, city, q } = c.query;
  const where = ["approval='approved' AND suspended=0"], args = [];
  if (category && CATEGORIES[category]) { where.push('category=?'); args.push(category); }
  if (city) { where.push('city=?'); args.push(city); }
  if (q) { where.push('(name LIKE ? OR bio LIKE ? OR id IN (SELECT family_id FROM products WHERE name LIKE ?))'); const l = `%${q.slice(0, 40)}%`; args.push(l, l, l); }
  const rows = db.prepare(`SELECT * FROM families WHERE ${where.join(' AND ')} ORDER BY is_open DESC, id`).all(...args);
  const cities = db.prepare("SELECT DISTINCT city FROM families WHERE approval='approved' AND suspended=0 ORDER BY city").all().map((r) => r.city);
  return {
    cities,
    families: rows.map((f) => publicFamily(f, {
      ...ratingOf(f.id),
      cover: db.prepare('SELECT id,image_v FROM products WHERE family_id=? AND available=1 AND image_v>0 ORDER BY id LIMIT 1').get(f.id) || null,
      product_count: db.prepare('SELECT COUNT(*) c FROM products WHERE family_id=? AND available=1').get(f.id).c,
    })),
  };
});

route('GET', '/api/families/:id', (c) => {
  const f = db.prepare("SELECT * FROM families WHERE id=? AND approval='approved' AND suspended=0").get(c.params.id);
  if (!f) throw bad('الأسرة غير موجودة', 404);
  const products = db.prepare('SELECT id,name,description,price,emoji,prep_hours,image_v FROM products WHERE family_id=? AND available=1 ORDER BY id').all(f.id);
  const reviews = db.prepare('SELECT customer_name,rating,comment,created_at FROM reviews WHERE family_id=? ORDER BY id DESC LIMIT 30').all(f.id);
  return { family: publicFamily(f, ratingOf(f.id)), products, reviews };
});

route('GET', '/api/families/:id/availability', (c) => {
  const f = db.prepare("SELECT * FROM families WHERE id=? AND approval='approved' AND suspended=0").get(c.params.id);
  if (!f) throw bad('الأسرة غير موجودة', 404);
  const hours = intIn(c.query.hours ?? 0, 0, 720) ?? 0;
  return { days: buildAvailability(f, hours) };
});

// --- الطلبات (الزبون بدون حساب) ---
route('POST', '/api/orders', (c) => {
  rateLimit(c.req, 'order', 20, 3600e3);
  const b = c.body;
  const f = db.prepare("SELECT * FROM families WHERE id=? AND approval='approved' AND suspended=0").get(intIn(b.family_id, 1, 1e9) ?? 0);
  if (!f) throw bad('الأسرة غير موجودة', 404);
  if (!f.is_open) throw bad('الأسرة لا تستقبل طلبات حالياً');

  const name = str(b.customer_name, 60), phone = normPhone(b.customer_phone);
  const address = str(b.customer_address, 300), notes = str(b.notes, 300);
  const method = str(b.method, 10);
  if (name.length < 2) throw bad('اكتب اسمك');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (method === 'pickup' && !f.allows_pickup) throw bad('الأسرة لا توفر الاستلام من المكان');
  if (method === 'delivery' && !f.allows_delivery) throw bad('الأسرة لا توفر التوصيل');
  if (method !== 'pickup' && method !== 'delivery') throw bad('اختر طريقة الاستلام');
  if (method === 'delivery' && address.length < 5) throw bad('اكتب عنوان التوصيل');

  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 30) throw bad('السلة فاضية');
  const merged = new Map();
  for (const it of b.items) {
    const pid = intIn(it?.product_id, 1, 1e9), qty = intIn(it?.qty, 1, 50);
    if (!pid || !qty) throw bad('بيانات السلة غير صحيحة');
    merged.set(pid, (merged.get(pid) || 0) + qty);
  }
  const lines = [];
  let subtotal = 0, maxPrep = 0;
  for (const [pid, qty] of merged) {
    const p = db.prepare('SELECT * FROM products WHERE id=? AND family_id=? AND available=1').get(pid, f.id);
    if (!p) throw bad('أحد المنتجات لم يعد متوفراً، حدّث السلة');
    lines.push({ p, qty });
    subtotal += p.price * qty;
    maxPrep = Math.max(maxPrep, p.prep_hours);
  }

  // التحقق من الجدولة
  const date = str(b.scheduled_date, 10), slot = str(b.slot, 11);
  const day = buildAvailability(f, maxPrep).find((d) => d.date === date);
  if (!day) throw bad('اختر تاريخ خلال الأسبوعين القادمين');
  if (!day.working) throw bad('الأسرة لا تعمل في هذا اليوم');
  if (day.remaining <= 0) throw bad('اكتملت طلبات هذا اليوم، اختر يوماً آخر');
  const s = day.slots.find((x) => x.value === slot);
  if (!s || !s.ok) throw bad('هذا الموعد غير متاح، اختر موعداً آخر');

  subtotal = round2(subtotal);
  const delivery_fee = method === 'delivery' ? f.delivery_fee : 0;
  const platform_fee = round2(subtotal * FEE_PERCENT / 100);
  const total = round2(subtotal + delivery_fee);

  let code;
  for (let i = 0; i < 5; i++) {
    code = 'S' + crypto.randomInt(10000, 99999);
    if (!db.prepare('SELECT 1 FROM orders WHERE code=?').get(code)) break;
  }
  db.exec('BEGIN');
  try {
    const r = db.prepare(`INSERT INTO orders (code,family_id,customer_name,customer_phone,customer_address,method,subtotal,delivery_fee,platform_fee,total,scheduled_date,slot,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(code, f.id, name, phone, method === 'delivery' ? address : '', method, subtotal, delivery_fee, platform_fee, total, date, slot, notes);
    const ins = db.prepare('INSERT INTO order_items (order_id,product_id,name,price,qty) VALUES (?,?,?,?,?)');
    for (const { p, qty } of lines) ins.run(r.lastInsertRowid, p.id, p.name, p.price, qty);
    db.prepare('INSERT INTO order_events (order_id,status) VALUES (?,?)').run(r.lastInsertRowid, 'new');
    const g = geoIn(b); if (g) db.prepare('UPDATE orders SET dest_lat=?,dest_lng=? WHERE id=?').run(g.lat, g.lng, r.lastInsertRowid);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true, code, total, scheduled_date: date, slot, family_name: f.name };
});

route('GET', '/api/orders/track', (c) => {
  rateLimit(c.req, 'track', 400, 15 * 60e3);
  const code = str(c.query.code, 12).toUpperCase(), phone = normPhone(c.query.phone);
  const o = db.prepare('SELECT * FROM orders WHERE code=? AND customer_phone=?').get(code, phone);
  if (!o) throw bad('ما لقينا طلب بهذا الرقم والجوال', 404);
  const f = db.prepare('SELECT name,phone,city,emoji,lat,lng FROM families WHERE id=?').get(o.family_id);
  const review = db.prepare('SELECT rating,comment FROM reviews WHERE order_id=?').get(o.id) || null;
  const { platform_fee, ...safe } = orderWithItems(o);
  // موقع المندوب الحي (يظهر فقط أثناء «في الطريق») + المسافة والوقت المتوقع منه
  const { lat, lng, ...fam } = f;
  const dest = o.dest_lat != null ? { lat: o.dest_lat, lng: o.dest_lng } : null, pickup = lat != null ? { lat, lng } : null;
  let eta = etaOf(o), live = null;
  if (o.status === 'on_the_way' && o.driver_id) {
    const dr = db.prepare("SELECT lat,lng,CAST(strftime('%s','now')-strftime('%s',loc_at) AS INTEGER) age FROM drivers WHERE id=? AND lat IS NOT NULL AND loc_at IS NOT NULL").get(o.driver_id);
    if (dr && dr.age < 600) {
      live = { lat: dr.lat, lng: dr.lng, age_s: dr.age, distance_m: dest ? Math.round(haversine(dr, dest)) : null };
      if (live.distance_m !== null) eta = Math.max(1, Math.ceil(live.distance_m / 400)); // ~24 كم/س داخل المدينة
    }
  }
  return { order: safe, family: fam, driver: safe.driver, review, timeline: buildTimeline(o), eta_minutes: eta, live, dest, pickup, status_label: ORDER_STATUS[o.status] };
});

route('POST', '/api/orders/review', (c) => {
  rateLimit(c.req, 'review', 20, 3600e3);
  const code = str(c.body.code, 12).toUpperCase(), phone = normPhone(c.body.phone);
  const rating = intIn(c.body.rating, 1, 5), comment = str(c.body.comment, 400);
  if (!rating) throw bad('اختر التقييم من 1 إلى 5');
  const o = db.prepare('SELECT * FROM orders WHERE code=? AND customer_phone=?').get(code, phone);
  if (!o) throw bad('الطلب غير موجود', 404);
  if (o.status !== 'delivered') throw bad('يمكن التقييم بعد تسليم الطلب');
  if (db.prepare('SELECT 1 FROM reviews WHERE order_id=?').get(o.id)) throw bad('سبق وقيّمت هذا الطلب', 409);
  db.prepare('INSERT INTO reviews (order_id,family_id,customer_name,rating,comment) VALUES (?,?,?,?,?)')
    .run(o.id, o.family_id, o.customer_name, rating, comment);
  return { ok: true };
});

// --- لوحة تحكم الأسرة ---
const NEXT = {
  new: ['accepted', 'rejected'],
  accepted: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['delivered'],
};

route('GET', '/api/my/orders', (c) => {
  const status = str(c.query.status, 12);
  let rows;
  if (status === 'active') rows = db.prepare("SELECT * FROM orders WHERE family_id=? AND status IN ('new','accepted','preparing','ready') ORDER BY scheduled_date, slot, id").all(c.family.id);
  else if (status === 'done') rows = db.prepare("SELECT * FROM orders WHERE family_id=? AND status IN ('delivered','rejected','cancelled') ORDER BY id DESC LIMIT 100").all(c.family.id);
  else rows = db.prepare('SELECT * FROM orders WHERE family_id=? ORDER BY id DESC LIMIT 100').all(c.family.id);
  return { orders: rows.map(orderWithItems), next: NEXT };
}, { auth: true });

route('PATCH', '/api/my/orders/:id', (c) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND family_id=?').get(c.params.id, c.family.id);
  if (!o) throw bad('الطلب غير موجود', 404);
  const status = str(c.body.status, 12);
  if (!(NEXT[o.status] || []).includes(status)) throw bad('لا يمكن تغيير الحالة إلى هذا الخيار');
  if (o.status === 'ready' && o.method === 'delivery' && o.driver_id) throw bad('الطلب مُسند لمندوب، هو من يحدّث حالته');
  setStatus(o, status);
  return { ok: true };
}, { auth: true });

route('GET', '/api/my/stats', (c) => {
  const id = c.family.id;
  const one = (sql) => db.prepare(sql).get(id);
  const s = one("SELECT COUNT(*) n FROM orders WHERE family_id=? AND status='new'").n;
  const done = one("SELECT COUNT(*) n, COALESCE(SUM(subtotal),0) sales, COALESCE(SUM(platform_fee),0) fees, COALESCE(SUM(delivery_fee),0) del FROM orders WHERE family_id=? AND status='delivered'");
  return {
    new_orders: s, delivered: done.n, sales: round2(done.sales), platform_fees: round2(done.fees),
    net: round2(done.sales - done.fees + done.del), fee_percent: FEE_PERCENT, ...ratingOf(id),
  };
}, { auth: true });

route('GET', '/api/my/profile', (c) => {
  const f = c.family;
  return { profile: { ...publicFamily(f), email: f.email, phone: f.phone, daily_capacity: f.daily_capacity } };
}, { auth: true });

route('PUT', '/api/my/profile', (c) => {
  const b = c.body, f = c.family;
  const name = str(b.name, 60), city = str(b.city, 40), bio = str(b.bio, 500), phone = normPhone(b.phone);
  const emoji = str(b.emoji, 8) || f.emoji;
  const days = Array.isArray(b.working_days) ? [...new Set(b.working_days.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort() : null;
  const cap = intIn(b.daily_capacity, 1, 200), lead = intIn(b.min_lead_hours, 0, 168);
  const fee = num(b.delivery_fee);
  const ss = str(b.slot_start, 5), se = str(b.slot_end, 5);
  if (name.length < 2) throw bad('اكتب اسم الأسرة');
  if (city.length < 2) throw bad('اكتب المدينة');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (!days || !days.length) throw bad('اختر يوم عمل واحد على الأقل');
  if (!cap) throw bad('الحد اليومي للطلبات بين 1 و200');
  if (lead === null) throw bad('أقل مدة تجهيز غير صحيحة');
  if (!Number.isFinite(fee) || fee < 0 || fee > 500) throw bad('رسوم التوصيل غير صحيحة');
  if (!timeOk(ss) || !timeOk(se) || toMin(se) - toMin(ss) < SLOT_HOURS * 60) throw bad(`وقت الدوام لازم يكون ${SLOT_HOURS} ساعات على الأقل`);
  const pickup = b.allows_pickup ? 1 : 0, delivery = b.allows_delivery ? 1 : 0;
  if (!pickup && !delivery) throw bad('فعّل الاستلام أو التوصيل على الأقل');
  db.prepare(`UPDATE families SET name=?,city=?,bio=?,phone=?,emoji=?,working_days=?,daily_capacity=?,min_lead_hours=?,
    delivery_fee=?,slot_start=?,slot_end=?,allows_pickup=?,allows_delivery=?,is_open=? WHERE id=?`)
    .run(name, city, bio, phone, emoji, days.join(','), cap, lead, round2(fee), ss, se, pickup, delivery, b.is_open ? 1 : 0, f.id);
  return { ok: true };
}, { auth: true });

function productInput(b) {
  const name = str(b.name, 80), description = str(b.description, 300), emoji = str(b.emoji, 8) || '🍽️';
  const price = num(b.price), prep = intIn(b.prep_hours, 0, 720);
  if (name.length < 2) throw bad('اكتب اسم المنتج');
  if (!Number.isFinite(price) || price <= 0 || price > 100000) throw bad('السعر غير صحيح');
  if (prep === null) throw bad('مدة التجهيز غير صحيحة (بالساعات)');
  return { name, description, emoji, price: round2(price), prep, available: b.available === false ? 0 : 1 };
}
route('GET', '/api/my/products', (c) => ({ products: db.prepare('SELECT * FROM products WHERE family_id=? ORDER BY id DESC').all(c.family.id) }), { auth: true });
route('POST', '/api/my/products', (c) => {
  const p = productInput(c.body);
  if (db.prepare('SELECT COUNT(*) c FROM products WHERE family_id=?').get(c.family.id).c >= 100) throw bad('وصلت للحد الأعلى للمنتجات');
  const r = db.prepare('INSERT INTO products (family_id,name,description,price,emoji,prep_hours,available) VALUES (?,?,?,?,?,?,?)')
    .run(c.family.id, p.name, p.description, p.price, p.emoji, p.prep, p.available);
  return { ok: true, id: Number(r.lastInsertRowid) };
}, { auth: true });
route('PUT', '/api/my/products/:id', (c) => {
  const p = productInput(c.body);
  const r = db.prepare('UPDATE products SET name=?,description=?,price=?,emoji=?,prep_hours=?,available=? WHERE id=? AND family_id=?')
    .run(p.name, p.description, p.price, p.emoji, p.prep, p.available, c.params.id, c.family.id);
  if (!r.changes) throw bad('المنتج غير موجود', 404);
  return { ok: true };
}, { auth: true });
route('DELETE', '/api/my/products/:id', (c) => {
  // الطلبات القديمة تحتفظ باسم وسعر المنتج في order_items، فالحذف آمن
  const r = db.prepare('DELETE FROM products WHERE id=? AND family_id=?').run(c.params.id, c.family.id);
  if (!r.changes) throw bad('المنتج غير موجود', 404);
  return { ok: true };
}, { auth: true });

// ======================= أدوات الطلب والتتبع =======================
// تغيير حالة الطلب + تسجيلها في السجل (يُستخدم من الأسرة والمندوب والأدمن)
function setStatus(o, status) {
  db.prepare("UPDATE orders SET status=?, updated_at=datetime('now') WHERE id=?").run(status, o.id);
  db.prepare('INSERT INTO order_events (order_id,status) VALUES (?,?)').run(o.id, status);
}
// الوقت المتبقي التقريبي (بالدقائق) حسب مرحلة الطلب
const ETA_MIN = { new: 60, accepted: 50, preparing: 40, ready: 20, on_the_way: 10 };
function etaOf(o) {
  if (o.method === 'pickup' && o.status === 'ready') return 0;
  return ETA_MIN[o.status] ?? null;
}
// خطوات شريط التتبع: استلام ← تحضير ← جاهز ← في الطريق ← تم (الاستلام من المكان بدون "في الطريق")
function buildTimeline(o) {
  const flow = o.method === 'delivery' ? ['new', 'preparing', 'ready', 'on_the_way', 'delivered'] : ['new', 'preparing', 'ready', 'delivered'];
  const labels = { ...ORDER_STATUS, accepted: ORDER_STATUS.new, ...(o.method === 'pickup' ? { delivered: 'تم الاستلام' } : {}) };
  const ev = {};
  for (const e of db.prepare('SELECT status, created_at FROM order_events WHERE order_id=? ORDER BY id').all(o.id)) ev[e.status === 'accepted' ? 'new' : e.status] = ev[e.status === 'accepted' ? 'new' : e.status] || e.created_at;
  const cur = flow.indexOf(o.status === 'accepted' ? 'new' : o.status);
  return flow.map((k, i) => ({ key: k, label: labels[k], at: ev[k] || null, done: cur >= 0 && (i < cur || o.status === 'delivered'), current: i === cur && o.status !== 'delivered' }));
}

// ======================= المناديب (Driver Portal) =======================
const publicDriver = (d) => ({ id: d.id, name: d.name, phone: d.phone, vehicle: d.vehicle, city: d.city, status: d.status, available: !!d.available });
function driverApproved(d) {
  if (d.status === 'pending') throw bad('حسابك قيد المراجعة من الإدارة', 403);
  if (d.status !== 'approved') throw bad('حسابك غير مفعّل، تواصل مع الإدارة', 403);
}
function driverOrderView(o, full) {
  const f = db.prepare('SELECT name,phone,city,lat,lng FROM families WHERE id=?').get(o.family_id);
  const base = { id: o.id, code: o.code, status: o.status, total: o.total, delivery_fee: o.delivery_fee, scheduled_date: o.scheduled_date, slot: o.slot, family: f };
  // بيانات العميل (الجوال والعنوان) لا تظهر إلا بعد قبول المندوب للطلب
  return full ? { ...base, customer_name: o.customer_name, customer_phone: o.customer_phone, customer_address: o.customer_address, notes: o.notes, dest_lat: o.dest_lat, dest_lng: o.dest_lng } : base;
}

route('POST', '/api/driver/register', (c) => {
  rateLimit(c.req, 'dreg', 10, 3600e3);
  const b = c.body;
  const name = str(b.name, 60), phone = normPhone(b.phone), vehicle = str(b.vehicle, 20), city = str(b.city, 40);
  const password = typeof b.password === 'string' ? b.password : '';
  if (name.length < 2) throw bad('اكتب اسمك');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (!VEHICLES.includes(vehicle)) throw bad('اختر نوع السيارة');
  if (city.length < 2) throw bad('اكتب المدينة');
  if (password.length < 8) throw bad('كلمة المرور لازم تكون 8 خانات على الأقل');
  if (db.prepare('SELECT 1 FROM drivers WHERE phone=?').get(phone)) throw bad('هذا الجوال مسجّل من قبل', 409);
  const r = db.prepare('INSERT INTO drivers (name,phone,password_hash,vehicle,city) VALUES (?,?,?,?,?)').run(name, phone, hashPassword(password), vehicle, city);
  startSession(c.req, c.res, 'driver', r.lastInsertRowid);
  return { ok: true, status: 'pending' };
});
route('POST', '/api/driver/login', (c) => {
  rateLimit(c.req, 'dlogin', 15, 15 * 60e3);
  const phone = normPhone(c.body.phone), password = typeof c.body.password === 'string' ? c.body.password : '';
  const d = db.prepare('SELECT * FROM drivers WHERE phone=?').get(phone);
  if (!d || !verifyPassword(password, d.password_hash)) throw bad('الجوال أو كلمة المرور غير صحيحة', 401);
  if (d.status === 'blocked') throw bad('تم إيقاف حسابك، تواصل مع الإدارة', 403);
  startSession(c.req, c.res, 'driver', d.id);
  return { ok: true };
});
route('POST', '/api/driver/logout', (c) => { endSession(c, 'driver'); return { ok: true }; });
route('GET', '/api/driver/me', (c) => { const d = getDriver(c.req); return { driver: d ? publicDriver(d) : null }; });

// تفعيل / إيقاف حالة التوفر لاستقبال الطلبات
route('PATCH', '/api/driver/availability', (c) => {
  driverApproved(c.driver);
  db.prepare('UPDATE drivers SET available=? WHERE id=?').run(c.body.available ? 1 : 0, c.driver.id);
  return { ok: true, available: !!c.body.available };
}, { auth: 'driver' });

// الطلبات الجاهزة للاستلام في مدينة المندوب + طلباته الحالية
route('GET', '/api/driver/orders', (c) => {
  driverApproved(c.driver);
  const mine = db.prepare("SELECT * FROM orders WHERE driver_id=? AND status IN ('ready','on_the_way') ORDER BY id").all(c.driver.id);
  const open = c.driver.available ? db.prepare(`SELECT o.* FROM orders o JOIN families f ON f.id=o.family_id
    WHERE o.status='ready' AND o.method='delivery' AND o.driver_id IS NULL AND f.city=? ORDER BY o.id LIMIT 30`).all(c.driver.city) : [];
  const done = db.prepare("SELECT COUNT(*) n FROM orders WHERE driver_id=? AND status='delivered'").get(c.driver.id).n;
  return { available_orders: open.map((o) => driverOrderView(o, false)), my_orders: mine.map((o) => driverOrderView(o, true)), delivered_count: done };
}, { auth: 'driver' });

// قبول التوصيل (الأسبق يفوز، ولا يمكن لمندوبين اثنين أخذ نفس الطلب)
route('POST', '/api/driver/orders/:id/accept', (c) => {
  driverApproved(c.driver);
  if (!c.driver.available) throw bad('فعّل حالة "متاح" أولاً');
  const active = db.prepare("SELECT COUNT(*) n FROM orders WHERE driver_id=? AND status IN ('ready','on_the_way')").get(c.driver.id).n;
  if (active >= 3) throw bad('عندك 3 طلبات نشطة، أكملها أولاً');
  const r = db.prepare("UPDATE orders SET driver_id=?, updated_at=datetime('now') WHERE id=? AND status='ready' AND method='delivery' AND driver_id IS NULL").run(c.driver.id, c.params.id);
  if (!r.changes) throw bad('الطلب لم يعد متاحاً', 409);
  return { ok: true };
}, { auth: 'driver' });

// تحديث التوصيل: on_the_way (استلمت الطلب وفي الطريق) ← delivered (تم التوصيل)
route('PATCH', '/api/driver/orders/:id', (c) => {
  driverApproved(c.driver);
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND driver_id=?').get(c.params.id, c.driver.id);
  if (!o) throw bad('الطلب غير موجود', 404);
  const status = str(c.body.status, 12);
  const ok = (o.status === 'ready' && status === 'on_the_way') || (o.status === 'on_the_way' && status === 'delivered');
  if (!ok) throw bad('لا يمكن تغيير الحالة إلى هذا الخيار');
  setStatus(o, status);
  return { ok: true };
}, { auth: 'driver' });

// ======================= صور المنتجات =======================
// الصورة تصل من الجوال مضغوطة (data URL)، نتحقق من نوعها الحقيقي وحجمها ثم نحفظها
function saveImage(productId, dataUrl) {
  const m = typeof dataUrl === 'string' && dataUrl.match(/^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) throw bad('صيغة الصورة غير مدعومة (JPG أو PNG أو WebP)');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 300 * 1024) throw bad('الصورة كبيرة، الحد الأقصى 300 كيلوبايت');
  const hex = buf.subarray(0, 4).toString('hex');
  const mime = hex.startsWith('ffd8ff') ? 'image/jpeg' : hex === '89504e47' ? 'image/png'
    : (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') ? 'image/webp' : null;
  if (!mime) throw bad('الملف ليس صورة صحيحة');
  db.prepare('INSERT OR REPLACE INTO product_images (product_id,mime,data) VALUES (?,?,?)').run(productId, mime, buf.toString('base64'));
  db.prepare('UPDATE products SET image_v=image_v+1 WHERE id=?').run(productId);
}
function deleteImage(productId) {
  db.prepare('DELETE FROM product_images WHERE product_id=?').run(productId);
  db.prepare('UPDATE products SET image_v=0 WHERE id=?').run(productId);
}
route('PUT', '/api/my/products/:id/image', (c) => {
  rateLimit(c.req, 'img', 60, 3600e3);
  const p = db.prepare('SELECT id FROM products WHERE id=? AND family_id=?').get(c.params.id, c.family.id);
  if (!p) throw bad('المنتج غير موجود', 404);
  saveImage(p.id, c.body.data); return { ok: true };
}, { auth: true });
route('DELETE', '/api/my/products/:id/image', (c) => {
  const p = db.prepare('SELECT id FROM products WHERE id=? AND family_id=?').get(c.params.id, c.family.id);
  if (!p) throw bad('المنتج غير موجود', 404);
  deleteImage(p.id); return { ok: true };
}, { auth: true });
route('PUT', '/api/admin/products/:id/image', (c) => {
  const p = db.prepare('SELECT id FROM products WHERE id=?').get(c.params.id);
  if (!p) throw bad('المنتج غير موجود', 404);
  saveImage(p.id, c.body.data); return { ok: true };
}, { auth: 'admin' });
route('DELETE', '/api/admin/products/:id/image', (c) => { deleteImage(+c.params.id); return { ok: true }; }, { auth: 'admin' });

// ======================= الموقع والتتبع على الخريطة =======================
function haversine(a, b) { // المسافة بالأمتار بين نقطتين
  const R = 6371000, r = (x) => (x * Math.PI) / 180, dLa = r(b.lat - a.lat), dLn = r(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function geoIn(b) { // يقبل إحداثيات رقمية صحيحة فقط
  if (typeof b.lat !== 'number' || typeof b.lng !== 'number' || Math.abs(b.lat) > 90 || Math.abs(b.lng) > 180) return null;
  return { lat: b.lat, lng: b.lng };
}
// المندوب يرسل موقعه كل ~5 ثوانٍ وهو يوصّل
route('POST', '/api/driver/location', (c) => {
  driverApproved(c.driver); rateLimit(c.req, 'loc', 2000, 3600e3);
  const g = geoIn(c.body); if (!g) throw bad('موقع غير صحيح');
  db.prepare("UPDATE drivers SET lat=?,lng=?,loc_at=datetime('now') WHERE id=?").run(g.lat, g.lng, c.driver.id);
  return { ok: true };
}, { auth: 'driver' });
// الأسرة تحدد موقع متجرها (نقطة الاستلام على الخريطة)
route('PUT', '/api/my/location', (c) => {
  const g = geoIn(c.body); if (!g) throw bad('موقع غير صحيح');
  db.prepare('UPDATE families SET lat=?,lng=? WHERE id=?').run(g.lat, g.lng, c.family.id);
  return { ok: true };
}, { auth: true });
// الأدمن: الخريطة الحية (المناديب النشطون + الطلبات الجارية)
route('GET', '/api/admin/live', () => ({
  drivers: db.prepare(`SELECT d.id,d.name,d.phone,d.available,d.lat,d.lng,(SELECT COUNT(*) FROM orders WHERE driver_id=d.id AND status IN ('ready','on_the_way')) active
    FROM drivers d WHERE d.status='approved' AND d.lat IS NOT NULL AND d.loc_at > datetime('now','-10 minutes')`).all(),
  orders: db.prepare(`SELECT o.id,o.code,o.status,o.dest_lat,o.dest_lng,o.driver_id,f.name family_name,f.lat fam_lat,f.lng fam_lng
    FROM orders o JOIN families f ON f.id=o.family_id WHERE o.status IN ('ready','on_the_way') AND (o.dest_lat IS NOT NULL OR f.lat IS NOT NULL)`).all(),
}), { auth: 'admin' });

// ======================= الدعم الفني (محادثة مباشرة) =======================
// العميل بدون حساب: يحصل على «توكن» سري يحفظه جواله ويفتح به محادثته فقط
const getThread = (t) => db.prepare('SELECT * FROM support_threads WHERE token=?').get(str(t, 64)) || (() => { throw bad('المحادثة غير موجودة', 404); })();
const addMsg = (tid, sender, body) => db.prepare('INSERT INTO support_messages (thread_id,sender,body) VALUES (?,?,?)').run(tid, sender, body);
route('POST', '/api/support/start', (c) => {
  rateLimit(c.req, 'supstart', 10, 3600e3);
  const b = c.body, name = str(b.name, 60), phone = normPhone(b.phone), msg = str(b.message, 1000);
  const kind = ['customer', 'family', 'driver'].includes(b.kind) ? b.kind : 'customer', code = str(b.order_code, 12).toUpperCase();
  if (name.length < 2) throw bad('اكتب اسمك');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (msg.length < 2) throw bad('اكتب رسالتك');
  const token = crypto.randomBytes(24).toString('hex');
  const r = db.prepare('INSERT INTO support_threads (token,kind,name,phone,order_code,unread_admin) VALUES (?,?,?,?,?,1)').run(token, kind, name, phone, code);
  addMsg(r.lastInsertRowid, 'user', msg);
  return { token };
});
route('GET', '/api/support/messages', (c) => {
  const t = getThread(c.query.t);
  db.prepare('UPDATE support_threads SET unread_user=0 WHERE id=?').run(t.id);
  return { status: t.status, messages: db.prepare('SELECT sender,body,created_at FROM support_messages WHERE thread_id=? ORDER BY id LIMIT 300').all(t.id) };
});
route('POST', '/api/support/send', (c) => {
  rateLimit(c.req, 'supsend', 80, 3600e3);
  const t = getThread(c.body.t), body = str(c.body.body, 1000);
  if (!body) throw bad('اكتب رسالتك');
  addMsg(t.id, 'user', body);
  db.prepare("UPDATE support_threads SET unread_admin=unread_admin+1, status='open', updated_at=datetime('now') WHERE id=?").run(t.id);
  return { ok: true };
});
route('GET', '/api/admin/support', () => ({
  threads: db.prepare(`SELECT t.id,t.kind,t.name,t.phone,t.order_code,t.status,t.unread_admin,t.updated_at,
    (SELECT body FROM support_messages WHERE thread_id=t.id ORDER BY id DESC LIMIT 1) last FROM support_threads t
    ORDER BY (t.status='open') DESC, t.unread_admin DESC, t.updated_at DESC LIMIT 100`).all(),
}), { auth: 'admin' });
route('GET', '/api/admin/support/:id', (c) => {
  const t = db.prepare('SELECT id,kind,name,phone,order_code,status FROM support_threads WHERE id=?').get(c.params.id);
  if (!t) throw bad('غير موجودة', 404);
  db.prepare('UPDATE support_threads SET unread_admin=0 WHERE id=?').run(t.id);
  return { thread: t, messages: db.prepare('SELECT sender,body,created_at FROM support_messages WHERE thread_id=? ORDER BY id LIMIT 300').all(t.id) };
}, { auth: 'admin' });
route('POST', '/api/admin/support/:id/reply', (c) => {
  const body = str(c.body.body, 1000); if (!body) throw bad('اكتب الرد');
  if (!db.prepare('SELECT 1 FROM support_threads WHERE id=?').get(c.params.id)) throw bad('غير موجودة', 404);
  addMsg(c.params.id, 'admin', body);
  db.prepare("UPDATE support_threads SET unread_user=unread_user+1, status='open', updated_at=datetime('now') WHERE id=?").run(c.params.id);
  return { ok: true };
}, { auth: 'admin' });
route('PATCH', '/api/admin/support/:id', (c) => {
  const st = str(c.body.status, 8); if (!['open', 'closed'].includes(st)) throw bad('حالة غير صحيحة');
  db.prepare('UPDATE support_threads SET status=? WHERE id=?').run(st, c.params.id); return { ok: true };
}, { auth: 'admin' });

// ======================= الشكاوى والرسائل (للعملاء) =======================
route('POST', '/api/complaints', (c) => {
  rateLimit(c.req, 'complaint', 5, 3600e3);
  const name = str(c.body.name, 60), phone = normPhone(c.body.phone), code = str(c.body.order_code, 12).toUpperCase(), message = str(c.body.message, 800);
  if (name.length < 2) throw bad('اكتب اسمك');
  if (!phoneOk(phone)) throw bad('رقم الجوال غير صحيح');
  if (message.length < 5) throw bad('اكتب رسالتك');
  db.prepare('INSERT INTO complaints (name,phone,order_code,message) VALUES (?,?,?,?)').run(name, phone, code, message);
  return { ok: true };
});

// ======================= لوحة الإدارة (Super Admin) =======================
// كلمة المرور من متغير البيئة ADMIN_PASSWORD في Render، وبدونها تبقى اللوحة مقفلة
route('POST', '/api/admin/login', (c) => {
  rateLimit(c.req, 'admin', 5, 15 * 60e3);
  const real = process.env.ADMIN_PASSWORD;
  if (!real || real.length < 10) throw bad('لوحة الإدارة مقفلة: اضبط ADMIN_PASSWORD (10 خانات على الأقل) في Render', 503);
  const given = typeof c.body.password === 'string' ? c.body.password : '';
  const h = (s) => crypto.createHash('sha256').update(s).digest();
  if (!crypto.timingSafeEqual(h(given), h(real))) throw bad('كلمة المرور غير صحيحة', 401);
  startSession(c.req, c.res, 'admin', 0);
  return { ok: true };
});
route('POST', '/api/admin/logout', (c) => { endSession(c, 'admin'); return { ok: true }; });
route('GET', '/api/admin/me', (c) => ({ admin: !!getAdmin(c.req) }));

// --- إحصائيات فورية ---
route('GET', '/api/admin/stats', () => {
  const today = dateStr(nowRiyadh());
  const q = (sql, ...a) => db.prepare(sql).get(...a);
  const t = q(`SELECT COUNT(*) n,
    COALESCE(SUM(CASE WHEN status NOT IN ('rejected','cancelled') THEN total END),0) sales,
    COALESCE(SUM(CASE WHEN status='delivered' THEN platform_fee END),0) profit
    FROM orders WHERE date(created_at,'+3 hours')=?`, today);
  const all = q("SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN status='delivered' THEN platform_fee END),0) profit, COALESCE(SUM(CASE WHEN status='delivered' THEN total END),0) sales FROM orders");
  return {
    orders_today: t.n, sales_today: round2(t.sales), profit_today: round2(t.profit),
    orders_total: all.n, sales_total: round2(all.sales), profit_total: round2(all.profit),
    active_orders: q("SELECT COUNT(*) n FROM orders WHERE status IN ('new','accepted','preparing','ready','on_the_way')").n,
    families_active: q("SELECT COUNT(*) n FROM families WHERE approval='approved' AND suspended=0").n,
    families_pending: q("SELECT COUNT(*) n FROM families WHERE approval='pending'").n,
    drivers_approved: q("SELECT COUNT(*) n FROM drivers WHERE status='approved'").n,
    drivers_available: q("SELECT COUNT(*) n FROM drivers WHERE status='approved' AND available=1").n,
    drivers_pending: q("SELECT COUNT(*) n FROM drivers WHERE status='pending'").n,
    customers: q('SELECT COUNT(DISTINCT customer_phone) n FROM orders').n,
    complaints_open: q("SELECT COUNT(*) n FROM complaints WHERE status='open'").n,
    support_open: q('SELECT COUNT(*) n FROM support_threads WHERE unread_admin>0').n,
    daily: (() => { // طلبات آخر 7 أيام (بتوقيت الرياض)
      const rows = Object.fromEntries(db.prepare(`SELECT date(created_at,'+3 hours') d, COUNT(*) n FROM orders WHERE date(created_at,'+3 hours') >= date('now','+3 hours','-6 days') GROUP BY d`).all().map((x) => [x.d, x.n]));
      return Array.from({ length: 7 }, (_, i) => { const d = new Date(Date.now() + 3 * 3600e3 - (6 - i) * 864e5).toISOString().slice(0, 10); return { d: d.slice(5), n: rows[d] || 0 }; });
    })(),
  };
}, { auth: 'admin' });

// --- إدارة الطلبات: عرض / تعديل الحالة / إسناد مندوب / إلغاء ---
route('GET', '/api/admin/orders', (c) => {
  const st = str(c.query.status, 12), qs = str(c.query.q, 30);
  const where = ['1=1'], args = [];
  if (st === 'active') where.push("o.status IN ('new','accepted','preparing','ready','on_the_way')");
  else if (ORDER_STATUS[st]) { where.push('o.status=?'); args.push(st); }
  if (qs) { where.push('(o.code LIKE ? OR o.customer_name LIKE ? OR o.customer_phone LIKE ?)'); const l = `%${qs}%`; args.push(l, l, l); }
  const rows = db.prepare(`SELECT o.*, f.name family_name, f.city family_city FROM orders o JOIN families f ON f.id=o.family_id
    WHERE ${where.join(' AND ')} ORDER BY o.id DESC LIMIT 200`).all(...args);
  return { orders: rows.map(orderWithItems), statuses: ORDER_STATUS };
}, { auth: 'admin' });
route('PATCH', '/api/admin/orders/:id', (c) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(c.params.id);
  if (!o) throw bad('الطلب غير موجود', 404);
  const b = c.body;
  if (b.driver_id !== undefined) {
    if (!b.driver_id) db.prepare('UPDATE orders SET driver_id=NULL WHERE id=?').run(o.id);
    else {
      const d = db.prepare("SELECT id FROM drivers WHERE id=? AND status='approved'").get(intIn(b.driver_id, 1, 1e9) ?? 0);
      if (!d) throw bad('المندوب غير موجود أو غير مفعّل');
      db.prepare('UPDATE orders SET driver_id=? WHERE id=?').run(d.id, o.id);
    }
  }
  if (b.status !== undefined) {
    const s = str(b.status, 12);
    if (!ORDER_STATUS[s]) throw bad('حالة غير صحيحة');
    if (s !== o.status) setStatus(o, s);
  }
  return { ok: true };
}, { auth: 'admin' });

// --- إدارة الأسر: قبول/رفض/إيقاف/فتح وإغلاق + الوجبات ---
route('GET', '/api/admin/families', () => ({
  families: db.prepare(`SELECT f.id,f.email,f.name,f.category,f.city,f.phone,f.approval,f.suspended,f.is_open,f.created_at,
    (SELECT COUNT(*) FROM orders WHERE family_id=f.id) orders_count FROM families f ORDER BY (f.approval='pending') DESC, f.id DESC`).all(),
}), { auth: 'admin' });
route('PATCH', '/api/admin/families/:id', (c) => {
  const f = db.prepare('SELECT id FROM families WHERE id=?').get(c.params.id);
  if (!f) throw bad('الأسرة غير موجودة', 404);
  const sets = [], args = [], b = c.body;
  if (b.approval !== undefined) { if (!['pending', 'approved', 'rejected'].includes(b.approval)) throw bad('حالة غير صحيحة'); sets.push('approval=?'); args.push(b.approval); }
  if (b.suspended !== undefined) { sets.push('suspended=?'); args.push(b.suspended ? 1 : 0); }
  if (b.is_open !== undefined) { sets.push('is_open=?'); args.push(b.is_open ? 1 : 0); }
  if (!sets.length) throw bad('لا يوجد تغيير');
  db.prepare(`UPDATE families SET ${sets.join(',')} WHERE id=?`).run(...args, f.id);
  return { ok: true };
}, { auth: 'admin' });
route('GET', '/api/admin/families/:id/products', (c) => ({ products: db.prepare('SELECT * FROM products WHERE family_id=? ORDER BY id DESC').all(c.params.id) }), { auth: 'admin' });
route('POST', '/api/admin/families/:id/products', (c) => {
  if (!db.prepare('SELECT 1 FROM families WHERE id=?').get(c.params.id)) throw bad('الأسرة غير موجودة', 404);
  const p = productInput(c.body);
  const r = db.prepare('INSERT INTO products (family_id,name,description,price,emoji,prep_hours,available) VALUES (?,?,?,?,?,?,?)').run(c.params.id, p.name, p.description, p.price, p.emoji, p.prep, p.available);
  return { ok: true, id: Number(r.lastInsertRowid) };
}, { auth: 'admin' });
route('PUT', '/api/admin/products/:id', (c) => {
  const cur = db.prepare('SELECT * FROM products WHERE id=?').get(c.params.id);
  if (!cur) throw bad('الوجبة غير موجودة', 404);
  const p = productInput({ ...cur, ...c.body, available: c.body.available ?? !!cur.available });
  db.prepare('UPDATE products SET name=?,description=?,price=?,emoji=?,prep_hours=?,available=? WHERE id=?').run(p.name, p.description, p.price, p.emoji, p.prep, p.available, cur.id);
  return { ok: true };
}, { auth: 'admin' });
route('DELETE', '/api/admin/products/:id', (c) => {
  const r = db.prepare('DELETE FROM products WHERE id=?').run(c.params.id);
  if (!r.changes) throw bad('الوجبة غير موجودة', 404);
  return { ok: true };
}, { auth: 'admin' });

// --- إدارة المناديب: قبول/رفض/حظر/إلغاء الحظر + متابعة توصيلاتهم ---
route('GET', '/api/admin/drivers', () => ({
  drivers: db.prepare(`SELECT d.id,d.name,d.phone,d.vehicle,d.city,d.status,d.available,d.created_at,
    (SELECT COUNT(*) FROM orders WHERE driver_id=d.id AND status='delivered') delivered,
    (SELECT COUNT(*) FROM orders WHERE driver_id=d.id AND status IN ('ready','on_the_way')) active
    FROM drivers d ORDER BY (d.status='pending') DESC, d.id DESC`).all(),
}), { auth: 'admin' });
route('PATCH', '/api/admin/drivers/:id', (c) => {
  const d = db.prepare('SELECT id FROM drivers WHERE id=?').get(c.params.id);
  if (!d) throw bad('المندوب غير موجود', 404);
  const st = str(c.body.status, 10);
  if (!['pending', 'approved', 'rejected', 'blocked'].includes(st)) throw bad('حالة غير صحيحة');
  db.prepare('UPDATE drivers SET status=?, available=CASE WHEN ?=\'approved\' THEN available ELSE 0 END WHERE id=?').run(st, st, d.id);
  if (st === 'blocked') db.prepare("DELETE FROM auth_sessions WHERE role='driver' AND ref_id=?").run(d.id);
  return { ok: true };
}, { auth: 'admin' });

// --- العملاء (يُستخرجون من الطلبات) والشكاوى ---
route('GET', '/api/admin/customers', () => ({
  customers: db.prepare(`SELECT customer_phone phone, MAX(customer_name) name, COUNT(*) orders,
    COALESCE(SUM(CASE WHEN status='delivered' THEN total END),0) spent, MAX(created_at) last_order
    FROM orders GROUP BY customer_phone ORDER BY last_order DESC LIMIT 300`).all(),
}), { auth: 'admin' });
route('GET', '/api/admin/complaints', () => ({ complaints: db.prepare('SELECT * FROM complaints ORDER BY (status=\'open\') DESC, id DESC LIMIT 200').all() }), { auth: 'admin' });
route('PATCH', '/api/admin/complaints/:id', (c) => {
  const st = str(c.body.status, 10);
  if (!['open', 'resolved'].includes(st)) throw bad('حالة غير صحيحة');
  const r = db.prepare('UPDATE complaints SET status=? WHERE id=?').run(st, c.params.id);
  if (!r.changes) throw bad('غير موجود', 404);
  return { ok: true };
}, { auth: 'admin' });

// ---------------- الخادم ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (ch) => { size += ch.length; if (size > 1e6) { reject(bad('الطلب كبير جداً', 413)); req.destroy(); } else chunks.push(ch); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); }
      catch { reject(bad('صيغة البيانات غير صحيحة')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('غير موجود'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  });
}

// ---------------- رؤوس الحماية (تُضاف لكل رد) ----------------
function secureHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');                       // يمنع تضمين الموقع في إطارات (Clickjacking)
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // السكربتات من موقعنا فقط، والخطوط من Google Fonts فقط
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob: https://*.tile.openstreetmap.org; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

export const server = http.createServer(async (req, res) => {
  secureHeaders(req, res);
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      return serveStatic(req, res, url.pathname);
    }
    // عرض صورة المنتج (ملف ثابت يُخزَّن في المتصفح لأن الرابط فيه رقم النسخة)
    const im = req.method === 'GET' && url.pathname.match(/^\/api\/products\/(\d+)\/image$/);
    if (im) {
      const row = db.prepare('SELECT mime,data FROM product_images WHERE product_id=?').get(im[1]);
      if (!row) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': row.mime, 'Cache-Control': 'public, max-age=31536000, immutable' });
      return res.end(Buffer.from(row.data, 'base64'));
    }
    const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
    if (!r) throw bad('المسار غير موجود', 404);

    res.setHeader('Cache-Control', 'no-store');
    const mutating = req.method !== 'GET';
    const origin = req.headers.origin;
    if (mutating && origin && new URL(origin).host !== req.headers.host) throw bad('طلب مرفوض', 403);
    if (mutating && !(req.headers['content-type'] || '').includes('application/json')) throw bad('نوع المحتوى غير مدعوم', 415);
    const body = mutating ? await readBody(req) : {};
    const family = getFamily(req);
    const driver = r.auth === 'driver' ? getDriver(req) : null;
    const admin = r.auth === 'admin' ? getAdmin(req) : null;
    if (r.auth === true && !family) throw bad('سجّل دخولك أولاً', 401);
    if (r.auth === 'driver' && !driver) throw bad('سجّل دخولك كمندوب أولاً', 401);
    if (r.auth === 'admin' && !admin) throw bad('غير مصرّح', 401);

    const params = url.pathname.match(r.re).groups || {};
    const result = r.handler({ req, res, params, query: Object.fromEntries(url.searchParams), body, family, driver, admin });
    send(res, 200, result);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: 'صار خطأ في الخادم' });
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log(`سفرة تعمل على http://localhost:${PORT}`));
}
