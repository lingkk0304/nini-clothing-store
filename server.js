const express = require('express');
const path = require('path');
const db = require('./database');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// 中间件：使数据库函数可用
app.use(async (req, res, next) => {
  res.locals.db = db;
  next();
});

// ====== 首页看板 ======
app.get('/', async (req, res) => {
  try {
    const stats = await db.getDashboardStats();
    res.render('dashboard', { stats });
  } catch (e) { console.error('Dashboard error:', e); res.status(500).send('服务器错误'); }
});

// ====== 会员管理 ======
app.get('/members', async (req, res) => {
  try {
    const search = req.query.search || '';
    const members = await db.getMembers(search);
    const levels = ['普通会员', '银卡会员', '金卡会员', '钻石会员'];
    res.render('members', { members, search, levels });
  } catch (e) { console.error('Members error:', e); res.status(500).send('服务器错误'); }
});

app.get('/members/add', (req, res) => {
  const levels = ['普通会员', '银卡会员', '金卡会员', '钻石会员'];
  res.render('member-form', { member: null, levels, title: '添加会员', error: req.query.error || null });
});

app.post('/members/add', async (req, res) => {
  try {
    const { name, phone, wechat, gender, birthday, level, notes } = req.body;
    if (!name || !name.trim()) return res.redirect('/members/add?error=请填写会员姓名');
    await db.addMember({ name: name.trim(), phone, wechat, gender, birthday, level, notes });
    res.redirect('/members');
  } catch (e) { console.error('Add member error:', e); res.status(500).send('服务器错误'); }
});

app.get('/members/:id', async (req, res) => {
  try {
    const member = await db.getMember(parseInt(req.params.id));
    if (!member) return res.redirect('/members');
    const purchases = await db.getPurchases(member.id, 100);
    const levels = ['普通会员', '银卡会员', '金卡会员', '钻石会员'];
    const memberProducts = await db.getProducts({ member_id: member.id });
    res.render('member-detail', { member, purchases, levels, error: req.query.error || null, success: req.query.success || null, memberProducts });
  } catch (e) { console.error('Member detail error:', e); res.status(500).send('服务器错误'); }
});

app.post('/members/:id/update', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, phone, wechat, gender, birthday, level, balance, notes } = req.body;
    if (!name || !name.trim()) return res.redirect(`/members/${id}?error=请填写会员姓名`);
    await db.updateMember(id, { name: name.trim(), phone, wechat, gender, birthday, level, balance: parseFloat(balance) || 0, notes });
    res.redirect(`/members/${id}?success=保存成功`);
  } catch (e) { console.error('Update member error:', e); res.status(500).send('服务器错误'); }
});

app.post('/members/:id/delete', async (req, res) => {
  try {
    await db.deleteMember(parseInt(req.params.id));
    res.redirect('/members');
  } catch (e) { console.error('Delete member error:', e); res.status(500).send('服务器错误'); }
});

// ====== 消费记录 ======
app.get('/purchases', async (req, res) => {
  try {
    const memberId = req.query.member_id ? parseInt(req.query.member_id) : null;
    const purchases = await db.getPurchases(memberId, 200);
    const members = await db.getMembers();
    res.render('purchases', { purchases, members, memberId });
  } catch (e) { console.error('Purchases error:', e); res.status(500).send('服务器错误'); }
});

app.get('/purchases/add', async (req, res) => {
  try {
    const members = await db.getMembers();
    const selectedMemberId = req.query.member_id ? parseInt(req.query.member_id) : '';
    const exchangeRate = await db.getPointsExchangeRate();
    const products = await db.getProducts({ status: 'in_stock' });
    res.render('purchase-add', { members, selectedMemberId, exchangeRate, products, error: req.query.error || null });
  } catch (e) { console.error('Purchase add error:', e); res.status(500).send('服务器错误'); }
});

app.post('/purchases/add', async (req, res) => {
  try {
    const { member_id, amount, payment_method, items, notes, points_used, product_ids } = req.body;
    const mid = parseInt(member_id);
    const amt = parseFloat(amount);
    if (!mid || !amt || amt <= 0) return res.redirect('/purchases/add?error=请选择会员并输入有效金额');
    const pids = Array.isArray(product_ids) ? product_ids : (product_ids ? [product_ids] : []);
    await db.addPurchase({
      member_id: mid, amount: amt, payment_method: payment_method || '微信',
      items: items || '', notes: notes || '', points_used: parseInt(points_used) || 0,
      product_ids: pids
    });
    res.redirect('/purchases');
  } catch (e) { console.error('Add purchase error:', e); res.status(500).send('服务器错误'); }
});

app.post('/purchases/:id/delete', async (req, res) => {
  try {
    await db.deletePurchase(parseInt(req.params.id));
    res.redirect('/purchases');
  } catch (e) { console.error('Delete purchase error:', e); res.status(500).send('服务器错误'); }
});

// ====== 库存管理 ======
app.get('/inventory', async (req, res) => {
  try {
    const status = req.query.status || '';
    const filters = {};
    if (status) filters.status = status;
    const products = await db.getProducts(filters);
    const stats = await db.getProductStats();
    res.render('inventory', { products, stats, currentStatus: status });
  } catch (e) { console.error('Inventory error:', e); res.status(500).send('服务器错误'); }
});

