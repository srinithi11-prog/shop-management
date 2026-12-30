const express = require("express");
const mysql = require("mysql2");
const cors = require("cors");
const path = require("path");

const app = express();

// Today's date in the shop's own time zone (toISOString() gives the UTC date, i.e. yesterday before 5:30 AM IST)
function localDate() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
app.use(express.json());
app.use(cors());

// Serve frontend HTML files from the frontend folder
app.use(express.static(path.join(__dirname, "frontend")));

// Root route - serve index.html
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "frontend", "index.html"));
});

// If the one-time database upgrade could not run, say so clearly instead of failing quietly
let SCHEMA_ERROR = null;
app.use((req, res, next) => {
  if (SCHEMA_ERROR) return res.status(503).json({ error: SCHEMA_ERROR });
  next();
});

const db = mysql.createConnection({
  host: "localhost",
  user: "shopuser",
  password: "1234",
  database: "shop_management"
});

db.connect(err => {
  if (err) console.log("DB Error:", err);
  else console.log("DB Connected");
});

// ================= LOGIN =================
app.post("/login", (req, res) => {
  const { username, password } = req.body;
  db.query("SELECT * FROM users WHERE username=? AND password=?", [username, password], (err, r) => {
    if (err) return res.json({ success: false });
    if (r.length > 0) res.json({ success: true, username: r[0].username });
    else res.json({ success: false });
  });
});

