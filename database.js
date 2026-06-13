const { Pool } = require('pg');

// Railway provides DATABASE_URL env var automatically
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://localhost:5432/nini',
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

// ====== 初始化建表 ======
async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS members (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        phone VARCHAR(20) DEFAULT '',
        wechat VARCHAR(100) DEFAULT '',
        gender VARCHAR(10) DEFAULT '',
        birthday VARCHAR(20) DEFAULT '',
        level VARCHAR(20) DEFAULT '普通会员',
        points INTEGER DEFAULT 0,
        balance NUMERIC(10,2) DEFAULT 0,
        total_spent NUMERIC(10,2) DEFAULT 0,
        visit_count INTEGER DEFAULT 0,
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS purchases (
        id SERIAL PRIMARY KEY,
        member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
        amount NUMERIC(10,2) NOT NULL,
        points_earned INTEGER DEFAULT 0,
        points_used INTEGER DEFAULT 0,
        points_discount NUMERIC(10,2) DEFAULT 0,
        payment_method VARCHAR(20) DEFAULT '微信',
        items TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY,
        name VARCHAR(200) NOT NULL,
        color VARCHAR(50) DEFAULT '',
        size VARCHAR(20) DEFAULT '',
        purchase_price NUMERIC(10,2) DEFAULT 0,
        selling_price NUMERIC(10,2) DEFAULT 0,
        status VARCHAR(20) DEFAULT 'in_stock',
        member_id INTEGER REFERENCES members(id),
        purchase_id INTEGER REFERENCES purchases(id),
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        sold_at TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS settings (
        key VARCHAR(50) PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // 初始化默认设置
    await client.query(`
      INSERT INTO settings (key, value) VALUES ('pointsRate', '1') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('pointsExchangeRate', '100') ON CONFLICT (key) DO NOTHING;
    `);

    console.log('  ✅ 数据库表已初始化');
  } finally {
    client.release();
  }
}

// ====== 工具函数 ======
async function query(text, params) {
  const result = await pool.query(text, params);
  return result;
}

// ====== 会员 ======
async function getMembers(search) {
  if (search) {
    const q = `%${search}%`;
    const result = await query(
      'SELECT * FROM members WHERE name ILIKE $1 OR phone ILIKE $2 OR wechat ILIKE $3 ORDER BY updated_at DESC',
      [q, q, q]
    );
    return result.rows;
  }
  const result = await query('SELECT * FROM members ORDER BY updated_at DESC');
  return result.rows;
}

async function getMember(id) {
  const result = await query('SELECT * FROM members WHERE id = $1', [id]);
  return result.rows[0] || null;
}

async function addMember({ name, phone, wechat, gender, birthday, level, notes }) {
  const result = await query(
    `INSERT INTO members (name, phone, wechat, gender, birthday, level, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [name.trim(), phone || '', wechat || '', gender || '', birthday || '', level || '普通会员', notes || '']
  );
  return result.rows[0].id;
}

async function updateMember(id, fields) {
  const sets = [];
  const vals = [];
  let i = 1;
  for (const [key, val] of Object.entries(fields)) {
    if (key === 'id' || key === 'created_at') continue;
    sets.push(`${key} = $${i}`);
    vals.push(val);
    i++;
  }
  sets.push(`updated_at = NOW()`);
  vals.push(id);
  await query(`UPDATE members SET ${sets.join(', ')} WHERE id = $${i}`, vals);
}

async function deleteMember(id) {
  await query('DELETE FROM purchases WHERE member_id = $1', [id]);
  await query('UPDATE products SET member_id = NULL, purchase_id = NULL, status = $1 WHERE member_id = $2', ['in_stock', id]);
  await query('DELETE FROM members WHERE id = $1', [id]);
}

// ====== 消费 ======
async function getPurchases(memberId, limit = 200) {
  if (memberId) {
    const result = await query(
      `SELECT p.*, m.name AS member_name FROM purchases p
       LEFT JOIN members m ON p.member_id = m.id
       WHERE p.member_id = $1 ORDER BY p.created_at DESC LIMIT $2`,
      [memberId, limit]
    );
    return result.rows;
  }
  const result = await query(
    `SELECT p.*, m.name AS member_name FROM purchases p
     LEFT JOIN members m ON p.member_id = m.id
     ORDER BY p.created_at DESC LIMIT $1`,
    [limit]
  );
  return result.rows;
}

async function addPurchase({ member_id, amount, payment_method, items, notes, points_used, product_ids }) {
  points_used = parseInt(points_used) || 0;

  const rateResult = await query("SELECT value FROM settings WHERE key = 'pointsRate'");
  const exchangeResult = await query("SELECT value FROM settings WHERE key = 'pointsExchangeRate'");
  const pointsRate = parseFloat(rateResult.rows[0]?.value || '1');
  const exchangeRate = parseInt(exchangeResult.rows[0]?.value || '100');

  let pointsDiscount = 0;
  let actualAmount = parseFloat(amount);
  if (points_used > 0) {
    pointsDiscount = Math.floor(points_used / exchangeRate);
    if (pointsDiscount > actualAmount) {
      pointsDiscount = Math.floor(actualAmount);
      points_used = pointsDiscount * exchangeRate;
    }
    actualAmount -= pointsDiscount;
  }
  const pointsEarned = Math.floor(actualAmount * pointsRate);

  const purchaseResult = await query(
    `INSERT INTO purchases (member_id, amount, points_earned, points_used, points_discount, payment_method, items, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [member_id, amount, pointsEarned, points_used, pointsDiscount, payment_method || '微信', items || '', notes || '']
  );
  const purchaseId = purchaseResult.rows[0].id;

  await query(
    `UPDATE members SET
       points = points + $1 - $2,
       total_spent = total_spent + $3,
       visit_count = visit_count + 1,
       balance = CASE WHEN $4 = '余额' THEN GREATEST(0, balance - $5) ELSE balance END,
       updated_at = NOW()
     WHERE id = $6`,
    [pointsEarned, points_used, amount, payment_method || '微信', actualAmount, member_id]
  );

  if (product_ids && product_ids.length > 0) {
    // Handle both single string and array
    const pids = Array.isArray(product_ids) ? product_ids : [product_ids];
    for (const pid of pids) {
      await query(
        `UPDATE products SET status = 'sold', member_id = $1, purchase_id = $2, sold_at = NOW()
         WHERE id = $3 AND status = 'in_stock'`,
        [member_id, purchaseId, parseInt(pid)]
      );
    }
  }

  return purchaseId;
}

async function deletePurchase(id) {
  const purchase = await query('SELECT * FROM purchases WHERE id = $1', [id]);
  if (!purchase.rows[0]) return;
  const p = purchase.rows[0];

  await query(
    `UPDATE members SET
       points = GREATEST(0, points - $1 + $2),
       total_spent = GREATEST(0, total_spent - $3),
       visit_count = GREATEST(0, visit_count - 1),
       balance = CASE WHEN $4 = '余额' THEN balance + $5 ELSE balance END,
       updated_at = NOW()
     WHERE id = $6`,
    [p.points_earned, p.points_used, p.amount, p.payment_method, p.amount - (p.points_discount || 0), p.member_id]
  );

  await query("UPDATE products SET status = 'in_stock', member_id = NULL, purchase_id = NULL, sold_at = NULL WHERE purchase_id = $1", [id]);
  await query('DELETE FROM purchases WHERE id = $1', [id]);
}

// ====== 商品 ======
async function getProducts(filters = {}) {
  let sql = 'SELECT * FROM products WHERE 1=1';
  const params = [];
  let i = 1;
  if (filters.status) { sql += ` AND status = $${i++}`; params.push(filters.status); }
  if (filters.name) { sql += ` AND name ILIKE $${i++}`; params.push(`%${filters.name}%`); }
  if (filters.member_id) { sql += ` AND member_id = $${i++}`; params.push(filters.member_id); }
  sql += ' ORDER BY created_at DESC';
  const result = await query(sql, params);
  return result.rows;
}

async function getProduct(id) {
  const result = await query('SELECT * FROM products WHERE id = $1', [id]);
  return result.rows[0] || null;
}

async function getNextProductId() {
  const result = await query('SELECT COALESCE(MAX(id), 1000) + 1 AS next_id FROM products');
  return result.rows[0].next_id;
}

async function addProducts({ count, name, color, size, purchase_price, selling_price, notes }) {
  const nextIdResult = await query('SELECT COALESCE(MAX(id), 1000) AS max_id FROM products');
  let nextId = nextIdResult.rows[0].max_id + 1;
  const vals = [];
  const params = [];
  let pi = 1;
  for (let i = 0; i < count; i++) {
    vals.push(`($${pi++}, $${pi++}, $${pi++}, $${pi++}, $${pi++}, $${pi++}, $${pi++})`);
    params.push(nextId + i, name.trim(), color || '', size || '', parseFloat(purchase_price) || 0, parseFloat(selling_price) || 0, notes || '');
  }
  await query(
    `INSERT INTO products (id, name, color, size, purchase_price, selling_price, notes) VALUES ${vals.join(', ')}`,
    params
  );
  return { startId: nextId, endId: nextId + count - 1 };
}

async function updateProduct(id, fields) {
  const sets = [];
  const vals = [];
  let i = 1;
  for (const [key, val] of Object.entries(fields)) {
    if (key === 'id' || key === 'created_at') continue;
    sets.push(`${key} = $${i}`);
    vals.push(val);
    i++;
  }
  vals.push(id);
  await query(`UPDATE products SET ${sets.join(', ')} WHERE id = $${i}`, vals);
}

async function scanProduct(id, action, member_id) {
  const product = await getProduct(parseInt(id));
  if (!product) return { ok: false, msg: '商品不存在' };
  if (action === 'in') {
    await query("UPDATE products SET status = 'in_stock' WHERE id = $1", [parseInt(id)]);
    return { ok: true, msg: `商品 #${id} 已入库`, product: { ...product, status: 'in_stock' } };
  } else if (action === 'out') {
    if (member_id) {
      await query("UPDATE products SET status = 'sold', member_id = $1, sold_at = NOW() WHERE id = $2", [parseInt(member_id), parseInt(id)]);
    } else {
      await query("UPDATE products SET status = 'sold', sold_at = NOW() WHERE id = $1", [parseInt(id)]);
    }
    return { ok: true, msg: `商品 #${id} 已出库`, product: { ...product, status: 'sold' } };
  }
  return { ok: false, msg: '未知操作' };
}

async function getProductStats() {
  const all = await query('SELECT * FROM products ORDER BY created_at DESC');
  const products = all.rows;
  const inStock = products.filter(p => p.status === 'in_stock').length;
  const sold = products.filter(p => p.status === 'sold').length;
  const totalCost = products.filter(p => p.status === 'in_stock').reduce((s, p) => s + parseFloat(p.purchase_price || 0), 0);
  const totalValue = products.filter(p => p.status === 'in_stock').reduce((s, p) => s + parseFloat(p.selling_price || 0), 0);

  const byName = {};
  products.filter(p => p.status === 'in_stock').forEach(p => {
    if (!byName[p.name]) byName[p.name] = { name: p.name, count: 0, colors: new Set(), sizes: new Set() };
    byName[p.name].count++;
    if (p.color) byName[p.name].colors.add(p.color);
    if (p.size) byName[p.name].sizes.add(p.size);
  });

  return {
    total: products.length,
    inStock, sold, totalCost, totalValue,
    byName: Object.values(byName).map(g => ({
      name: g.name, count: g.count,
      colors: [...g.colors].join(', '),
      sizes: [...g.sizes].join(', ')
    }))
  };
}

// ====== 看板 ======
async function getDashboardStats() {
  const membersResult = await query('SELECT * FROM members ORDER BY updated_at DESC');
  const members = membersResult.rows;
  const purchasesResult = await query(
    `SELECT p.*, m.name AS member_name FROM purchases p LEFT JOIN members m ON p.member_id = m.id ORDER BY p.created_at DESC`
  );
  const purchases = purchasesResult.rows;
  const productsResult = await query('SELECT * FROM products');
  const products = productsResult.rows;

  const todayStr = new Date().toISOString().substring(0, 10);
  const monthStr = new Date().toISOString().substring(0, 7);

  const todayPurchases = purchases.filter(p => p.created_at && p.created_at.toISOString().substring(0, 10) === todayStr);
  const monthPurchases = purchases.filter(p => p.created_at && p.created_at.toISOString().substring(0, 7) === monthStr);

  const todaySales = todayPurchases.reduce((sum, p) => sum + parseFloat(p.amount), 0);
  const monthSales = monthPurchases.reduce((sum, p) => sum + parseFloat(p.amount), 0);
  const totalSales = purchases.reduce((sum, p) => sum + parseFloat(p.amount), 0);

  const inStockCount = products.filter(p => p.status === 'in_stock').length;
  const soldCount = products.filter(p => p.status === 'sold').length;

  const recentMembers = members.slice(0, 5);

  return {
    memberCount: members.length,
    todaySales, monthSales, totalSales,
    todayPurchases: todayPurchases.length,
    todayPurchasesList: todayPurchases.slice(0, 10),
    recentMembers,
    inStockCount, soldCount
  };
}

// ====== 设置 ======
async function getPointsRate() {
  const result = await query("SELECT value FROM settings WHERE key = 'pointsRate'");
  return parseFloat(result.rows[0]?.value || '1');
}
async function setPointsRate(rate) {
  await query("UPDATE settings SET value = $1 WHERE key = 'pointsRate'", [String(rate)]);
}
async function getPointsExchangeRate() {
  const result = await query("SELECT value FROM settings WHERE key = 'pointsExchangeRate'");
  return parseInt(result.rows[0]?.value || '100');
}
async function setPointsExchangeRate(rate) {
  await query("UPDATE settings SET value = $1 WHERE key = 'pointsExchangeRate'", [String(rate)]);
}

module.exports = {
  initDB,
  getMembers, getMember, addMember, updateMember, deleteMember,
  getPurchases, addPurchase, deletePurchase,
  getProducts, getProduct, getNextProductId, addProducts, updateProduct, scanProduct, getProductStats,
  getDashboardStats,
  getPointsRate, setPointsRate, getPointsExchangeRate, setPointsExchangeRate
};