app.get('/inventory/add', async (req, res) => {
  try {
    const nextId = await db.getNextProductId();
    res.render('inventory-add', { nextId });
  } catch (e) { console.error('Inventory add error:', e); res.status(500).send('服务器错误'); }
});

app.post('/inventory/add', async (req, res) => {
  try {
    const { count, name, color, size, purchase_price, selling_price, notes } = req.body;
    const c = parseInt(count) || 1;
    if (!name || !name.trim()) return res.redirect('/inventory/add?error=请填写款式名称');
    const result = await db.addProducts({ count: Math.min(c, 500), name: name.trim(), color, size, purchase_price, selling_price, notes });
    res.redirect(`/inventory?msg=成功添加 ${c} 件商品（编号 ${result.startId}-${result.endId}）`);
  } catch (e) { console.error('Add products error:', e); res.status(500).send('服务器错误'); }
});

app.get('/inventory/scan-camera', (req, res) => {
  res.render('scan-camera');
});

app.get('/api/product/:id', async (req, res) => {
  try {
    const product = await db.getProduct(parseInt(req.params.id));
    if (product) {
      res.json(product);
    } else {
      res.status(404).json({ error: 'not found' });
    }
  } catch (e) { res.status(500).json({ error: 'server error' }); }
});

app.get('/inventory/scan', async (req, res) => {
  try {
    const { action, id } = req.query;
    let scanResult = null;
    let product = null;
    let msg = null;
    if (id && action) {
      if (action === 'in') {
        scanResult = await db.scanProduct(id, 'in');
        msg = scanResult.msg;
        product = scanResult.product;
      } else if (action === 'out') {
        const memberId = req.query.member_id ? parseInt(req.query.member_id) : null;
        scanResult = await db.scanProduct(id, 'out', memberId);
        msg = scanResult.msg;
        product = scanResult.product;
      }
    }
    const members = await db.getMembers();
    const inStockCount = (await db.getProductStats()).inStock;
    res.render('inventory-scan', { members, scanResult, product, msg, action, queryId: id || '' });
  } catch (e) { console.error('Scan error:', e); res.status(500).send('服务器错误'); }
});

app.post('/inventory/scan', (req, res) => {
  const { scan_id, action, member_id } = req.body;
  if (!scan_id || !action) return res.redirect('/inventory/scan?msg=请扫码输入商品编号');
  let url = `/inventory/scan?id=${scan_id}&action=${action}`;
  if (member_id) url += `&member_id=${member_id}`;
  res.redirect(url);
});

app.get('/inventory/qrcodes', async (req, res) => {
  try {
    const products = await db.getProducts();
    const startId = parseInt(req.query.start) || 0;
    const endId = parseInt(req.query.end) || 0;
    let filtered = products;
    if (startId && endId) filtered = products.filter(p => p.id >= startId && p.id <= endId);
    else if (startId) filtered = products.filter(p => p.id >= startId);
    const baseUrl = `${req.protocol}://${req.hostname}:${PORT}`;
    res.render('inventory-qrcodes', { products: filtered, baseUrl });
  } catch (e) { console.error('QR codes error:', e); res.status(500).send('服务器错误'); }
});

app.get('/inventory/:id', async (req, res) => {
  try {
    const product = await db.getProduct(parseInt(req.params.id));
    if (!product) return res.redirect('/inventory');
    const member = product.member_id ? await db.getMember(product.member_id) : null;
    res.render('inventory-detail', { product, member });
  } catch (e) { console.error('Inventory detail error:', e); res.status(500).send('服务器错误'); }
});

app.post('/inventory/:id/update', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, color, size, purchase_price, selling_price, notes, status } = req.body;
    await db.updateProduct(id, {
      name: name.trim(), color, size, purchase_price: parseFloat(purchase_price) || 0,
      selling_price: parseFloat(selling_price) || 0, notes, status
    });
    res.redirect(`/inventory/${id}`);
  } catch (e) { console.error('Update product error:', e); res.status(500).send('服务器错误'); }
});

// ====== 设置 ======
app.get('/settings', async (req, res) => {
  try {
    const rate = await db.getPointsRate();
    const exchangeRate = await db.getPointsExchangeRate();
    res.render('settings', { rate, exchangeRate, msg: req.query.msg || null });
  } catch (e) { console.error('Settings error:', e); res.status(500).send('服务器错误'); }
});

app.post('/settings/points', async (req, res) => {
  try {
    await db.setPointsRate(parseFloat(req.body.rate) || 1);
    res.redirect('/settings?msg=保存成功');
  } catch (e) { console.error('Settings points error:', e); res.status(500).send('服务器错误'); }
});

app.post('/settings/exchange', async (req, res) => {
  try {
    await db.setPointsExchangeRate(parseInt(req.body.exchangeRate) || 100);
    res.redirect('/settings?msg=保存成功');
  } catch (e) { console.error('Settings exchange error:', e); res.status(500).send('服务器错误'); }
});

// ====== 启动 ======
async function start() {
  await db.initDB();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  ✅ NiNi服装店 · 会员管理系统已启动！`);
    console.log(`  📍 http://localhost:${PORT}`);
    console.log(`  ⏹  Ctrl+C 停止\n`);
  });
}

start().catch(e => {
  console.error('启动失败:', e);
  process.exit(1);
});