// ================= FINANCIAL YEAR =================
app.get("/financial-years", (req, res) => {
  db.query("SELECT * FROM financial_years ORDER BY start_date DESC", (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.get("/active-year", (req, res) => {
  db.query("SELECT * FROM financial_years WHERE is_active=1 LIMIT 1", (err, r) => {
    if (err || !r.length) return res.json(null);
    res.json(r[0]);
  });
});

app.post("/financial-year", (req, res) => {
  const { year_label, start_date, end_date } = req.body;
  db.query("UPDATE financial_years SET is_active=0", () => {
    db.query(
      "INSERT INTO financial_years (year_label, start_date, end_date, is_active) VALUES (?,?,?,1)",
      [year_label, start_date, end_date],
      (err, r) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ success: true, fy_id: r.insertId });
      }
    );
  });
});

app.post("/set-active-year", (req, res) => {
  const { fy_id } = req.body;
  db.query("UPDATE financial_years SET is_active=0", () => {
    db.query("UPDATE financial_years SET is_active=1 WHERE fy_id=?", [fy_id], (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    });
  });
});

// ================= PRODUCTS =================
// TABLE: products — product_id, product_code, name, hsn_code, brand
app.get("/products", (req, res) => {
  const { brand } = req.query;
  const sql = brand
    ? "SELECT * FROM products WHERE brand=? ORDER BY name"
    : "SELECT * FROM products ORDER BY name";
  db.query(sql, brand ? [brand] : [], (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

// Get product by product_code (for ID lookup in billing)
app.get("/product-by-code/:code", (req, res) => {
  db.query(
    "SELECT * FROM products WHERE product_code=?",
    [req.params.code],
    (err, r) => {
      if (err) return res.json(null);
      if (!r.length) return res.json(null);
      res.json(r[0]);
    }
  );
});

app.post("/products", (req, res) => {
  const { name, hsn_code, brand, product_code, wholesale_price } = req.body;
  if (!name) return res.status(400).json({ error: "Product name required" });
  const wp = (wholesale_price === undefined || wholesale_price === null || wholesale_price === "") ? null : parseFloat(wholesale_price);
  if (wp !== null && !(wp > 0)) return res.status(400).json({ error: "Wholesale price must be a positive number" });
  db.query(
    "INSERT INTO products (name, hsn_code, brand, product_code, wholesale_price) VALUES (?,?,?,?,?)",
    [name, hsn_code || null, brand || null, product_code || null, wp],
    (err, r) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ product_id: r.insertId });
    }
  );
});

app.delete("/product/:id", (req, res) => {
  const pid = req.params.id;
  // Step 1: Set batch_id to NULL in bill_items for all batches of this product
  // (so FK constraint won't block batch deletion)
  db.query(
    "UPDATE bill_items SET batch_id=NULL WHERE batch_id IN (SELECT batch_id FROM product_batches WHERE product_id=?)",
    [pid], (err1) => {
      if (err1) return res.status(500).json({ error: "Step1: " + err1.message });
      // Step 2: Delete all batches for this product
      db.query("DELETE FROM product_batches WHERE product_id=?", [pid], (err2) => {
        if (err2) return res.status(500).json({ error: "Step2: " + err2.message });
        // Step 3: Delete the product itself
        db.query("DELETE FROM products WHERE product_id=?", [pid], (err3) => {
          if (err3) return res.status(500).json({ error: "Step3: " + err3.message });
          res.json({ success: true });
        });
      });
    }
  );
});

// ── STOCK HISTORY for one product: every purchase (in) and every bill / return (out or back in), with a running total ──
app.get("/stock-ledger/:product_id", async (req, res) => {
  try {
    const pdb = db.promise(), pid = req.params.product_id;
    const [[prod]] = await pdb.query("SELECT product_id, name, brand, product_code FROM products WHERE product_id=?", [pid]);
    if (!prod) return res.status(404).json({ error: "Product not found" });
    const [batches] = await pdb.query("SELECT batch_id, mrp, purchase_price, quantity, remaining_quantity, DATE_FORMAT(purchase_date,'%Y-%m-%d') AS d FROM product_batches WHERE product_id=? ORDER BY batch_id", [pid]);
    const [lines] = await pdb.query(`
      SELECT bi.item_id, bi.batch_id, bi.quantity, COALESCE(bi.short_qty,0) AS short_qty, bi.restocked, bi.selling_price,
             b.bill_id, b.bill_type, b.cancelled, DATE_FORMAT(b.bill_date,'%Y-%m-%d') AS d, COALESCE(c.name,'Walk-in') AS customer
      FROM bill_items bi JOIN bills b ON b.bill_id=bi.bill_id
      LEFT JOIN customers c ON c.customer_id=b.customer_id
      WHERE bi.product_id=? ORDER BY b.bill_date, b.bill_id, bi.item_id`, [pid]);
    const ev = [];
    batches.forEach(x => ev.push({ date: x.d || "", order: 0, kind: "BOUGHT", text: "Stock added (₹" + parseFloat(x.mrp).toFixed(2) + " batch)", change: x.quantity, batch_id: x.batch_id }));
    lines.forEach(l => {
      const ret = l.bill_type === "RETURN";
      let change = 0;
      if (!l.cancelled) change = l.quantity > 0 ? -(l.quantity - l.short_qty) : (l.restocked ? -l.quantity : 0);
      ev.push({ date: l.d || "", order: 1, kind: ret ? "RETURN" : "SOLD", text: (ret ? "Return R-" : "Bill Q-") + l.bill_id + " — " + l.customer + (l.cancelled ? " (CANCELLED)" : "") + (ret && !l.restocked ? " (not put back in stock)" : "") + (l.short_qty ? " (" + l.short_qty + " were short)" : ""),
                id: l.bill_id, qty: Math.abs(l.quantity), change, cancelled: !!l.cancelled, batch_id: l.batch_id });
    });
    ev.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order));
    let run = 0; ev.forEach(e => { run += e.change; e.balance = run; });
    const actual = batches.reduce((t, b) => t + b.remaining_quantity, 0);
    res.json({ product: prod, batches, events: ev, expected: Math.max(0, run), actual, diff: actual - Math.max(0, run) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── STOCK CHECK (read-only): compares each batch's stock with what its purchases and bills say it should be ──
// expected = units bought - units taken by bills that are not cancelled (+ units back from restocked returns)
const STOCK_CHECK_SQL = `
  SELECT pb.batch_id, p.product_id, p.name AS product_name, p.brand, pb.mrp, pb.quantity AS bought, pb.remaining_quantity AS shown,
         COALESCE(SUM(CASE WHEN b.bill_id IS NULL OR b.cancelled=1 THEN 0
                           WHEN bi.quantity > 0 THEN bi.quantity - COALESCE(bi.short_qty,0)
                           WHEN bi.restocked = 1 THEN bi.quantity ELSE 0 END), 0) AS net_sold
  FROM product_batches pb
  JOIN products p ON p.product_id = pb.product_id
  LEFT JOIN bill_items bi ON bi.batch_id = pb.batch_id
  LEFT JOIN bills b ON b.bill_id = bi.bill_id
  GROUP BY pb.batch_id, p.product_id, p.name, p.brand, pb.mrp, pb.quantity, pb.remaining_quantity`;
app.get("/stock-check", async (req, res) => {
  try {
    const [r] = await db.promise().query(STOCK_CHECK_SQL);
    const all = r.map(x => {
      const expected = Math.max(0, x.bought - parseFloat(x.net_sold));
      return { batch_id: x.batch_id, product_id: x.product_id, product_name: x.product_name, brand: x.brand,
               mrp: parseFloat(x.mrp), bought: x.bought, sold: parseFloat(x.net_sold), shown: x.shown, expected, diff: x.shown - expected };
    });
    res.json({ checked: all.length, wrong: all.filter(x => x.diff !== 0) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// sets ONE batch to the figure the bills say it should be (only when the user presses Fix)
app.post("/stock-fix/:batch_id", async (req, res) => {
  try {
    const pdb = db.promise();
    const [r] = await pdb.query(STOCK_CHECK_SQL.replace("GROUP BY", "WHERE pb.batch_id = ? GROUP BY"), [req.params.batch_id]);
    if (!r.length) return res.status(404).json({ error: "Batch not found" });
    const expected = Math.max(0, r[0].bought - parseFloat(r[0].net_sold));
    await pdb.query("UPDATE product_batches SET remaining_quantity=? WHERE batch_id=?", [expected, req.params.batch_id]);
    res.json({ success: true, was: r[0].shown, now: expected });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/stock-worth", (req, res) => {
  db.query("SELECT SUM(remaining_quantity * mrp) as worth FROM product_batches", (err, r) => {
    if (err) return res.json({ worth: 0 });
    res.json({ worth: parseFloat(r[0].worth) || 0 });
  });
});

// ================= BATCHES =================
app.get("/batches/:product_id", (req, res) => {
  db.query(
    "SELECT * FROM product_batches WHERE product_id=? AND (remaining_quantity > 0 OR batch_id=?) ORDER BY purchase_date ASC",
    [req.params.product_id, parseInt(req.query.include) || 0],
    (err, r) => {
      if (err) return res.json([]);
      res.json(r);
    }
  );
});

app.get("/all-batches/:product_id", (req, res) => {
  db.query(
    "SELECT * FROM product_batches WHERE product_id=? ORDER BY purchase_date DESC",
    [req.params.product_id],
    (err, r) => {
      if (err) return res.json([]);
      res.json(r);
    }
  );
});

app.post("/add-batch", (req, res) => {
  const { product_id, purchase_price, mrp, quantity, purchase_date, min_stock } = req.body;
  if (!product_id || !purchase_price || !mrp || !quantity) {
    return res.status(400).json({ error: "product_id, purchase_price, mrp, quantity required" });
  }
  const date = purchase_date || localDate();
  db.query(
    "INSERT INTO product_batches (product_id, purchase_price, quantity, remaining_quantity, mrp, gst_percent, purchase_date, min_stock) VALUES (?,?,?,?,?,0,?,?)",
    [product_id, purchase_price, quantity, quantity, mrp, date, min_stock || 5],
    (err, r) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ batch_id: r.insertId });
    }
  );
});

app.delete("/batch/:id", (req, res) => {
  db.query("DELETE FROM product_batches WHERE batch_id=?", [req.params.id], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.send("Deleted");
  });
});

app.get("/product-stock/:product_id", (req, res) => {
  db.query(
    "SELECT SUM(remaining_quantity) as total_stock FROM product_batches WHERE product_id=?",
    [req.params.product_id],
    (err, r) => {
      if (err) return res.json({ total_stock: 0 });
      res.json({ total_stock: r[0].total_stock || 0 });
    }
  );
});

// ================= CUSTOMERS =================
app.get("/customers", (req, res) => {
  db.query("SELECT * FROM customers ORDER BY name", (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.get("/customer/:id", (req, res) => {
  db.query("SELECT * FROM customers WHERE customer_id=?", [req.params.id], (err, r) => {
    if (err || !r.length) return res.json(null);
    res.json(r[0]);
  });
});

app.post("/customers", (req, res) => {
  const { name, phone, address, gstin } = req.body;
  if (!name) return res.status(400).json({ error: "Name required" });
  db.query(
    "INSERT INTO customers (name, phone, address, gstin, balance) VALUES (?,?,?,?,0)",
    [name, phone || null, address || null, gstin || null],
    (err, r) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ customer_id: r.insertId });
    }
  );
});

app.delete("/customer/:id", (req, res) => {
  // Don't let a customer who still owes (or is owed) money be deleted: the amount would vanish
  db.query("SELECT balance FROM customers WHERE customer_id=?", [req.params.id], (e0, rows) => {
    if (e0) return res.status(500).json({ error: e0.message });
    if (!rows.length) return res.status(404).json({ error: "Customer not found" });
    const bal = parseFloat(rows[0].balance) || 0;
    if (Math.abs(bal) >= 0.005) {
      return res.status(400).json({ error: "Can't delete: this customer has an outstanding balance of ₹" + bal.toFixed(2) + ". Clear it first (record the payment)." });
    }
    db.query("DELETE FROM customers WHERE customer_id=?", [req.params.id], (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.send("Deleted");
    });
  });
});

app.get("/customer-history/:id", (req, res) => {
  db.query(
    "SELECT bill_id, bill_date, payment_mode, cancelled, grand_total FROM bills WHERE customer_id=? ORDER BY bill_date DESC",
    [req.params.id],
    (err, r) => {
      if (err) return res.json([]);
      res.json(r);
    }
  );
});

// ================= TRANSACTIONS =================
app.post("/transactions", (req, res) => {
  const { customer_id, txn_type, amount } = req.body;
  db.query(
    "INSERT INTO transactions (customer_id, txn_type, amount, txn_date) VALUES (?,?,?,NOW())",
    [customer_id, txn_type, amount],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      const sql = txn_type === "CREDIT"
        ? "UPDATE customers SET balance = balance + ? WHERE customer_id=?"
        : "UPDATE customers SET balance = balance - ? WHERE customer_id=?";
      db.query(sql, [amount, customer_id]);
      res.send("Done");
    }
  );
});

app.get("/ledger/:id", (req, res) => {
  db.query(
    "SELECT * FROM transactions WHERE customer_id=? ORDER BY txn_date DESC",
    [req.params.id],
    (err, r) => {
      if (err) return res.json([]);
      res.json(r);
    }
  );
});

app.post("/credit-payment", (req, res) => {
  const { customer_id, amount, payment_date, note } = req.body;
  if (!customer_id || !amount) return res.status(400).json({ error: "customer_id and amount required" });
  db.query(
    "INSERT INTO credit_payments (customer_id, amount, payment_date, note) VALUES (?,?,?,?)",
    [customer_id, amount, payment_date || localDate(), note || null],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      db.query("UPDATE customers SET balance = balance - ? WHERE customer_id=?", [amount, customer_id]);
      db.query("INSERT INTO transactions (customer_id, txn_type, amount, txn_date) VALUES (?,'DEBIT',?,NOW())", [customer_id, amount]);
      res.json({ success: true });
    }
  );
});

app.get("/credit-payments/:customer_id", (req, res) => {
  db.query(
    "SELECT * FROM credit_payments WHERE customer_id=? ORDER BY payment_date DESC",
    [req.params.customer_id],
    (err, r) => {
      if (err) return res.json([]);
      res.json(r);
    }
  );
});

// ================= SALES BILLING =================
app.post("/create-bill-multi", async (req, res) => {
  const pdb = db.promise();
  const undo = { billId: null, custId: null, batches: [] };      // so a half-saved bill can be put back
  try {
    let { items, payment_mode, customer_id, walkin_name, walkin_phone, bill_date, bill_type, save_as_regular, allow_oversell } = req.body;
    const billType = String(bill_type || "").toUpperCase() === "WHOLESALE" ? "WHOLESALE" : "RETAIL";
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "No items" });
    const finalDate = bill_date || localDate();
    const okOversell = (allow_oversell === true || allow_oversell === "true" || allow_oversell === 1);

    // ---- 1. check every row BEFORE anything is saved ----
    const rows = [];
    for (let n = 0; n < items.length; n++) {
      const it = items[n], label = "Row " + (n + 1);
      const batch_id = parseInt(it.batch_id), qty = parseInt(it.quantity);
      if (!batch_id) return res.status(400).json({ error: label + ": select the product and its price/batch" });
      if (!(qty > 0)) return res.status(400).json({ error: label + ": quantity must be 1 or more" });
      rows.push({ label, batch_id, qty, rate: parseFloat(it.rate), total: parseFloat(it.total_amount) });
    }
    const [bs] = await pdb.query(
      "SELECT pb.*, p.hsn_code, p.name AS product_name FROM product_batches pb JOIN products p ON pb.product_id=p.product_id WHERE pb.batch_id IN (?)",
      [[...new Set(rows.map(r => r.batch_id))]]);
    const bMap = new Map(bs.map(b => [b.batch_id, b]));
    const need = new Map();                                       // units wanted per batch (same batch may appear twice)
    for (const r of rows) {
      const b = bMap.get(r.batch_id);
      if (!b) return res.status(400).json({ error: r.label + ": that stock batch no longer exists, please reload the page and select the product again" });
      r.b = b;
      r.rate = r.rate > 0 ? r.rate : parseFloat(b.mrp);
      r.total = r.total > 0 ? r.total : r.rate * r.qty;
      need.set(r.batch_id, (need.get(r.batch_id) || 0) + r.qty);
    }
    if (!okOversell) {
      const short = [];
      for (const [bid, n] of need) {
        const b = bMap.get(bid);
        if (n > b.remaining_quantity) short.push(b.product_name + ": " + b.remaining_quantity + " in stock, bill needs " + n);
      }
      if (short.length) return res.status(409).json({ code: "INSUFFICIENT_STOCK", error: "Not enough stock — " + short.join("; ") });
    }
    const grand_total = Math.round(rows.reduce((s, r) => s + r.total, 0) * 100) / 100;

    // ---- 2. customer ----
    const [fyRows] = await pdb.query("SELECT * FROM financial_years WHERE is_active=1 LIMIT 1");
    const fy_id = fyRows.length ? fyRows[0].fy_id : null;
    let cust_id = customer_id || null;
    if (!cust_id && walkin_name) {
      const wantRegular = (save_as_regular === true || save_as_regular === "true" || save_as_regular === 1 || payment_mode === "CREDIT") ? 1 : 0;
      const wname = String(walkin_name).trim();
      // Same name = same customer: reuse it instead of creating a duplicate each bill
      const [found] = await pdb.query("SELECT customer_id FROM customers WHERE LOWER(TRIM(name))=LOWER(?) ORDER BY customer_id LIMIT 1", [wname]);
      if (found.length) {
        cust_id = found[0].customer_id;
        await pdb.query("UPDATE customers SET is_regular = GREATEST(COALESCE(is_regular,0), ?), phone = COALESCE(NULLIF(phone,''), ?) WHERE customer_id=?",
          [wantRegular, walkin_phone || null, cust_id]);
      } else {
        const [c] = await pdb.query("INSERT INTO customers (name, phone, balance, is_regular) VALUES (?,?,0,?)", [wname, walkin_phone || null, wantRegular]);
        cust_id = c.insertId; undo.custId = c.insertId;
      }
    }

    // ---- 3. bill + lines + stock, one after the other ----
    const [br] = await pdb.query(
      "INSERT INTO bills (bill_date, payment_mode, customer_id, fy_id, grand_total, cancelled, bill_type) VALUES (?,?,?,?,?,0,?)",
      [finalDate, payment_mode, cust_id, fy_id, grand_total, billType]);
    const bill_id = br.insertId; undo.billId = bill_id;
    const shortages = [];
    for (const r of rows) {
      // take stock atomically; only what is really there can be taken (the rest is recorded as short_qty so a cancel gives back exactly what was taken)
      const [cur] = await pdb.query("SELECT remaining_quantity FROM product_batches WHERE batch_id=?", [r.batch_id]);
      const have = Math.max(0, cur.length ? cur[0].remaining_quantity : 0);
      const take = Math.min(have, r.qty);
      const [u] = await pdb.query(
        "UPDATE product_batches SET remaining_quantity = remaining_quantity - ? WHERE batch_id=? AND remaining_quantity >= ?", [take, r.batch_id, take]);
      let took = u.affectedRows ? take : 0;
      if (!u.affectedRows && take > 0) {                          // someone else billed it a moment ago: retry once with what is left now
        const [cur2] = await pdb.query("SELECT remaining_quantity FROM product_batches WHERE batch_id=?", [r.batch_id]);
        const t2 = Math.min(Math.max(0, cur2.length ? cur2[0].remaining_quantity : 0), r.qty);
        const [u2] = await pdb.query("UPDATE product_batches SET remaining_quantity = remaining_quantity - ? WHERE batch_id=? AND remaining_quantity >= ?", [t2, r.batch_id, t2]);
        took = u2.affectedRows ? t2 : 0;
      }
      if (took > 0) undo.batches.push([r.batch_id, took]);
      const shortQty = r.qty - took;
      if (shortQty > 0) shortages.push(r.b.product_name + " (" + shortQty + " short)");
      if (shortQty > 0 && !okOversell) throw new Error("Stock changed while saving: " + r.b.product_name + " has only " + took + " left. Please try again.");
      const profit = Math.round((r.rate - parseFloat(r.b.purchase_price)) * r.qty * 100) / 100;
      await pdb.query(
        "INSERT INTO bill_items (bill_id, batch_id, product_id, quantity, selling_price, total_amount, profit, hsn_code, gst_percent, cgst, sgst, short_qty) VALUES (?,?,?,?,?,?,?,?,0,0,0,?)",
        [bill_id, r.batch_id, r.b.product_id || null, r.qty, r.rate, r.total, profit, r.b.hsn_code || "", shortQty]);
    }
    if (payment_mode === "CREDIT" && cust_id) {
      await pdb.query("UPDATE customers SET balance = balance + ? WHERE customer_id=?", [grand_total, cust_id]);
    }
    res.json({ bill_id, total: grand_total, customer_id: cust_id || null, short: shortages });
  } catch (err) {
    try {                                                          // put everything back the way it was
      for (const [bid, q] of undo.batches) await pdb.query("UPDATE product_batches SET remaining_quantity = remaining_quantity + ? WHERE batch_id=?", [q, bid]);
      if (undo.billId) { await pdb.query("DELETE FROM bill_items WHERE bill_id=?", [undo.billId]); await pdb.query("DELETE FROM bills WHERE bill_id=?", [undo.billId]); }
      if (undo.custId) await pdb.query("DELETE FROM customers WHERE customer_id=?", [undo.custId]);
    } catch (e) { /* nothing more we can do */ }
    if (!res.headersSent) res.status(500).json({ error: "Could not save the bill: " + err.message });
  }
});

app.get("/bill/:id", (req, res) => {
  db.query(`
    SELECT b.bill_id, b.bill_date, b.payment_mode, b.cancelled, b.grand_total, b.bill_type,
           COALESCE(c.name,'Walk-in') as customer_name, c.phone, c.address
    FROM bills b LEFT JOIN customers c ON b.customer_id=c.customer_id
    WHERE b.bill_id=?
  `, [req.params.id], (err, bills) => {
    if (err || !bills.length) return res.status(404).json({ error: "Not found" });
    const bill = bills[0];
    db.query(`
      SELECT bi.item_id, bi.batch_id, bi.product_id, bi.quantity,
             bi.selling_price, bi.total_amount, bi.restocked,
             COALESCE(p2.name, p1.name, 'Product') as product_name,
             COALESCE(p2.product_code, p1.product_code, '') as product_code,
             COALESCE(bi.product_id, pb.product_id) as resolved_product_id
      FROM bill_items bi
      LEFT JOIN product_batches pb ON bi.batch_id = pb.batch_id
      LEFT JOIN products p1 ON pb.product_id = p1.product_id
      LEFT JOIN products p2 ON bi.product_id = p2.product_id
      WHERE bi.bill_id=?
    `, [req.params.id], (err2, items) => {
      if (err2) return res.status(500).json({ error: err2.message });
      const isRet = bill.bill_type === "RETURN";
      res.json({
        bill_id: bill.bill_id,
        bill_no: bill.bill_id,
        bill_type: bill.bill_type || "RETAIL",
        is_return: isRet,
        bill_date: bill.bill_date,
        payment_mode: bill.payment_mode,
        cancelled: bill.cancelled,
        customer: bill.customer_name,
        phone: bill.phone || "",
        address: bill.address || "",
        total: Math.abs(parseFloat(bill.grand_total) || items.reduce((s, i) => s + parseFloat(i.total_amount), 0)),
        items: items.map(i => ({
          item_id: i.item_id,
          batch_id: i.batch_id,
          product_id: i.resolved_product_id,
          product_code: i.product_code || "",
          product: i.product_name || "Product",
          quantity: Math.abs(i.quantity),
          rate: parseFloat(i.selling_price),
          total_amount: Math.abs(parseFloat(i.total_amount)),
          restocked: i.restocked
        }))
      });
    });
  });
});

app.get("/search-bills", (req, res) => {
  const { name } = req.query;
  if (!name) return res.json([]);
  db.query(`
    SELECT b.bill_id, b.bill_date, b.payment_mode, b.cancelled,
           COALESCE(b.grand_total,0) as grand_total,
           COALESCE(c.name,'Walk-in') as customer_name, b.bill_type
    FROM bills b LEFT JOIN customers c ON b.customer_id=c.customer_id
    WHERE c.name LIKE ?
    ORDER BY b.bill_date DESC LIMIT 30
  `, [`%${name}%`], (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.post("/cancel-bill/:id", (req, res) => {
  const bill_id = req.params.id;
  db.query("SELECT * FROM bills WHERE bill_id=?", [bill_id], (err, bills) => {
    if (err || !bills.length) return res.status(404).json({ error: "Bill not found" });
    if (bills[0].cancelled) return res.status(400).json({ error: "Already cancelled" });
    const bill = bills[0];
    if (bill.bill_type === "RETURN") return cancelReturnBill(bill, res);

    db.query("SELECT * FROM bill_items WHERE bill_id=?", [bill_id], (err2, items) => {
      if (err2) return res.status(500).json({ error: err2.message });

      // onDone handles completion below

      if (!items.length) {
        // No items - just cancel the bill
        if (bill.payment_mode === "CREDIT" && bill.customer_id) {
          db.query("UPDATE customers SET balance = balance - ? WHERE customer_id=?", [bill.grand_total, bill.customer_id]);
        }
        return db.query("UPDATE bills SET cancelled=1, cancelled_at=NOW() WHERE bill_id=?", [bill_id], () => res.json({ success: true }));
      }

      let doneCount = 0;
      const onDone = () => {
        doneCount++;
        if (doneCount < items.length) return;
        // All stock restored - now cancel bill and adjust credit
        if (bill.payment_mode === "CREDIT" && bill.customer_id) {
          db.query("UPDATE customers SET balance = GREATEST(0, balance - ?) WHERE customer_id=?", [bill.grand_total, bill.customer_id]);
        }
        db.query("UPDATE bills SET cancelled=1, cancelled_at=NOW() WHERE bill_id=?", [bill_id], (err3) => {
          if (err3) return res.status(500).json({ error: err3.message });
          res.json({ success: true });
        });
      };

      items.forEach(item => {
        if (!item.batch_id) return onDone();
        db.query("SELECT * FROM product_batches WHERE batch_id=?", [item.batch_id], (err3, batches) => {
          if (batches && batches.length) {
            // Batch exists - restore stock atomically
            db.query(
              "UPDATE product_batches SET remaining_quantity = remaining_quantity + ? WHERE batch_id=?",
              [Math.max(0, item.quantity - (item.short_qty || 0)), item.batch_id],     // give back only what the bill really took
              () => onDone()
            );
          } else if (item.product_id) {
            // Batch was deleted (stock hit 0) - recreate it with the original quantity
            db.query(
              "INSERT INTO product_batches (product_id, purchase_price, mrp, quantity, remaining_quantity, min_stock) SELECT product_id, purchase_price, selling_price, ?, ?, 5 FROM bill_items WHERE item_id=? LIMIT 1",
              [item.quantity, item.quantity, item.item_id],
              () => onDone()
            );
          } else {
            onDone();
          }
        });
      });
    });
  });
});



// ================= SUPPLIERS =================
app.get("/suppliers", (req, res) => {
  db.query("SELECT * FROM suppliers ORDER BY name", (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.get("/supplier/:id", (req, res) => {
  db.query("SELECT * FROM suppliers WHERE supplier_id=?", [req.params.id], (err, r) => {
    if (err || !r.length) return res.json(null);
    res.json(r[0]);
  });
});

app.post("/suppliers", (req, res) => {
  const { name, phone, address } = req.body;
  if (!name) return res.status(400).json({ error: "Name required" });
  db.query(
    "INSERT INTO suppliers (name, phone, address, balance) VALUES (?,?,?,0)",
    [name, phone || null, address || null],
    (err, r) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ supplier_id: r.insertId });
    }
  );
});

app.delete("/supplier/:id", (req, res) => {
  db.query("DELETE FROM suppliers WHERE supplier_id=?", [req.params.id], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.send("Deleted");
  });
});

// Supplier payment (partial payment to supplier)
app.post("/supplier-payment", (req, res) => {
  const { supplier_id, pb_id, amount, payment_date, note } = req.body;
  if (!supplier_id || !amount) return res.status(400).json({ error: "supplier_id and amount required" });
  db.query(
    "INSERT INTO supplier_payments (supplier_id, pb_id, amount, payment_date, note) VALUES (?,?,?,?,?)",
    [supplier_id, pb_id || null, amount, payment_date || localDate(), note || null],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      // Reduce supplier balance
      db.query("UPDATE suppliers SET balance = balance - ? WHERE supplier_id=?", [amount, supplier_id]);
      // Reduce purchase bill balance if pb_id provided
      if (pb_id) {
        db.query("UPDATE purchase_bills SET paid_amount = paid_amount + ?, balance = balance - ? WHERE pb_id=?", [amount, amount, pb_id]);
      }
      res.json({ success: true });
    }
  );
});

app.get("/supplier-payments/:supplier_id", (req, res) => {
  db.query(
    "SELECT * FROM supplier_payments WHERE supplier_id=? ORDER BY payment_date DESC",
    [req.params.supplier_id],
    (err, r) => {
      if (err) return res.json([]);
      res.json(r);
    }
  );
});

// ================= PURCHASE BILLS =================
app.post("/create-purchase-bill", (req, res) => {
  const { supplier_id, bill_date, payment_mode, items, note, initial_payment } = req.body;
  if (!items || !items.length) return res.status(400).json({ error: "No items" });

  // Validate every row BEFORE touching the database
  for (let n = 0; n < items.length; n++) {
    const it = items[n];
    if (!it.product_id) return res.status(400).json({ error: "Row " + (n + 1) + ": product not selected" });
    if (!(parseInt(it.quantity) > 0)) return res.status(400).json({ error: "Row " + (n + 1) + ": invalid quantity" });
    if (!(parseFloat(it.purchase_price) > 0)) return res.status(400).json({ error: "Row " + (n + 1) + ": invalid purchase price" });
    if (!(parseFloat(it.selling_price) > 0)) return res.status(400).json({ error: "Row " + (n + 1) + ": invalid selling price" });
  }

  const finalDate = bill_date || localDate();
  const total_amount = items.reduce((s, i) => s + (parseFloat(i.purchase_price) * parseInt(i.quantity)), 0);
  const paid_amount = parseFloat(initial_payment) || (payment_mode !== "CREDIT" ? total_amount : 0);
  const balance = total_amount - paid_amount;

  db.query(
    "INSERT INTO purchase_bills (supplier_id, bill_date, payment_mode, total_amount, paid_amount, balance, note) VALUES (?,?,?,?,?,?,?)",
    [supplier_id || null, finalDate, payment_mode, total_amount, paid_amount, balance, note || null],
    (err, result) => {
      if (err) return res.status(500).json({ error: err.message });
      const pb_id = result.insertId;
      const createdBatches = [];

      // If any row fails, undo everything from this bill so nothing is half-saved
      const rollback = (message) => {
        const undo = (k) => {
          if (k >= createdBatches.length) {
            return db.query("DELETE FROM purchase_bills WHERE pb_id=?", [pb_id],
              () => res.status(500).json({ error: message }));
          }
          db.query("DELETE FROM product_batches WHERE batch_id=?", [createdBatches[k]], () => undo(k + 1));
        };
        undo(0);
      };

      const processItem = (idx) => {
        if (idx >= items.length) {
          const finish = () => res.json({ success: true, pb_id, total_amount, paid_amount, balance, items_added: items.length });
          if (payment_mode === "CREDIT" && supplier_id && balance > 0) {
            return db.query("UPDATE suppliers SET balance = balance + ? WHERE supplier_id=?", [balance, supplier_id], finish);
          }
          return finish();
        }
        const item = items[idx];
        const { product_id, quantity, purchase_price, selling_price, min_stock } = item;
        const wpv = parseFloat(item.wholesale_price);
        if (wpv > 0) db.query("UPDATE products SET wholesale_price=? WHERE product_id=?", [wpv, product_id], () => {});

        // New batch = stock added for this product
        db.query(
          "INSERT INTO product_batches (product_id, purchase_price, quantity, remaining_quantity, mrp, gst_percent, purchase_date, min_stock) VALUES (?,?,?,?,?,0,?,?)",
          [product_id, purchase_price, quantity, quantity, selling_price, finalDate, min_stock || 5],
          (err2, batchResult) => {
            if (err2) return rollback("Row " + (idx + 1) + ": could not add stock - " + err2.message);
            createdBatches.push(batchResult.insertId);
            db.query(
              "INSERT INTO purchase_bill_items (pb_id, product_id, batch_id, quantity, purchase_price, selling_price, min_stock) VALUES (?,?,?,?,?,?,?)",
              [pb_id, product_id, batchResult.insertId, quantity, purchase_price, selling_price, min_stock || 5],
              (err3) => {
                if (err3) return rollback("Row " + (idx + 1) + ": could not save bill item - " + err3.message);
                processItem(idx + 1);
              }
            );
          }
        );
      };
      processItem(0);
    }
  );
});

app.get("/purchase-bills", (req, res) => {
  db.query(`
    SELECT pb.*, s.name as supplier_name
    FROM purchase_bills pb
    LEFT JOIN suppliers s ON pb.supplier_id=s.supplier_id
    ORDER BY pb.bill_date DESC
  `, (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.get("/purchase-bill/:id", (req, res) => {
  db.query(`
    SELECT pb.*, s.name as supplier_name, s.phone as supplier_phone, s.address as supplier_address
    FROM purchase_bills pb
    LEFT JOIN suppliers s ON pb.supplier_id=s.supplier_id
    WHERE pb.pb_id=?
  `, [req.params.id], (err, bills) => {
    if (err || !bills.length) return res.status(404).json({ error: "Not found" });
    const bill = bills[0];

    db.query(`
      SELECT pbi.*, p.name as product_name, p.product_code, p.wholesale_price,
             b.remaining_quantity AS batch_remaining,
             (b.quantity - b.remaining_quantity) AS sold_qty
      FROM purchase_bill_items pbi
      LEFT JOIN products p ON pbi.product_id=p.product_id
      LEFT JOIN product_batches b ON b.batch_id=pbi.batch_id
      WHERE pbi.pb_id=?
    `, [req.params.id], (err2, items) => {
      if (err2) return res.status(500).json({ error: err2.message });

      db.query(
        "SELECT * FROM supplier_payments WHERE pb_id=? ORDER BY payment_date DESC",
        [req.params.id],
        (err3, payments) => {
          res.json({
            ...bill,
            items: items || [],
            payments: payments || []
          });
        }
      );
    });
  });
});

// ================= EXPENSES =================
app.get("/expenses", (req, res) => {
  const { month, year } = req.query;
  let sql = "SELECT * FROM expenses WHERE 1=1";
  const params = [];
  if (month) { sql += " AND MONTH(expense_date)=?"; params.push(month); }
  if (year) { sql += " AND YEAR(expense_date)=?"; params.push(year); }
  sql += " ORDER BY expense_date DESC";
  db.query(sql, params, (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.post("/add-expense", (req, res) => {
  const { title, amount, expense_date, category, note } = req.body;
  if (!title || !amount) return res.status(400).json({ error: "Title and amount required" });
  db.query(
    "INSERT INTO expenses (title, amount, expense_date, category, note) VALUES (?,?,?,?,?)",
    [title, amount, expense_date || localDate(), category || "General", note || null],
    (err, r) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ expense_id: r.insertId });
    }
  );
});

app.delete("/expense/:id", (req, res) => {
  db.query("DELETE FROM expenses WHERE expense_id=?", [req.params.id], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.send("Deleted");
  });
});

// ================= REPORTS =================
app.get("/sales-by-date", async (req, res) => {
  // one day (?date=) or a range (?from_date=&to_date=)
  const from = req.query.from_date || req.query.date;
  let to = req.query.to_date || from;
  if (!from) return res.json({ total: 0, bills: [], purchases: [], purchase_total: 0 });
  const date = from;
  if (to < from) to = from;
  try {
    const pdb = db.promise();
    const [r] = await pdb.query(`
      SELECT b.bill_id, b.bill_date, b.payment_mode, b.cancelled,
             COALESCE(b.grand_total,0) as grand_total,
             COALESCE(c.name,'Walk-in') as customer_name,
             b.bill_type, COALESCE(SUM(bi.profit),0) as bill_profit
      FROM bills b
      LEFT JOIN customers c ON b.customer_id=c.customer_id
      LEFT JOIN bill_items bi ON b.bill_id=bi.bill_id
      WHERE DATE(b.bill_date) BETWEEN ? AND ? AND b.cancelled=0
      GROUP BY b.bill_id
      ORDER BY b.bill_date DESC, b.bill_id DESC
    `, [from, to]);
    const [pur] = await pdb.query(`
      SELECT pb.pb_id, pb.bill_date, pb.payment_mode, pb.total_amount, pb.paid_amount, pb.balance,
             COALESCE(s.name,'-') as supplier_name
      FROM purchase_bills pb LEFT JOIN suppliers s ON s.supplier_id=pb.supplier_id
      WHERE DATE(pb.bill_date) BETWEEN ? AND ? ORDER BY pb.bill_date DESC, pb.pb_id DESC
    `, [from, to]);
    const total = r.reduce((s, b) => s + parseFloat(b.grand_total), 0);            // net sales = bills - returns
    const totalProfit = r.reduce((s, b) => s + parseFloat(b.bill_profit), 0);
    const purchase_total = pur.reduce((s, p) => s + parseFloat(p.total_amount || 0), 0);
    const isRet = (b) => b.bill_type === "RETURN";
    const gross_sales = r.filter(b => !isRet(b)).reduce((s, b) => s + parseFloat(b.grand_total), 0);
    const returns_total = -r.filter(isRet).reduce((s, b) => s + parseFloat(b.grand_total), 0);   // shown as a positive amount
    // Net by payment mode (returns are negative, so Cash + UPI + Credit always adds up to the net sales)
    const byMode = { cash: 0, upi: 0, credit: 0, other: 0 };
    for (const b of r) {
      const m = String(b.payment_mode || "").toUpperCase();
      byMode[m === "CASH" ? "cash" : m === "UPI" ? "upi" : m === "CREDIT" ? "credit" : "other"] += parseFloat(b.grand_total);
    }
    res.json({
      total, gross_sales, returns_total, total_profit: totalProfit,
      bill_count: r.filter(b => !isRet(b)).length, return_count: r.filter(isRet).length,
      cash_total: byMode.cash, upi_total: byMode.upi, credit_total: byMode.credit, other_total: byMode.other,
      bills: r, purchases: pur, purchase_total
    });
  } catch (e) {
    res.json({ total: 0, bills: [], purchases: [], purchase_total: 0 });
  }
});

app.get("/sales-today", (req, res) => {
  db.query("SELECT SUM(grand_total) as total FROM bills WHERE DATE(bill_date)=CURDATE() AND cancelled=0", (err, r) => {
    if (err) return res.json({ total: 0 });
    res.json({ total: parseFloat(r[0].total) || 0 });
  });
});

app.get("/monthly-profit", async (req, res) => {
  const y = req.query.year || new Date().getFullYear();
  try {
    const pdb = db.promise();
    // Sales and profit are summed separately: joining bill_items would repeat grand_total once per item
    const [sales] = await pdb.query(`SELECT MONTH(bill_date) as month, SUM(grand_total) as sales,
        SUM(CASE WHEN bill_type<>'RETURN' THEN grand_total ELSE 0 END) as gross_sales,
        SUM(CASE WHEN bill_type='RETURN' THEN -grand_total ELSE 0 END) as returns
      FROM bills WHERE YEAR(bill_date)=? AND cancelled=0 GROUP BY MONTH(bill_date)`, [y]);
    const [prof] = await pdb.query(`SELECT MONTH(b.bill_date) as month, COALESCE(SUM(bi.profit),0) as gross_profit
      FROM bills b JOIN bill_items bi ON b.bill_id=bi.bill_id WHERE YEAR(b.bill_date)=? AND b.cancelled=0 GROUP BY MONTH(b.bill_date)`, [y]);
    const [expenses] = await pdb.query("SELECT MONTH(expense_date) as month, SUM(amount) as expense FROM expenses WHERE YEAR(expense_date)=? GROUP BY MONTH(expense_date)", [y]);
    const [purch] = await pdb.query("SELECT MONTH(bill_date) as month, SUM(total_amount) as purchases FROM purchase_bills WHERE YEAR(bill_date)=? GROUP BY MONTH(bill_date)", [y]);
    const monthNames = ["","Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const months = new Set([...sales, ...expenses, ...purch].map(x => x.month));
    const num = (arr, m, k) => { const f = arr.find(x => x.month === m); return f ? (parseFloat(f[k]) || 0) : 0; };
    res.json([...months].sort((a, b) => a - b).map(m => {
      const grossProfit = num(prof, m, "gross_profit"), expAmt = num(expenses, m, "expense");
      return {
        month: m, month_name: monthNames[m],
        sales: num(sales, m, "sales"),            // net: bills minus returns
        gross_sales: num(sales, m, "gross_sales"),
        returns: num(sales, m, "returns"),
        purchases: num(purch, m, "purchases"),   // money spent buying stock
        gross_profit: grossProfit,
        expense: expAmt,
        net_profit: grossProfit - expAmt
      };
    }));
  } catch (e) { res.json([]); }
});

app.get("/yearly-profit", async (req, res) => {
  const y = req.query.year || new Date().getFullYear();
  try {
    const pdb = db.promise();
    const [[s]] = await pdb.query(`SELECT SUM(grand_total) as sales,
        SUM(CASE WHEN bill_type<>'RETURN' THEN grand_total ELSE 0 END) as gross_sales,
        SUM(CASE WHEN bill_type='RETURN' THEN -grand_total ELSE 0 END) as returns
      FROM bills WHERE YEAR(bill_date)=? AND cancelled=0`, [y]);
    const [[g]] = await pdb.query("SELECT COALESCE(SUM(bi.profit),0) as gross_profit FROM bills b JOIN bill_items bi ON b.bill_id=bi.bill_id WHERE YEAR(b.bill_date)=? AND b.cancelled=0", [y]);
    const [[e]] = await pdb.query("SELECT SUM(amount) as expense FROM expenses WHERE YEAR(expense_date)=?", [y]);
    const [[p]] = await pdb.query("SELECT SUM(total_amount) as purchases FROM purchase_bills WHERE YEAR(bill_date)=?", [y]);
    const sales = parseFloat(s.sales) || 0, gross_profit = parseFloat(g.gross_profit) || 0;
    const expense = parseFloat(e.expense) || 0, purchases = parseFloat(p.purchases) || 0;
    res.json({ year: y, sales, gross_sales: parseFloat(s.gross_sales) || 0, returns: parseFloat(s.returns) || 0, purchases, expense, gross_profit,
      net_profit: gross_profit - expense, profit: gross_profit - expense });
  } catch (err) {
    res.json({ sales: 0, purchases: 0, expense: 0, gross_profit: 0, net_profit: 0, year: y });
  }
});

app.get("/profit", (req, res) => {
  db.query("SELECT SUM(grand_total) as sales FROM bills WHERE cancelled=0", (e, s) => {
    if (e) return res.json({ sales: 0, expense: 0, profit: 0 });
    db.query("SELECT SUM(amount) as expense FROM expenses", (e2, ex) => {
      if (e2) return res.json({ sales: 0, expense: 0, profit: 0 });
      const sales = parseFloat(s[0].sales) || 0;
      const expense = parseFloat(ex[0].expense) || 0;
      res.json({ sales, expense, profit: sales - expense });
    });
  });
});

app.get("/sales-graph", (req, res) => {
  db.query("SELECT DATE(bill_date) as date, SUM(grand_total) as total FROM bills WHERE cancelled=0 GROUP BY DATE(bill_date) ORDER BY date DESC LIMIT 30", (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.get("/top-products", (req, res) => {
  db.query(`
    SELECT p.name, SUM(bi.quantity) as qty
    FROM bill_items bi
    LEFT JOIN product_batches pb ON bi.batch_id=pb.batch_id
    LEFT JOIN products p ON pb.product_id=p.product_id
    JOIN bills b ON bi.bill_id=b.bill_id
    WHERE p.name IS NOT NULL AND b.cancelled=0
    GROUP BY p.product_id ORDER BY qty DESC LIMIT 5
  `, (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.get("/low-stock", (req, res) => {
  db.query(`
    SELECT p.product_id, p.name as product_name, p.brand,
           SUM(pb.remaining_quantity) as total_stock, MIN(pb.min_stock) as min_stock
    FROM products p JOIN product_batches pb ON p.product_id=pb.product_id
    GROUP BY p.product_id, p.name, p.brand
    HAVING total_stock < MIN(pb.min_stock)
  `, (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

app.get("/stock-alert", (req, res) => {
  db.query(`
    SELECT p.product_id, p.name as product_name, p.brand,
           SUM(pb.remaining_quantity) as total_stock, MIN(pb.min_stock) as min_stock
    FROM products p JOIN product_batches pb ON p.product_id=pb.product_id
    GROUP BY p.product_id, p.name, p.brand
    HAVING total_stock < MIN(pb.min_stock)
  `, (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

// ================= QUOTATIONS =================
app.post("/create-quotation", (req, res) => {
  let { items, customer_id, customer_name, customer_phone, quot_date, note } = req.body;
  if (!items || !items.length) return res.status(400).json({ error: "No items" });
  const finalDate = quot_date || localDate();
  const total_amount = items.reduce((s, i) => s + parseFloat(i.rate) * parseInt(i.quantity), 0);
  const discount_total = items.reduce((s, i) => s + parseFloat(i.discount_amt || 0), 0);
  const net_amount = total_amount - discount_total;

  const saveQuot = (cust_id, cust_name, cust_phone) => {
    db.query(
      "INSERT INTO quotations (customer_id, customer_name, customer_phone, quot_date, total_amount, discount_total, net_amount, status, note) VALUES (?,?,?,?,?,?,?,'OPEN',?)",
      [cust_id || null, cust_name || null, cust_phone || null, finalDate, total_amount, discount_total, net_amount, note || null],
      (err, result) => {
        if (err) return res.status(500).json({ error: err.message });
        const quot_id = result.insertId;
        let done = 0;
        items.forEach(item => {
          const disc_amt = parseFloat(item.rate) * parseInt(item.quantity) * parseFloat(item.discount_pct || 0) / 100;
          const total = parseFloat(item.rate) * parseInt(item.quantity) - disc_amt;
          db.query(
            "INSERT INTO quotation_items (quot_id, product_id, batch_id, product_name, quantity, rate, discount_pct, discount_amt, total_amount) VALUES (?,?,?,?,?,?,?,?,?)",
            [quot_id, item.product_id || null, item.batch_id || null, item.product_name || null, item.quantity, item.rate, item.discount_pct || 0, disc_amt, total],
            () => { done++; if (done === items.length) res.json({ quot_id, net_amount }); }
          );
        });
      }
    );
  };

  if (!customer_id && customer_name) {
    db.query("INSERT INTO customers (name, phone, balance) VALUES (?,?,0)", [customer_name, customer_phone || null], (err, r) => {
      if (err) return res.status(500).json({ error: err.message });
      saveQuot(r.insertId, customer_name, customer_phone);
    });
  } else {
    db.query("SELECT name, phone FROM customers WHERE customer_id=?", [customer_id], (err, r) => {
      const cname = r && r.length ? r[0].name : customer_name;
      const cphone = r && r.length ? r[0].phone : customer_phone;
      saveQuot(customer_id, cname, cphone);
    });
  }
});

app.get("/quotations", (req, res) => {
  const { name } = req.query;
  let sql = "SELECT q.*, COALESCE(c.name, q.customer_name, 'Walk-in') as display_name FROM quotations q LEFT JOIN customers c ON q.customer_id=c.customer_id";
  const params = [];
  if (name) { sql += " WHERE c.name LIKE ? OR q.customer_name LIKE ?"; params.push("%" + name + "%", "%" + name + "%"); }
  sql += " ORDER BY q.created_at DESC";
  db.query(sql, params, (err, r) => { if (err) return res.json([]); res.json(r); });
});

app.get("/quotation/:id", (req, res) => {
  db.query(
    "SELECT q.*, COALESCE(c.name, q.customer_name, 'Walk-in') as display_name, COALESCE(c.phone, q.customer_phone) as display_phone FROM quotations q LEFT JOIN customers c ON q.customer_id=c.customer_id WHERE q.quot_id=?",
    [req.params.id], (err, rows) => {
      if (err || !rows.length) return res.status(404).json({ error: "Not found" });
      db.query("SELECT * FROM quotation_items WHERE quot_id=?", [req.params.id], (err2, items) => {
        if (err2) return res.status(500).json({ error: err2.message });
        res.json({ ...rows[0], items: items || [] });
      });
    }
  );
});

app.put("/update-quotation/:id", (req, res) => {
  const quot_id = req.params.id;
  const { items, deleted_item_ids } = req.body;
  const doDeletes = (cb) => {
    if (!deleted_item_ids || !deleted_item_ids.length) return cb();
    let done = 0;
    deleted_item_ids.forEach(iid => { db.query("DELETE FROM quotation_items WHERE qi_id=?", [iid], () => { done++; if (done === deleted_item_ids.length) cb(); }); });
  };
  doDeletes(() => {
    const existingItems = items.filter(i => i.qi_id !== "new");
    const newItems = items.filter(i => i.qi_id === "new");
    let done = 0;
    const recalc = () => {
      db.query("SELECT * FROM quotation_items WHERE quot_id=?", [quot_id], (err, allItems) => {
        const total = allItems.reduce((s, i) => s + parseFloat(i.total_amount), 0);
        const discTotal = allItems.reduce((s, i) => s + parseFloat(i.discount_amt || 0), 0);
        db.query("UPDATE quotations SET total_amount=?, discount_total=?, net_amount=? WHERE quot_id=?", [total, discTotal, total - discTotal, quot_id], () => res.json({ success: true }));
      });
    };
    if (existingItems.length) {
      existingItems.forEach(item => {
        const disc_amt = parseFloat(item.rate) * parseInt(item.quantity) * parseFloat(item.discount_pct || 0) / 100;
        const total = parseFloat(item.rate) * parseInt(item.quantity) - disc_amt;
        db.query("UPDATE quotation_items SET quantity=?, rate=?, discount_pct=?, discount_amt=?, total_amount=? WHERE qi_id=?",
          [item.quantity, item.rate, item.discount_pct || 0, disc_amt, total, item.qi_id],
          () => { done++; if (done === existingItems.length && !newItems.length) recalc(); });
      });
    }
    if (newItems.length) {
      let nd = 0;
      newItems.forEach(item => {
        const disc_amt = parseFloat(item.rate) * parseInt(item.quantity) * parseFloat(item.discount_pct || 0) / 100;
        const total = parseFloat(item.rate) * parseInt(item.quantity) - disc_amt;
        db.query("INSERT INTO quotation_items (quot_id, product_id, batch_id, product_name, quantity, rate, discount_pct, discount_amt, total_amount) VALUES (?,?,?,?,?,?,?,?,?)",
          [quot_id, item.product_id || null, item.batch_id || null, item.product_name || null, item.quantity, item.rate, item.discount_pct || 0, disc_amt, total],
          () => { nd++; if (nd === newItems.length) recalc(); });
      });
    }
    if (!existingItems.length && !newItems.length) recalc();
  });
});

app.post("/convert-quotation/:id", async (req, res) => {
  const pdb = db.promise();
  const quot_id = req.params.id;
  const undo = { billId: null, batches: [] };
  try {
    const { payment_mode, items, bill_date } = req.body;
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "No items" });
    const finalDate = bill_date || localDate();
    const [qrows] = await pdb.query("SELECT * FROM quotations WHERE quot_id=?", [quot_id]);
    if (!qrows.length) return res.status(404).json({ error: "Not found" });
    if (qrows[0].status === "CONVERTED") return res.status(400).json({ error: "Already converted" });
    const quot = qrows[0];

    // check every row first
    const rows = [];
    for (let n = 0; n < items.length; n++) {
      const it = items[n], label = "Row " + (n + 1);
      const qty = parseInt(it.quantity), rate = parseFloat(it.rate);
      if (!(qty > 0)) return res.status(400).json({ error: label + ": quantity must be 1 or more" });
      let total = parseFloat(it.total_amount);
      if (!(total >= 0)) total = rate * qty;
      rows.push({ label, qty, rate, total, batch_id: parseInt(it.batch_id) || null, product_id: it.product_id || null });
    }
    const ids = [...new Set(rows.map(r => r.batch_id).filter(Boolean))];
    const bMap = new Map();
    if (ids.length) {
      const [bs] = await pdb.query("SELECT * FROM product_batches WHERE batch_id IN (?)", [ids]);
      bs.forEach(b => bMap.set(b.batch_id, b));
    }
    for (const r of rows) {
      if (r.batch_id && !bMap.has(r.batch_id)) return res.status(400).json({ error: r.label + ": that stock batch no longer exists, please edit the quotation and select the product again" });
    }
    const grand_total = Math.round(rows.reduce((s, r) => s + r.total, 0) * 100) / 100;
    const [fyRows] = await pdb.query("SELECT * FROM financial_years WHERE is_active=1 LIMIT 1");
    const fy_id = fyRows.length ? fyRows[0].fy_id : null;

    const [br] = await pdb.query("INSERT INTO bills (bill_date, payment_mode, customer_id, fy_id, grand_total, cancelled) VALUES (?,?,?,?,?,0)",
      [finalDate, payment_mode, quot.customer_id || null, fy_id, grand_total]);
    const bill_id = br.insertId; undo.billId = bill_id;
    const shortages = [];
    for (const r of rows) {
      let shortQty = 0, profit = 0;
      const b = r.batch_id ? bMap.get(r.batch_id) : null;
      if (b) {
        const [cur] = await pdb.query("SELECT remaining_quantity FROM product_batches WHERE batch_id=?", [r.batch_id]);
        const take = Math.min(Math.max(0, cur.length ? cur[0].remaining_quantity : 0), r.qty);
        const [u] = await pdb.query("UPDATE product_batches SET remaining_quantity = remaining_quantity - ? WHERE batch_id=? AND remaining_quantity >= ?", [take, r.batch_id, take]);
        const took = u.affectedRows ? take : 0;
        if (took > 0) undo.batches.push([r.batch_id, took]);
        shortQty = r.qty - took;
        if (shortQty > 0) shortages.push("batch " + r.batch_id + " (" + shortQty + " short)");
        profit = Math.round((r.rate - parseFloat(b.purchase_price)) * r.qty * 100) / 100;   // was always 0 before
      }
      await pdb.query(
        "INSERT INTO bill_items (bill_id, batch_id, product_id, quantity, selling_price, total_amount, profit, hsn_code, gst_percent, cgst, sgst, short_qty) VALUES (?,?,?,?,?,?,?,'',0,0,0,?)",
        [bill_id, r.batch_id, r.product_id || (b ? b.product_id : null) || null, r.qty, r.rate, r.total, profit, shortQty]);
    }
    if (payment_mode === "CREDIT" && quot.customer_id) {
      await pdb.query("UPDATE customers SET balance = balance + ? WHERE customer_id=?", [grand_total, quot.customer_id]);
    }
    // delete quotation items and quotation after conversion
    await pdb.query("DELETE FROM quotation_items WHERE quot_id=?", [quot_id]);
    await pdb.query("DELETE FROM quotations WHERE quot_id=?", [quot_id]);
    res.json({ success: true, bill_id, total: grand_total, short: shortages });
  } catch (err) {
    try {
      for (const [bid, q] of undo.batches) await pdb.query("UPDATE product_batches SET remaining_quantity = remaining_quantity + ? WHERE batch_id=?", [q, bid]);
      if (undo.billId) { await pdb.query("DELETE FROM bill_items WHERE bill_id=?", [undo.billId]); await pdb.query("DELETE FROM bills WHERE bill_id=?", [undo.billId]); }
    } catch (e) { /* nothing more we can do */ }
    if (!res.headersSent) res.status(500).json({ error: "Could not convert the quotation: " + err.message });
  }
});
// ================= ALTER BILL (flexible) =================
async function alterBillHandler(req, res) {
  const pdb = db.promise();
  const bill_id = parseInt(req.params.id);
  const { items, deleted_item_ids } = req.body;
  const _r2 = (v) => Math.round(v * 100) / 100;
  try {
    if (!Array.isArray(items)) return res.status(400).json({ error: "No items sent" });
    const [bills] = await pdb.query("SELECT * FROM bills WHERE bill_id=?", [bill_id]);
    if (!bills.length) return res.status(404).json({ error: "Not found" });
    const bill = bills[0];
    if (bill.cancelled) return res.status(400).json({ error: "Cannot edit cancelled bill" });
    if (bill.bill_type === "RETURN") return res.status(400).json({ error: "A return bill can't be altered. Cancel it and enter a new return." });

    const [oldItems] = await pdb.query("SELECT * FROM bill_items WHERE bill_id=?", [bill_id]);
    const oldMap = new Map(oldItems.map(r => [r.item_id, r]));

    // rows being removed
    const delIds = new Set();
    for (const raw of (deleted_item_ids || [])) {
      const id = parseInt(raw);
      if (!oldMap.has(id)) return res.status(400).json({ error: "An item to remove does not belong to this bill" });
      delIds.add(id);
    }

    // ---- check every row BEFORE changing anything ----
    const rows = [];
    const seen = new Set();
    for (let n = 0; n < items.length; n++) {
      const it = items[n];
      const label = "Row " + (n + 1);
      const isNew = it.item_id == null || it.item_id === "new" || it.item_id === 0 || it.item_id === "";
      const qty = parseInt(it.quantity);
      const rate = parseFloat(it.rate);
      if (!(qty > 0)) return res.status(400).json({ error: label + ": enter a quantity" });
      if (!(rate > 0)) return res.status(400).json({ error: label + ": enter a rate" });
      let total = parseFloat(it.total_amount);
      if (!(total > 0)) total = _r2(rate * qty);
      let old = null;
      if (!isNew) {
        old = oldMap.get(parseInt(it.item_id));
        if (!old) return res.status(400).json({ error: label + ": this item does not belong to this bill" });
        if (seen.has(old.item_id)) return res.status(400).json({ error: label + ": duplicate item" });
        if (delIds.has(old.item_id)) return res.status(400).json({ error: label + ": is also marked for removal" });
        seen.add(old.item_id);
      }
      const product_id = it.product_id ? parseInt(it.product_id) : (old ? old.product_id : null);
      if (!product_id) return res.status(400).json({ error: label + ": select a product" });
      let batch_id = it.batch_id ? parseInt(it.batch_id) : null;
      if (!batch_id) {
        if (old && product_id === old.product_id) batch_id = old.batch_id || null;   // keep the batch it already has
        else return res.status(400).json({ error: label + ": select the price / batch for this product" });
      }
      rows.push({ label, isNew, old, product_id, batch_id, qty, rate, total });
    }

    const untouched = oldItems.filter(o => !seen.has(o.item_id) && !delIds.has(o.item_id)).length;
    if (untouched + rows.length < 1) {
      return res.status(400).json({ error: "A bill needs at least one item. Use Cancel Bill to cancel the whole bill." });
    }

    // batches involved
    const batchIds = new Set();
    oldItems.forEach(o => o.batch_id && batchIds.add(o.batch_id));
    rows.forEach(r => r.batch_id && batchIds.add(r.batch_id));
    const batchMap = new Map();
    if (batchIds.size) {
      const [bs] = await pdb.query("SELECT * FROM product_batches WHERE batch_id IN (?)", [[...batchIds]]);
      bs.forEach(b => batchMap.set(b.batch_id, b));
    }
    const prodIds = new Set(rows.map(r => r.product_id));
    const prodMap = new Map();
    if (prodIds.size) {
      const [ps] = await pdb.query("SELECT product_id, name, hsn_code FROM products WHERE product_id IN (?)", [[...prodIds]]);
      ps.forEach(p => prodMap.set(p.product_id, p));
    }
    for (const r of rows) {
      if (!r.batch_id) continue;
      const b = batchMap.get(r.batch_id);
      if (!b) return res.status(400).json({ error: r.label + ": that price / batch no longer exists, please select again" });
      if (b.product_id !== r.product_id) return res.status(400).json({ error: r.label + ": the selected batch belongs to a different product" });
      r.batch = b;
    }

    // net units to take from (or give back to) each batch
    const delta = new Map();
    const addDelta = (id, n) => { if (id) delta.set(id, (delta.get(id) || 0) + n); };
    const tookQty = (o) => Math.max(0, o.quantity - (o.short_qty || 0));      // units this line really took from stock
    for (const id of delIds) { const o = oldMap.get(id); addDelta(o.batch_id, -tookQty(o)); }
    for (const r of rows) { if (r.old) addDelta(r.old.batch_id, -tookQty(r.old)); addDelta(r.batch_id, r.qty); }
    for (const [bid, dlt] of delta) {
      const b = batchMap.get(bid);
      if (!b || dlt <= 0) continue;
      if (b.remaining_quantity - dlt < 0) {
        const p = prodMap.get(b.product_id);
        return res.status(400).json({ error: "Not enough stock for " + (p ? p.name : "this product") + " at " + parseFloat(b.mrp).toFixed(2) +
          ": " + b.remaining_quantity + " in stock, this change needs " + dlt + " more" });
      }
    }

    // ---- apply ----
    for (const [bid, dlt] of delta) {
      if (dlt !== 0 && batchMap.has(bid)) {
        await pdb.query("UPDATE product_batches SET remaining_quantity = GREATEST(0, remaining_quantity - ?) WHERE batch_id=?", [dlt, bid]);
      }
    }
    for (const id of delIds) await pdb.query("DELETE FROM bill_items WHERE item_id=?", [id]);
    for (const r of rows) {
      const hsn = (prodMap.get(r.product_id) || {}).hsn_code || "";
      const profit = r.batch ? _r2((r.rate - parseFloat(r.batch.purchase_price)) * r.qty) : (r.old ? parseFloat(r.old.profit) || 0 : 0);
      if (r.isNew) {
        await pdb.query(
          "INSERT INTO bill_items (bill_id, batch_id, product_id, quantity, selling_price, total_amount, profit, hsn_code, gst_percent, cgst, sgst) VALUES (?,?,?,?,?,?,?,?,0,0,0)",
          [bill_id, r.batch_id, r.product_id, r.qty, r.rate, r.total, profit, hsn]);
      } else {
        await pdb.query(
          "UPDATE bill_items SET batch_id=?, product_id=?, quantity=?, selling_price=?, total_amount=?, profit=?, hsn_code=?, short_qty=0 WHERE item_id=?",
          [r.batch_id, r.product_id, r.qty, r.rate, r.total, profit, hsn, r.old.item_id]);
      }
    }

    const [[sum]] = await pdb.query("SELECT COALESCE(SUM(total_amount),0) AS t FROM bill_items WHERE bill_id=?", [bill_id]);
    const newTotal = _r2(parseFloat(sum.t));
    const oldTotal = _r2(parseFloat(bill.grand_total) || 0);
    await pdb.query("UPDATE bills SET grand_total=? WHERE bill_id=?", [newTotal, bill_id]);
    // credit bill: keep the customer's outstanding balance in step with the bill
    if (bill.payment_mode === "CREDIT" && bill.customer_id) {
      const dlt = _r2(newTotal - oldTotal);
      if (dlt !== 0) await pdb.query("UPDATE customers SET balance = balance + ? WHERE customer_id=?", [dlt, bill.customer_id]);
    }
    res.json({ success: true, new_total: newTotal });
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: "Could not update the bill: " + err.message + ". Reload the bill to see its current state." });
    }
  }
}

app.put("/alter-bill/:id", alterBillHandler);
// The Find Bill page saves through this address; it now runs the same logic
app.put("/update-bill/:id", (req, res) => {
  if (req.body && !req.body.deleted_item_ids && req.body.deletedItemIds) req.body.deleted_item_ids = req.body.deletedItemIds;
  return alterBillHandler(req, res);
});


// ================= PROFIT BY BRAND =================
// ── BRAND STATEMENT: full detail behind one brand's sales / profit / loss ──
app.get("/brand-statement", async (req, res) => {
  try {
    const pdb = db.promise();
    const { brand, from_date, to_date } = req.query;
    if (!brand) return res.status(400).json({ error: "brand required" });
    let dw = "", dp = [];
    if (from_date) { dw += " AND DATE(b.bill_date) >= ?"; dp.push(from_date); }
    if (to_date)   { dw += " AND DATE(b.bill_date) <= ?"; dp.push(to_date); }

    // every sold / returned line of this brand (cancelled bills excluded)
    const [lines] = await pdb.query(`
      SELECT b.bill_id, b.bill_type, DATE_FORMAT(b.bill_date,'%Y-%m-%d') AS bill_date,
             COALESCE(c.name,'Walk-in') AS customer_name, b.payment_mode,
             p.product_id, p.name AS product_name, bi.quantity, bi.selling_price,
             bi.total_amount, bi.profit, bi.restocked
      FROM bill_items bi
      JOIN bills b ON bi.bill_id = b.bill_id
      JOIN products p ON bi.product_id = p.product_id
      LEFT JOIN customers c ON b.customer_id = c.customer_id
      WHERE b.cancelled = 0 AND p.brand = ? ${dw}
      ORDER BY b.bill_date, b.bill_id, bi.item_id`, [brand, ...dp]);

    const f = (v) => parseFloat(v) || 0;
    const out = lines.map(l => {
      const amount = f(l.total_amount), profit = f(l.profit);
      return { bill_id: l.bill_id, bill_type: l.bill_type, bill_date: l.bill_date, customer_name: l.customer_name,
               payment_mode: l.payment_mode, product_id: l.product_id, product_name: l.product_name,
               quantity: f(l.quantity), rate: f(l.selling_price), amount, cost: amount - profit, profit,
               restocked: l.restocked };
    });

    // summary
    const sum = { sales: 0, gross_sales: 0, returns: 0, cost: 0, profit: 0, qty: 0, loss_lines: 0, loss_amount: 0, return_loss: 0 };
    const bills = new Set(), prod = {}, month = {};
    for (const l of out) {
      const isRet = l.bill_type === "RETURN";
      sum.sales += l.amount; sum.cost += l.cost; sum.profit += l.profit; sum.qty += l.quantity;
      if (isRet) { sum.returns += -l.amount; if (l.profit < 0) sum.return_loss += -l.profit; }
      else { sum.gross_sales += l.amount; bills.add(l.bill_id); if (l.profit < 0) { sum.loss_lines++; sum.loss_amount += -l.profit; } }
      const p = prod[l.product_id] || (prod[l.product_id] = { product_id: l.product_id, product_name: l.product_name, qty: 0, sales: 0, cost: 0, profit: 0, returns: 0 });
      p.qty += l.quantity; p.sales += l.amount; p.cost += l.cost; p.profit += l.profit; if (isRet) p.returns += -l.amount;
      const mk = l.bill_date.slice(0, 7);
      const m = month[mk] || (month[mk] = { month: mk, sales: 0, profit: 0, returns: 0 });
      m.sales += l.amount; m.profit += l.profit; if (isRet) m.returns += -l.amount;
    }
    sum.bill_count = bills.size;
    sum.margin = sum.sales > 0 ? (sum.profit / sum.sales) * 100 : 0;

    // what was bought of this brand in the same period, and what is still in stock
    let pw = "", pp = [];
    if (from_date) { pw += " AND pb.bill_date >= ?"; pp.push(from_date); }
    if (to_date)   { pw += " AND pb.bill_date <= ?"; pp.push(to_date); }
    const [purchases] = await pdb.query(`
      SELECT pb.pb_id, DATE_FORMAT(pb.bill_date,'%Y-%m-%d') AS bill_date, COALESCE(s.name,'-') AS supplier_name,
             p.name AS product_name, pbi.quantity, pbi.purchase_price, pbi.quantity*pbi.purchase_price AS amount
      FROM purchase_bill_items pbi
      JOIN purchase_bills pb ON pbi.pb_id = pb.pb_id
      JOIN products p ON pbi.product_id = p.product_id
      LEFT JOIN suppliers s ON pb.supplier_id = s.supplier_id
      WHERE p.brand = ? ${pw}
      ORDER BY pb.bill_date, pb.pb_id`, [brand, ...pp]);
    const [stock] = await pdb.query(`
      SELECT p.product_id, p.name AS product_name, SUM(pb.remaining_quantity) AS units,
             SUM(pb.remaining_quantity * pb.purchase_price) AS worth
      FROM product_batches pb JOIN products p ON pb.product_id = p.product_id
      WHERE p.brand = ? GROUP BY p.product_id, p.name HAVING units > 0 ORDER BY worth DESC`, [brand]);

    res.json({
      brand, from_date: from_date || null, to_date: to_date || null, summary: sum,
      products: Object.values(prod).sort((a, b) => b.profit - a.profit),
      months: Object.values(month).sort((a, b) => a.month.localeCompare(b.month)),
      lines: out,
      purchases: purchases.map(x => ({ ...x, quantity: f(x.quantity), purchase_price: f(x.purchase_price), amount: f(x.amount) })),
      purchase_total: purchases.reduce((t, x) => t + f(x.amount), 0),
      stock: stock.map(x => ({ product_name: x.product_name, units: f(x.units), worth: f(x.worth) })),
      stock_worth: stock.reduce((t, x) => t + f(x.worth), 0)
    });
  } catch (e) { console.error("brand-statement:", e.message); res.status(500).json({ error: e.message }); }
});

app.get("/profit-by-brand", (req, res) => {
  const { from_date, to_date } = req.query;
  let where = "b.cancelled = 0 AND p.brand IS NOT NULL AND p.brand != '' AND bi.product_id IS NOT NULL";
  const params = [];
  if (from_date) { where += " AND DATE(b.bill_date) >= ?"; params.push(from_date); }
  if (to_date)   { where += " AND DATE(b.bill_date) <= ?"; params.push(to_date); }

  db.query(`
    SELECT p.brand,
           SUM(bi.total_amount) as total_sales,
           SUM(bi.profit) as total_profit,
           COUNT(DISTINCT b.bill_id) as bill_count,
           SUM(bi.quantity) as qty_sold
    FROM bill_items bi
    JOIN bills b ON bi.bill_id = b.bill_id
    LEFT JOIN products p ON bi.product_id = p.product_id
    WHERE ${where}
    GROUP BY p.brand
    ORDER BY total_profit DESC
  `, params, (err, salesData) => {
    if (err) return res.json([]);

    // Stock worth by brand (purchase price * remaining_quantity)
    db.query(`
      SELECT p.brand,
             SUM(pb.remaining_quantity * pb.purchase_price) as stock_worth,
             SUM(pb.remaining_quantity) as total_stock
      FROM product_batches pb
      JOIN products p ON pb.product_id = p.product_id
      WHERE p.brand IS NOT NULL AND p.brand != ''
      GROUP BY p.brand
    `, (err2, stockData) => {
      if (err2) { res.json(salesData); return; }

      const result = salesData.map(s => {
        const sw = stockData.find(d => d.brand === s.brand);
        return {
          ...s,
          stock_worth: sw ? parseFloat(sw.stock_worth) || 0 : 0,
          total_stock: sw ? parseInt(sw.total_stock) || 0 : 0
        };
      });

      // Add brands that have stock but no sales in this period
      stockData.forEach(sw => {
        if (!result.find(r => r.brand === sw.brand)) {
          result.push({
            brand: sw.brand,
            total_sales: 0,
            total_profit: 0,
            bill_count: 0,
            qty_sold: 0,
            stock_worth: parseFloat(sw.stock_worth) || 0,
            total_stock: parseInt(sw.total_stock) || 0
          });
        }
      });

      res.json(result);
    });
  });
});

// Today's profit (today sales - today expenses)
app.get("/today-profit", (req, res) => {
  db.query(
    "SELECT SUM(grand_total) as sales FROM bills WHERE DATE(bill_date)=CURDATE() AND cancelled=0",
    (err, s) => {
      if (err) return res.json({ sales:0, expense:0, profit:0 });
      db.query(
        "SELECT SUM(amount) as expense FROM expenses WHERE expense_date=CURDATE()",
        (err2, e) => {
          if (err2) return res.json({ sales:0, expense:0, profit:0 });
          const sales = parseFloat(s[0].sales) || 0;
          const expense = parseFloat(e[0].expense) || 0;
          res.json({ sales, expense, profit: sales - expense });
        }
      );
    }
  );
});


// Cash in hand today (cash bills)
app.get("/cash-today", (req, res) => {
  db.query(
    "SELECT SUM(grand_total) as total FROM bills WHERE DATE(bill_date)=CURDATE() AND cancelled=0 AND payment_mode='Cash'",
    (err, r) => {
      if (err) return res.json({ total: 0 });
      res.json({ total: parseFloat(r[0].total) || 0 });
    }
  );
});

// UPI received today
app.get("/upi-today", (req, res) => {
  db.query(
    "SELECT SUM(grand_total) as total FROM bills WHERE DATE(bill_date)=CURDATE() AND cancelled=0 AND payment_mode='UPI'",
    (err, r) => {
      if (err) return res.json({ total: 0 });
      res.json({ total: parseFloat(r[0].total) || 0 });
    }
  );
});

// Bill profit — sum of profit column from bill_items for a specific bill
app.get("/bill-profit/:id", (req, res) => {
  db.query(`
    SELECT
      SUM(bi.profit) as total_profit,
      SUM(bi.total_amount) as total_sales,
      SUM(bi.quantity * pb.purchase_price) as total_cost
    FROM bill_items bi
    LEFT JOIN product_batches pb ON bi.batch_id = pb.batch_id
    WHERE bi.bill_id = ?
  `, [req.params.id], (err, r) => {
    if (err) return res.json({ profit: 0, sales: 0, cost: 0 });
    const sales = parseFloat(r[0].total_sales) || 0;
    const profit = parseFloat(r[0].total_profit) || 0;
    const cost = parseFloat(r[0].total_cost) || 0;
    res.json({ profit, sales, cost });
  });
});


// ================= CUSTOMER UPDATES =================
// Get only regular customers
app.get("/regular-customers", (req, res) => {
  db.query("SELECT * FROM customers WHERE is_regular=1 ORDER BY name", (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

// Mark customer as regular
app.post("/mark-regular/:id", (req, res) => {
  db.query("UPDATE customers SET is_regular=1 WHERE customer_id=?", [req.params.id], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// Check duplicate customer name
app.get("/check-customer-name", (req, res) => {
  const { name } = req.query;
  if (!name) return res.json([]);
  db.query("SELECT * FROM customers WHERE name LIKE ? LIMIT 5", [`%${name}%`], (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

// Get all credit customers with outstanding balance
app.get("/credit-customers", (req, res) => {
  db.query(`
    SELECT c.*, 
           COUNT(DISTINCT b.bill_id) as total_bills,
           SUM(CASE WHEN b.payment_mode='CREDIT' AND b.cancelled=0 THEN b.grand_total ELSE 0 END) as total_credit_billed
    FROM customers c
    LEFT JOIN bills b ON c.customer_id=b.customer_id
    WHERE c.balance > 0
    GROUP BY c.customer_id
    ORDER BY c.balance DESC
  `, (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

// Customer statement (ledger)
app.get("/customer-statement/:id", (req, res) => {
  const { from_date, to_date } = req.query;
  db.query("SELECT * FROM customers WHERE customer_id=?", [req.params.id], (err, custRows) => {
    if (err || !custRows.length) return res.status(404).json({ error: "Not found" });
    const cust = custRows[0];

    let billWhere = "b.customer_id=? AND b.cancelled=0";
    const params = [req.params.id];
    if (from_date) { billWhere += " AND DATE(b.bill_date)>=?"; params.push(from_date); }
    if (to_date)   { billWhere += " AND DATE(b.bill_date)<=?"; params.push(to_date); }

    let cpWhere = "cp.customer_id=?";
    const cpParams = [req.params.id];
    if (from_date) { cpWhere += " AND DATE(cp.payment_date)>=?"; cpParams.push(from_date); }
    if (to_date)   { cpWhere += " AND DATE(cp.payment_date)<=?"; cpParams.push(to_date); }

    db.query(`
      SELECT b.bill_id, b.bill_date as txn_date,
             CASE WHEN b.bill_type='RETURN' THEN 0 ELSE b.grand_total END as debit_amt,
             CASE WHEN b.bill_type='RETURN' THEN -b.grand_total ELSE 0 END as credit_amt,
             b.payment_mode, CASE WHEN b.bill_type='RETURN' THEN 'Return' ELSE 'Sales' END as txn_type, b.bill_id as ref_no
      FROM bills b WHERE ${billWhere}
      UNION ALL
      SELECT cp.payment_id, cp.payment_date, 0, cp.amount, 'Receipt', 'Payment', cp.payment_id
      FROM credit_payments cp WHERE ${cpWhere}
      ORDER BY txn_date ASC
    `, [...params, ...cpParams], (err2, txns) => {
      if (err2) return res.status(500).json({ error: err2.message });

      // All bills are shown in statement
      // Credit bills add to balance (customer owes us)
      // Cash/UPI bills show as sales but don't affect credit balance
      // Payments reduce balance
      let creditBalance = 0;
      let totalSales = 0;
      let totalCash = 0;
      let totalUPI = 0;
      let totalCredit = 0;
      let totalPaid = 0;
      let totalReturns = 0;

      const rows = txns.map(t => {
        const debit = parseFloat(t.debit_amt) || 0;
        const credit = parseFloat(t.credit_amt) || 0;
        if (t.txn_type === 'Sales') {
          totalSales += debit;
          if (t.payment_mode === 'CREDIT') { creditBalance += debit; totalCredit += debit; }
          else if (t.payment_mode === 'Cash') totalCash += debit;
          else if (t.payment_mode === 'UPI') totalUPI += debit;
        } else if (t.txn_type === 'Payment') {
          creditBalance -= credit;
          totalPaid += credit;
        } else if (t.txn_type === 'Return') {
          totalSales -= credit; totalReturns += credit;
          if (t.payment_mode === 'CREDIT') { creditBalance -= credit; totalCredit -= credit; }
          else if (t.payment_mode === 'Cash') totalCash -= credit;
          else if (t.payment_mode === 'UPI') totalUPI -= credit;
        }
        return { ...t, running_balance: creditBalance };
      });

      res.json({
        customer: cust,
        transactions: rows,
        closing_balance: parseFloat(cust.balance) || 0,
        total_sales: totalSales,
        total_cash: totalCash,
        total_upi: totalUPI,
        total_credit: totalCredit,
        total_paid: totalPaid,
        total_returns: totalReturns
      });
    });
  });
});

// Update customer details
app.put("/customer/:id", (req, res) => {
  const { name, phone, address, gstin, is_regular } = req.body;
  db.query("UPDATE customers SET name=?, phone=?, address=?, gstin=?, is_regular=? WHERE customer_id=?",
    [name, phone||null, address||null, gstin||null, is_regular||0, req.params.id],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
});

// Delete credit payment (for ledger alter)
app.delete("/credit-payment/:id", (req, res) => {
  db.query("SELECT * FROM credit_payments WHERE payment_id=?", [req.params.id], (err, rows) => {
    if (err || !rows.length) return res.status(404).json({ error: "Not found" });
    const p = rows[0];
    db.query("UPDATE customers SET balance = balance + ? WHERE customer_id=?", [p.amount, p.customer_id]);
    db.query("DELETE FROM credit_payments WHERE payment_id=?", [req.params.id], (err2) => {
      if (err2) return res.status(500).json({ error: err2.message });
      res.json({ success: true });
    });
  });
});

// ================= EXPENSE UPDATES =================
app.put("/expense/:id", (req, res) => {
  const { title, amount, expense_date, category, note } = req.body;
  db.query("UPDATE expenses SET title=?, amount=?, expense_date=?, category=?, note=? WHERE expense_id=?",
    [title, amount, expense_date, category||'General', note||null, req.params.id],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
});

// Get expenses with date range
app.get("/expenses-range", (req, res) => {
  const { from_date, to_date, category } = req.query;
  let sql = "SELECT * FROM expenses WHERE 1=1";
  const params = [];
  if (from_date) { sql += " AND expense_date >= ?"; params.push(from_date); }
  if (to_date)   { sql += " AND expense_date <= ?"; params.push(to_date); }
  if (category)  { sql += " AND category=?"; params.push(category); }
  sql += " ORDER BY expense_date DESC";
  db.query(sql, params, (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

// ================= PRODUCT UPDATES =================
// Get paginated products
app.get("/products-page", (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 10;
  const offset = (page - 1) * limit;
  const { search, brand } = req.query;
  let where = "1=1";
  const params = [];
  if (search) { where += " AND (name LIKE ? OR product_code LIKE ?)"; params.push("%"+search+"%", "%"+search+"%"); }
  if (brand)  { where += " AND brand=?"; params.push(brand); }
  
  db.query(`SELECT COUNT(*) as total FROM products WHERE ${where}`, params, (err, countRows) => {
    const total = countRows ? countRows[0].total : 0;
    db.query(`SELECT * FROM products WHERE ${where} ORDER BY name LIMIT ? OFFSET ?`,
      [...params, limit, offset], (err2, r) => {
        if (err2) return res.json({ products: [], total: 0, page, pages: 0 });
        res.json({ products: r, total, page, pages: Math.ceil(total / limit) });
      }
    );
  });
});

// Update product details
app.put("/product/:id", (req, res) => {
  const { name, hsn_code, brand, product_code, wholesale_price } = req.body;
  let sql = "UPDATE products SET name=?, hsn_code=?, brand=?, product_code=?";
  const params = [name, hsn_code || null, brand || null, product_code || null];
  if (wholesale_price !== undefined) {   // older pages don't send it: leave the saved price alone
    const wp = (wholesale_price === null || wholesale_price === "") ? null : parseFloat(wholesale_price);
    if (wp !== null && !(wp > 0)) return res.status(400).json({ error: "Wholesale price must be a positive number" });
    sql += ", wholesale_price=?"; params.push(wp);
  }
  sql += " WHERE product_id=?"; params.push(req.params.id);
  db.query(sql, params, (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// ================= RETRIEVE BILL UPDATES =================
// Search bills by phone number
app.get("/search-bills-by-phone", (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.json([]);
  db.query(`
    SELECT b.bill_id, b.bill_date, b.payment_mode, b.cancelled,
           COALESCE(b.grand_total,0) as grand_total,
           COALESCE(c.name,'Walk-in') as customer_name,
           c.phone as customer_phone, b.bill_type
    FROM bills b LEFT JOIN customers c ON b.customer_id=c.customer_id
    WHERE c.phone LIKE ? OR b.bill_id IN (
      SELECT bill_id FROM bills WHERE customer_id IN (
        SELECT customer_id FROM customers WHERE phone LIKE ?
      )
    )
    ORDER BY b.bill_date DESC LIMIT 30
  `, [`%${phone}%`, `%${phone}%`], (err, r) => {
    if (err) return res.json([]);
    res.json(r);
  });
});

// Outstanding credit bills
// Outstanding credits: a customer's balance is ONE amount, so it is shared across that customer's credit bills
// (newest bill first, since payments clear the oldest bills first) instead of being repeated on every bill.
app.get("/outstanding-credits", (req, res) => {
  db.query(`
    SELECT b.bill_id, b.bill_date, b.grand_total,
           COALESCE(c.name, 'Walk-in') as customer_name,
           c.phone, c.customer_id,
           COALESCE(c.balance, 0) as customer_balance
    FROM bills b
    JOIN customers c ON b.customer_id=c.customer_id
    WHERE b.payment_mode='CREDIT' AND b.cancelled=0
      AND COALESCE(c.balance, 0) > 0 AND b.bill_type <> 'RETURN'
    ORDER BY c.customer_id, b.bill_date DESC, b.bill_id DESC
  `, (err, r) => {
    if (err) return res.json([]);
    const left = {};                       // balance still to be placed on older bills, per customer
    const out = [];
    for (const row of r) {
      if (left[row.customer_id] === undefined) left[row.customer_id] = parseFloat(row.customer_balance) || 0;
      const amt = parseFloat(row.grand_total) || 0;
      const alloc = Math.min(amt, Math.max(0, left[row.customer_id]));
      left[row.customer_id] -= alloc;
      if (alloc >= 0.005) out.push({ ...row, outstanding: Math.round(alloc * 100) / 100 });
    }
    out.sort((x, y) => new Date(y.bill_date) - new Date(x.bill_date) || y.bill_id - x.bill_id);
    res.json(out);
  });
});

// Update supplier details
app.put("/supplier/:id", (req, res) => {
  const { name, phone, address } = req.body;
  if (!name) return res.status(400).json({ error: "Name required" });
  db.query("UPDATE suppliers SET name=?, phone=?, address=? WHERE supplier_id=?",
    [name, phone||null, address||null, req.params.id],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
});

// Supplier statement
app.get("/supplier-statement/:id", (req, res) => {
  const { from_date, to_date } = req.query;
  db.query("SELECT * FROM suppliers WHERE supplier_id=?", [req.params.id], (err, suppRows) => {
    if (err || !suppRows.length) return res.status(404).json({ error: "Not found" });
    const supp = suppRows[0];

    let pbWhere = "pb.supplier_id=?";
    const params = [req.params.id];
    if (from_date) { pbWhere += " AND DATE(pb.bill_date)>=?"; params.push(from_date); }
    if (to_date)   { pbWhere += " AND DATE(pb.bill_date)<=?"; params.push(to_date); }

    // Get purchase bills (money we owe / spent)
    db.query(`
      SELECT pb.pb_id, pb.bill_date as txn_date, pb.total_amount as debit_amt,
             0 as credit_amt, 'Purchase' as txn_type, pb.payment_mode, pb.note
      FROM purchase_bills pb WHERE ${pbWhere}
    `, params, (err2, purchases) => {
      if (err2) return res.status(500).json({ error: err2.message });

      let spWhere = "sp.supplier_id=?";
      const params2 = [req.params.id];
      if (from_date) { spWhere += " AND DATE(sp.payment_date)>=?"; params2.push(from_date); }
      if (to_date)   { spWhere += " AND DATE(sp.payment_date)<=?"; params2.push(to_date); }

      // Get payments made to supplier
      db.query(`
        SELECT sp.sp_id, sp.payment_date as txn_date, 0 as debit_amt,
               sp.amount as credit_amt, 'Payment' as txn_type, '' as payment_mode, sp.note
        FROM supplier_payments sp WHERE ${spWhere}
      `, params2, (err3, payments) => {
        if (err3) return res.status(500).json({ error: err3.message });

        // Merge and sort by date
        const all = [...purchases, ...payments].sort((a, b) => new Date(a.txn_date) - new Date(b.txn_date));

        // Calculate running balance
        let balance = 0;
        const rows = all.map(t => {
          const debit = parseFloat(t.debit_amt) || 0;
          const credit = parseFloat(t.credit_amt) || 0;
          balance += debit - credit;
          return { ...t, running_balance: balance };
        });

        res.json({
          supplier: supp,
          transactions: rows,
          closing_balance: parseFloat(supp.balance) || 0
        });
      });
    });
  });
});


// Bill stats - today count, total count, last bill no
app.get("/bill-stats", (req, res) => {
  const today = localDate();
  db.query(`
    SELECT
      SUM(CASE WHEN bill_type<>'RETURN' THEN 1 ELSE 0 END) as total_bills,
      SUM(CASE WHEN DATE(bill_date)=? AND cancelled=0 AND bill_type<>'RETURN' THEN 1 ELSE 0 END) as today_bills,
      SUM(CASE WHEN DATE(bill_date)=? AND cancelled=0 THEN grand_total ELSE 0 END) as today_sales,
      MAX(bill_id) as last_bill_id
    FROM bills WHERE cancelled=0
  `, [today, today], (err, r) => {
    if (err) return res.json({ total_bills:0, today_bills:0, today_sales:0, last_bill_id:null });
    res.json(r[0]);
  });
});


// Delete quotation
app.delete("/quotation/:id", (req, res) => {
  const qid = req.params.id;
  db.query("DELETE FROM quotation_items WHERE quot_id=?", [qid], (err1) => {
    if (err1) return res.status(500).json({ error: err1.message });
    db.query("DELETE FROM quotations WHERE quot_id=?", [qid], (err2) => {
      if (err2) return res.status(500).json({ error: err2.message });
      res.json({ success: true });
    });
  });
});


// ================= ALTER PURCHASE BILL =================
// items = the FINAL list of rows. Rows with a pbi_id are existing ones (edited);
// rows with pbi_id "new" are added; existing rows missing from the list are removed.
app.put("/purchase-bill/:id", async (req, res) => {
  const pdb = db.promise();
  const pb_id = parseInt(req.params.id);
  const { items, bill_date, note } = req.body;
  const _r2 = (v) => Math.round(v * 100) / 100;
  try {
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: "A purchase bill needs at least one item" });
    }
    const [bills] = await pdb.query("SELECT * FROM purchase_bills WHERE pb_id=?", [pb_id]);
    if (!bills.length) return res.status(404).json({ error: "Purchase bill not found" });
    const bill = bills[0];

    const [existing] = await pdb.query(
      `SELECT pbi.pbi_id, pbi.product_id, pbi.quantity, pbi.purchase_price, pbi.selling_price,
              p.name AS product_name,
              b.batch_id AS b_id, b.quantity AS b_qty, b.remaining_quantity AS b_rem
       FROM purchase_bill_items pbi
       LEFT JOIN products p ON p.product_id = pbi.product_id
       LEFT JOIN product_batches b ON b.batch_id = pbi.batch_id
       WHERE pbi.pb_id=?`, [pb_id]);
    const existingMap = new Map(existing.map(e => [e.pbi_id, e]));

    // ---- validate everything BEFORE writing anything ----
    const keptIds = new Set();
    const clean = [];
    for (let n = 0; n < items.length; n++) {
      const it = items[n];
      const row = "Row " + (n + 1);
      const isNew = it.pbi_id === "new" || it.pbi_id == null || it.pbi_id === "";
      const c = {
        row, isNew,
        product_id: parseInt(it.product_id),
        qty: parseInt(it.quantity),
        pp: parseFloat(it.purchase_price),
        sp: parseFloat(it.selling_price),
        wp: parseFloat(it.wholesale_price),
        ms: parseInt(it.min_stock) || 5
      };
      if (!c.product_id) return res.status(400).json({ error: row + ": product not selected" });
      if (!(c.qty > 0)) return res.status(400).json({ error: row + ": invalid quantity" });
      if (!(c.pp > 0)) return res.status(400).json({ error: row + ": invalid purchase price" });
      if (!(c.sp > 0)) return res.status(400).json({ error: row + ": invalid selling price" });
      if (!isNew) {
        c.id = parseInt(it.pbi_id);
        const e = existingMap.get(c.id);
        if (!e) return res.status(400).json({ error: row + ": this item does not belong to this bill" });
        if (keptIds.has(c.id)) return res.status(400).json({ error: row + ": duplicate item" });
        keptIds.add(c.id);
        if (e.b_id) {
          c.sold = Math.max(0, e.b_qty - e.b_rem);
          if (c.qty < c.sold) {
            return res.status(400).json({ error: row + ": " + c.sold + " unit(s) already sold from this stock, so the quantity can't be less than " + c.sold });
          }
          if (c.product_id !== e.product_id && c.sold > 0) {
            return res.status(400).json({ error: row + ": can't change the product, " + c.sold + " unit(s) already sold" });
          }
        } else {
          const unchanged = c.product_id === e.product_id && c.qty === e.quantity &&
            _r2(c.pp) === _r2(parseFloat(e.purchase_price)) && _r2(c.sp) === _r2(parseFloat(e.selling_price));
          if (!unchanged) {
            return res.status(400).json({ error: row + ": its stock batch no longer exists (it was deleted from Products), so this row can't be changed" });
          }
          c.skipBatch = true;
        }
      }
      clean.push(c);
    }

    const removed = existing.filter(e => !keptIds.has(e.pbi_id));
    for (const e of removed) {
      if (e.b_id) {
        const sold = Math.max(0, e.b_qty - e.b_rem);
        if (sold > 0) {
          return res.status(400).json({ error: (e.product_name || "Item") + ": " + sold + " unit(s) already sold from this stock, so it can't be removed" });
        }
      }
    }

    const isCredit = bill.payment_mode === "CREDIT";
    const oldBalance = _r2(parseFloat(bill.balance) || 0);
    const paid = _r2(parseFloat(bill.paid_amount) || 0);
    const newTotal = _r2(clean.reduce((s, c) => s + c.pp * c.qty, 0));
    let newPaid = paid, newBalance;
    if (isCredit) {
      if (newTotal < paid) {
        return res.status(400).json({ error: "New total (" + newTotal.toFixed(2) + ") is less than the " + paid.toFixed(2) + " already paid on this bill" });
      }
      newBalance = _r2(newTotal - paid);
    } else {
      // Cash/UPI purchase: what was paid is the corrected bill total
      newPaid = newTotal;
      newBalance = 0;
    }

    const [[dr]] = await pdb.query("SELECT DATE_FORMAT(bill_date,'%Y-%m-%d') AS d FROM purchase_bills WHERE pb_id=?", [pb_id]);
    const finalDate = bill_date || dr.d;

    // ---- apply ----
    for (const e of removed) {
      if (e.b_id) {
        await pdb.query("UPDATE bill_items SET batch_id=NULL WHERE batch_id=?", [e.b_id]);
        await pdb.query("DELETE FROM product_batches WHERE batch_id=?", [e.b_id]);
      }
      await pdb.query("DELETE FROM purchase_bill_items WHERE pbi_id=?", [e.pbi_id]);
    }
    for (const c of clean) {
      if (c.isNew) {
        const [r] = await pdb.query(
          "INSERT INTO product_batches (product_id, purchase_price, quantity, remaining_quantity, mrp, gst_percent, purchase_date, min_stock) VALUES (?,?,?,?,?,0,?,?)",
          [c.product_id, c.pp, c.qty, c.qty, c.sp, finalDate, c.ms]);
        await pdb.query(
          "INSERT INTO purchase_bill_items (pb_id, product_id, batch_id, quantity, purchase_price, selling_price, min_stock) VALUES (?,?,?,?,?,?,?)",
          [pb_id, c.product_id, r.insertId, c.qty, c.pp, c.sp, c.ms]);
      } else {
        const e = existingMap.get(c.id);
        if (e.b_id) {
          await pdb.query(
            "UPDATE product_batches SET product_id=?, purchase_price=?, mrp=?, quantity=?, remaining_quantity=?, min_stock=?, purchase_date=? WHERE batch_id=?",
            [c.product_id, c.pp, c.sp, c.qty, c.qty - c.sold, c.ms, finalDate, e.b_id]);
        }
        await pdb.query(
          "UPDATE purchase_bill_items SET product_id=?, quantity=?, purchase_price=?, selling_price=?, min_stock=? WHERE pbi_id=?",
          [c.product_id, c.qty, c.pp, c.sp, c.ms, c.id]);
      }
    }
    for (const c of clean) {
      if (c.wp > 0) await pdb.query("UPDATE products SET wholesale_price=? WHERE product_id=?", [c.wp, c.product_id]);
    }
    await pdb.query(
      "UPDATE purchase_bills SET total_amount=?, paid_amount=?, balance=?, bill_date=?, note=COALESCE(?, note) WHERE pb_id=?",
      [newTotal, newPaid, newBalance, finalDate, note === undefined ? null : note, pb_id]);
    if (isCredit && bill.supplier_id) {
      const delta = _r2(newBalance - oldBalance);
      if (delta !== 0) await pdb.query("UPDATE suppliers SET balance = balance + ? WHERE supplier_id=?", [delta, bill.supplier_id]);
    }
    res.json({ success: true, total_amount: newTotal, paid_amount: newPaid, balance: newBalance });
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: "Could not update the purchase bill: " + err.message + ". Reload the bill to see its current state." });
    }
  }
});

// ================= DELETE PURCHASE BILL =================
app.delete("/purchase-bill/:id", async (req, res) => {
  const pdb = db.promise();
  const pb_id = parseInt(req.params.id);
  const _r2 = (v) => Math.round(v * 100) / 100;
  try {
    const [bills] = await pdb.query("SELECT * FROM purchase_bills WHERE pb_id=?", [pb_id]);
    if (!bills.length) return res.status(404).json({ error: "Purchase bill not found" });
    const bill = bills[0];

    const [pay] = await pdb.query("SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS total FROM supplier_payments WHERE pb_id=?", [pb_id]);
    if (pay[0].c > 0) {
      return res.status(400).json({ error: "Payments totalling " + parseFloat(pay[0].total).toFixed(2) + " are recorded against this bill, so it can't be deleted. Use Alter instead." });
    }

    const [items] = await pdb.query(
      `SELECT p.name AS product_name, b.batch_id AS b_id, b.quantity AS b_qty, b.remaining_quantity AS b_rem
       FROM purchase_bill_items pbi
       LEFT JOIN products p ON p.product_id = pbi.product_id
       LEFT JOIN product_batches b ON b.batch_id = pbi.batch_id
       WHERE pbi.pb_id=?`, [pb_id]);
    for (const it of items) {
      if (it.b_id) {
        const sold = Math.max(0, it.b_qty - it.b_rem);
        if (sold > 0) {
          return res.status(400).json({ error: (it.product_name || "Item") + ": " + sold + " unit(s) already sold from this stock, so the bill can't be deleted" });
        }
      }
    }

    for (const it of items) {
      if (it.b_id) {
        await pdb.query("UPDATE bill_items SET batch_id=NULL WHERE batch_id=?", [it.b_id]);
        await pdb.query("DELETE FROM product_batches WHERE batch_id=?", [it.b_id]);
      }
    }
    await pdb.query("DELETE FROM purchase_bills WHERE pb_id=?", [pb_id]);  // items cascade
    if (bill.payment_mode === "CREDIT" && bill.supplier_id) {
      const bal = _r2(parseFloat(bill.balance) || 0);
      if (bal !== 0) await pdb.query("UPDATE suppliers SET balance = balance - ? WHERE supplier_id=?", [bal, bill.supplier_id]);
    }
    res.json({ success: true });
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: "Could not delete the purchase bill: " + err.message });
  }
});


// ================= SALES RETURN =================
// A return is saved as a bill with negative amounts, so every sales / cash / UPI / profit
// report subtracts it automatically. Returned goods go back into the chosen stock batch.
app.post("/create-return", async (req, res) => {
  const pdb = db.promise();
  const { items, refund_mode, customer_id, walkin_name, walkin_phone, bill_date } = req.body;
  const _r2 = (v) => Math.round(v * 100) / 100;
  const undo = { batches: [], billId: null, custId: null };
  try {
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "No items" });
    const mode = ["Cash", "UPI", "CREDIT"].includes(refund_mode) ? refund_mode : null;
    if (!mode) return res.status(400).json({ error: "Choose how the money is returned (Cash, UPI or Credit)" });

    // ---- check every row BEFORE changing anything ----
    const rows = [];
    for (let n = 0; n < items.length; n++) {
      const it = items[n];
      const label = "Row " + (n + 1);
      const product_id = parseInt(it.product_id), batch_id = parseInt(it.batch_id);
      const qty = parseInt(it.quantity), rate = parseFloat(it.rate);
      if (!product_id) return res.status(400).json({ error: label + ": select a product" });
      if (!batch_id) return res.status(400).json({ error: label + ": select the stock batch the item belongs to" });
      if (!(qty > 0)) return res.status(400).json({ error: label + ": enter a quantity" });
      if (!(rate > 0)) return res.status(400).json({ error: label + ": enter the return rate" });
      let total = parseFloat(it.total_amount);
      if (!(total > 0)) total = rate * qty;
      rows.push({ label, product_id, batch_id, qty, rate, total: _r2(total),
                  restock: !(it.restock === false || it.restock === 0 || it.restock === "0") });
    }
    const [bs] = await pdb.query(
      "SELECT pb.*, p.hsn_code FROM product_batches pb JOIN products p ON p.product_id=pb.product_id WHERE pb.batch_id IN (?)",
      [[...new Set(rows.map(r => r.batch_id))]]);
    const bMap = new Map(bs.map(b => [b.batch_id, b]));
    for (const r of rows) {
      const b = bMap.get(r.batch_id);
      if (!b) return res.status(400).json({ error: r.label + ": that stock batch no longer exists, please select again" });
      if (b.product_id !== r.product_id) return res.status(400).json({ error: r.label + ": the batch belongs to a different product" });
      r.b = b;
    }
    const total = _r2(rows.reduce((s, r) => s + r.total, 0));

    let cust_id = customer_id ? parseInt(customer_id) : null;
    if (mode === "CREDIT") {
      if (!cust_id) return res.status(400).json({ error: "Returning against credit needs a regular customer. Pick one, or choose Cash / UPI." });
      const [cs] = await pdb.query("SELECT customer_id, name, balance FROM customers WHERE customer_id=?", [cust_id]);
      if (!cs.length) return res.status(400).json({ error: "Customer not found" });
      const bal = parseFloat(cs[0].balance) || 0;
      if (total > bal + 0.001) {
        return res.status(400).json({ error: "This return (" + total.toFixed(2) + ") is more than " + cs[0].name + "'s outstanding credit (" + bal.toFixed(2) + "). Choose Cash or UPI instead." });
      }
    }

    // ---- save ----
    const [fy] = await pdb.query("SELECT fy_id FROM financial_years WHERE is_active=1 LIMIT 1");
    const fy_id = fy.length ? fy[0].fy_id : null;
    const finalDate = bill_date || localDate();
    if (!cust_id && walkin_name) {
      const [ex] = await pdb.query("SELECT customer_id FROM customers WHERE LOWER(TRIM(name))=LOWER(?) ORDER BY customer_id LIMIT 1", [String(walkin_name).trim()]);
      if (ex.length) { cust_id = ex[0].customer_id; }
      else {
        const [c] = await pdb.query("INSERT INTO customers (name, phone, balance) VALUES (?,?,0)", [String(walkin_name).trim(), walkin_phone || null]);
        cust_id = c.insertId; undo.custId = c.insertId;
      }
    }
    const [br] = await pdb.query(
      "INSERT INTO bills (bill_date, payment_mode, customer_id, fy_id, grand_total, cancelled, bill_type) VALUES (?,?,?,?,?,0,'RETURN')",
      [finalDate, mode, cust_id, fy_id, -total]);
    const bill_id = br.insertId; undo.billId = bill_id;

    for (const r of rows) {
      const cost = parseFloat(r.b.purchase_price);
      // goods back on the shelf: only the margin is lost. Goods not restocked (e.g. broken): the whole amount is lost.
      const profit = r.restock ? _r2(-(r.total - cost * r.qty)) : -r.total;
      await pdb.query(
        "INSERT INTO bill_items (bill_id, batch_id, product_id, quantity, selling_price, total_amount, profit, hsn_code, gst_percent, cgst, sgst, restocked) VALUES (?,?,?,?,?,?,?,?,0,0,0,?)",
        [bill_id, r.batch_id, r.product_id, -r.qty, r.rate, -r.total, profit, r.b.hsn_code || "", r.restock ? 1 : 0]);
      if (r.restock) {
        await pdb.query("UPDATE product_batches SET remaining_quantity = remaining_quantity + ? WHERE batch_id=?", [r.qty, r.batch_id]);
        undo.batches.push([r.batch_id, r.qty]);
      }
    }
    if (mode === "CREDIT") {
      await pdb.query("UPDATE customers SET balance = GREATEST(0, balance - ?) WHERE customer_id=?", [total, cust_id]);
    }
    res.json({ success: true, bill_id, total });
  } catch (err) {
    try {   // put things back the way they were
      for (const [bid, q] of undo.batches) {
        await pdb.query("UPDATE product_batches SET remaining_quantity = GREATEST(0, remaining_quantity - ?) WHERE batch_id=?", [q, bid]);
      }
      if (undo.billId) {
        await pdb.query("DELETE FROM bill_items WHERE bill_id=?", [undo.billId]);
        await pdb.query("DELETE FROM bills WHERE bill_id=?", [undo.billId]);
      }
      if (undo.custId) await pdb.query("DELETE FROM customers WHERE customer_id=?", [undo.custId]);
    } catch (e) { /* nothing more we can do */ }
    if (!res.headersSent) res.status(500).json({ error: "Could not save the return: " + err.message });
  }
});

async function cancelReturnBill(bill, res) {
  const pdb = db.promise();
  try {
    const [items] = await pdb.query(
      `SELECT bi.batch_id, bi.quantity, bi.restocked, pb.remaining_quantity AS b_rem, p.name AS product_name
       FROM bill_items bi
       LEFT JOIN product_batches pb ON pb.batch_id = bi.batch_id
       LEFT JOIN products p ON p.product_id = bi.product_id
       WHERE bi.bill_id=?`, [bill.bill_id]);
    // the stock that came back must still be there to take out again
    const need = new Map();
    for (const it of items) {
      if (it.restocked && it.batch_id && it.b_rem !== null) {
        const e = need.get(it.batch_id) || { qty: 0, rem: it.b_rem, name: it.product_name };
        e.qty += Math.abs(it.quantity); need.set(it.batch_id, e);
      }
    }
    for (const [, e] of need) {
      if (e.rem < e.qty) {
        return res.status(400).json({ error: "Can't cancel this return: " + e.qty + " unit(s) of " + (e.name || "an item") +
          " came back into stock but only " + e.rem + " are left (the rest were sold again)" });
      }
    }
    for (const [bid, e] of need) {
      await pdb.query("UPDATE product_batches SET remaining_quantity = remaining_quantity - ? WHERE batch_id=?", [e.qty, bid]);
    }
    if (bill.payment_mode === "CREDIT" && bill.customer_id) {
      await pdb.query("UPDATE customers SET balance = balance + ? WHERE customer_id=?", [Math.abs(parseFloat(bill.grand_total) || 0), bill.customer_id]);
    }
    await pdb.query("UPDATE bills SET cancelled=1, cancelled_at=NOW() WHERE bill_id=?", [bill.bill_id]);
    res.json({ success: true });
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: "Could not cancel the return: " + err.message });
  }
}

// ================= SERVER =================
// ── One-time, additive upgrade for Retail / Wholesale / Return bills (safe to run repeatedly) ──
const SCHEMA_UPGRADES = [
  { table: "bills",      column: "bill_type",       ddl: "ALTER TABLE bills ADD COLUMN bill_type VARCHAR(10) NOT NULL DEFAULT 'RETAIL'" },
  { table: "bill_items", column: "short_qty",       ddl: "ALTER TABLE bill_items ADD COLUMN short_qty INT NOT NULL DEFAULT 0" },
  { table: "bill_items", column: "restocked",       ddl: "ALTER TABLE bill_items ADD COLUMN restocked TINYINT NOT NULL DEFAULT 1" },
  { table: "products",   column: "wholesale_price", ddl: "ALTER TABLE products ADD COLUMN wholesale_price DECIMAL(10,2) NULL" }
];
async function ensureSchema() {
  const pdb = db.promise();
  try {                                    // staff attendance tables (separate try: if this fails, billing still works)
    await pdb.query(`CREATE TABLE IF NOT EXISTS employees (
      emp_id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100) NOT NULL, active TINYINT NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await pdb.query(`CREATE TABLE IF NOT EXISTS attendance (
      att_id INT AUTO_INCREMENT PRIMARY KEY, emp_id INT NOT NULL, att_date DATE NOT NULL,
      status VARCHAR(10) NOT NULL, UNIQUE KEY uq_emp_day (emp_id, att_date))`);
  } catch (e) { console.error("Could not create the attendance tables:", e.message); }
  try {
    for (const u of SCHEMA_UPGRADES) {
      const [r] = await pdb.query(
        "SELECT COUNT(*) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?",
        [u.table, u.column]);
      if (r[0].c === 0) {
        await pdb.query(u.ddl);
        console.log("Database upgraded: added " + u.table + "." + u.column);
      }
    }
  } catch (err) {
    const cantConnect = err.fatal || ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "PROTOCOL_CONNECTION_LOST"].includes(err.code);
    SCHEMA_ERROR = cantConnect
      ? "Can't reach the database (" + err.message + "). Make sure MySQL is running, then restart the server."
      : "The database needs a one-time update (" + err.message + "). Run bill_types.sql in MySQL, then restart the server.";
    console.error("\n!!! " + SCHEMA_ERROR + "\n");
  }
}
// ── ATTENDANCE ──
const ATT_STATUS = ["FULL", "HALF", "ABSENT"];
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));

app.get("/employees", async (req, res) => {
  try { const [r] = await db.promise().query("SELECT emp_id, name FROM employees WHERE active=1 ORDER BY name"); res.json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/employees", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().replace(/\s+/g, " ");
    if (!name) return res.status(400).json({ error: "Enter the employee name" });
    const pdb = db.promise();
    const [ex] = await pdb.query("SELECT emp_id, active FROM employees WHERE LOWER(name)=LOWER(?) LIMIT 1", [name]);
    if (ex.length && ex[0].active) return res.status(400).json({ error: name + " is already in the list" });
    if (ex.length) { await pdb.query("UPDATE employees SET active=1 WHERE emp_id=?", [ex[0].emp_id]); return res.json({ emp_id: ex[0].emp_id, name }); }   // re-adding someone removed earlier brings their old attendance back
    const [ins] = await pdb.query("INSERT INTO employees (name) VALUES (?)", [name]);
    res.json({ emp_id: ins.insertId, name });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put("/employees/:id", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().replace(/\s+/g, " ");
    if (!name) return res.status(400).json({ error: "Enter the employee name" });
    await db.promise().query("UPDATE employees SET name=? WHERE emp_id=?", [name, req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// removing only hides the person (their past attendance is kept)
app.delete("/employees/:id", async (req, res) => {
  try { await db.promise().query("UPDATE employees SET active=0 WHERE emp_id=?", [req.params.id]); res.json({ success: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// mark one day: status FULL | HALF | ABSENT, or "" to clear it
app.post("/attendance", async (req, res) => {
  try {
    const { emp_id, date } = req.body, status = String(req.body.status || "").toUpperCase();
    if (!emp_id || !isDay(date)) return res.status(400).json({ error: "Employee and date are required" });
    const pdb = db.promise();
    if (!status) { await pdb.query("DELETE FROM attendance WHERE emp_id=? AND att_date=?", [emp_id, date]); return res.json({ success: true, status: "" }); }
    if (!ATT_STATUS.includes(status)) return res.status(400).json({ error: "Status must be FULL, HALF or ABSENT" });
    await pdb.query("INSERT INTO attendance (emp_id, att_date, status) VALUES (?,?,?) ON DUPLICATE KEY UPDATE status=VALUES(status)", [emp_id, date, status]);
    res.json({ success: true, status });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// the sheet: ?from=YYYY-MM-DD&to=YYYY-MM-DD[&emp_id=]
app.get("/attendance", async (req, res) => {
  try {
    const { from, to, emp_id } = req.query;
    if (!isDay(from) || !isDay(to) || to < from) return res.status(400).json({ error: "Choose a valid From and To date" });
    const pdb = db.promise();
    const [recs] = await pdb.query("SELECT emp_id, DATE_FORMAT(att_date,'%Y-%m-%d') AS d, status FROM attendance WHERE att_date BETWEEN ? AND ?", [from, to]);
    const [emps] = await pdb.query("SELECT emp_id, name, active FROM employees ORDER BY name");
    const withRecs = new Set(recs.map(x => x.emp_id));
    const list = emps.filter(e => (e.active || withRecs.has(e.emp_id)) && (!emp_id || String(e.emp_id) === String(emp_id)));
    const out = list.map(e => {
      const days = {}; let full = 0, half = 0, absent = 0;
      recs.filter(x => x.emp_id === e.emp_id).forEach(x => { days[x.d] = x.status; if (x.status === "FULL") full++; else if (x.status === "HALF") half++; else absent++; });
      return { emp_id: e.emp_id, name: e.name, left: !e.active, days, full, half, absent, present_days: full + half * 0.5 };
    });
    res.json({ from, to, employees: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── BACKUP (built into the app: the Backup button on the Dashboard) ──
// Writes a normal .sql file that MySQL can restore.  No extra programs or .bat files are needed.
const fs = require("fs");
const BACKUP_DIR = process.env.BACKUP_DIR || (process.platform === "win32" ? "C:\\ShopBackups" : path.join(__dirname, "backups"));
let backupRunning = false;

async function makeBackup(kind) {
  if (backupRunning) throw new Error("A backup is already running, please wait a moment");
  backupRunning = true;
  const pdb = db.promise();
  const d = new Date(), p2 = (n) => String(n).padStart(2, "0");
  const stamp = d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + "_" + p2(d.getHours()) + "-" + p2(d.getMinutes());
  const name = "shop_" + stamp + (kind === "auto" ? "_auto" : "") + ".sql";
  const file = path.join(BACKUP_DIR, name), tmp = file + ".part";
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const [tabs] = await pdb.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
    const tableNames = tabs.map(t => Object.values(t)[0]);
    const fd = fs.openSync(tmp, "w");
    const w = (txt) => fs.writeSync(fd, txt);
    w("-- SUN CERAMIC backup\n-- Created: " + d.toString() + "\n-- To restore: mysql -u shopuser -p shop_management < this_file.sql\n\n");
    w("/*!40101 SET NAMES utf8mb4 */;\nSET FOREIGN_KEY_CHECKS=0;\nSET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';\n\n");
    let totalRows = 0;
    for (const t of tableNames) {
      const [[cr]] = await pdb.query("SHOW CREATE TABLE ??", [t]);
      w("-- Table: " + t + "\nDROP TABLE IF EXISTS `" + t + "`;\n" + cr["Create Table"] + ";\n");
      const [rows] = await pdb.query("SELECT * FROM ??", [t]);
      for (let i = 0; i < rows.length; i += 200) {
        const part = rows.slice(i, i + 200);
        const cols = Object.keys(part[0]).map(c => "`" + c + "`").join(",");
        w("INSERT INTO `" + t + "` (" + cols + ") VALUES\n" +
          part.map(r => "(" + Object.values(r).map(v => db.escape(v)).join(",") + ")").join(",\n") + ";\n");
      }
      totalRows += rows.length;
      w("\n");
    }
    w("SET FOREIGN_KEY_CHECKS=1;\n-- Dump completed on " + new Date().toISOString() + "\n");
    fs.closeSync(fd);
    fs.renameSync(tmp, file);                       // only a finished file gets the real name
    const size = fs.statSync(file).size;
    // backups are never deleted by the app
    try { fs.appendFileSync(path.join(BACKUP_DIR, "backup_log.txt"), new Date().toLocaleString() + "  OK  " + name + "  (" + (kind || "manual") + ", " + tableNames.length + " tables, " + totalRows + " rows)\n"); } catch (e) {}
    return { file: name, folder: BACKUP_DIR, size, tables: tableNames.length, rows: totalRows };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (x) {}
    try { fs.appendFileSync(path.join(BACKUP_DIR, "backup_log.txt"), new Date().toLocaleString() + "  FAILED  " + e.message + "\n"); } catch (x) {}
    throw e;
  } finally { backupRunning = false; }
}

app.post("/backup-now", async (req, res) => {
  try { res.json({ success: true, ...(await makeBackup("manual")) }); }
  catch (e) { res.status(500).json({ error: "Backup failed: " + e.message }); }
});

app.get("/backup-list", (req, res) => {
  try {
    if (!fs.existsSync(BACKUP_DIR)) return res.json({ folder: BACKUP_DIR, files: [] });
    const files = fs.readdirSync(BACKUP_DIR).filter(f => /^shop_.*\.sql$/.test(f)).map(f => {
      const st = fs.statSync(path.join(BACKUP_DIR, f));
      return { name: f, size: st.size, time: st.mtimeMs, auto: /_auto\.sql$/.test(f) };
    }).sort((a, b) => b.time - a.time).slice(0, 10);
    res.json({ folder: BACKUP_DIR, files });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

ensureSchema().then(() => app.listen(3000, () => console.log("Running on port 3000")));