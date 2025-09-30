// server.js
const express = require("express");
const cors = require("cors");
const Database = require("better-sqlite3");
const path = require("path");

// ===== CONFIG =====
const PORT = process.env.PORT || 3000;
// Optional: set a password to protect the site & API (Basic Auth)
// PowerShell example: $env:APP_PASSWORD="mypassword"; node server.js
const APP_PASSWORD = process.env.APP_PASSWORD || "";

// ===== DB =====
const db = new Database("customers.db");
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT,
    email TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// ===== APP =====
const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// ----- Optional Basic Auth (protect everything except /api/health) -----
if (APP_PASSWORD) {
  app.use((req, res, next) => {
    if (req.path === "/api/health") return next();
    const hdr = req.headers.authorization || "";
    const ok = hdr.startsWith("Basic ") &&
      (() => {
        const decoded = Buffer.from(hdr.slice(6), "base64").toString("utf8");
        // username:anything, password: APP_PASSWORD
        const parts = decoded.split(":");
        return parts.length >= 2 && parts.slice(1).join(":") === APP_PASSWORD;
      })();
    if (!ok) {
      res.set("WWW-Authenticate", 'Basic realm="Protected"');
      return res.status(401).send("Authentication required");
    }
    next();
  });
}

// Static site
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (_req, res) => res.json({ ok: true }));

// ===== Helpers =====
const rowCount = () => db.prepare("SELECT COUNT(*) as c FROM customers").get().c;

// ===== API: List with search + pagination =====
app.get("/api/customers", (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const page = Math.max(1, parseInt(req.query.page || "1", 10));
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || "10", 10)));
  const offset = (page - 1) * limit;

  if (q) {
    const total = db.prepare(`
      SELECT COUNT(*) as c
      FROM customers
      WHERE lower(name) LIKE ? OR lower(phone) LIKE ? OR lower(email) LIKE ?
    `).get(`%${q}%`, `%${q}%`, `%${q}%`).c;

    const items = db.prepare(`
      SELECT * FROM customers
      WHERE lower(name) LIKE ? OR lower(phone) LIKE ? OR lower(email) LIKE ?
      ORDER BY updated_at DESC, name ASC
      LIMIT ? OFFSET ?
    `).all(`%${q}%`, `%${q}%`, `%${q}%`, limit, offset);

    return res.json({ items, total, page, limit });
  }

  const total = rowCount();
  const items = db.prepare(`
    SELECT * FROM customers
    ORDER BY updated_at DESC, name ASC
    LIMIT ? OFFSET ?
  `).all(limit, offset);

  res.json({ items, total, page, limit });
});

// Create
app.post("/api/customers", (req, res) => {
  const { name, phone, email } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: "Name is required" });
  const now = new Date().toISOString();
  const info = db.prepare(`
    INSERT INTO customers (name, phone, email, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(name.trim(), phone || "", email || "", now, now);
  const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(info.lastInsertRowid);
  res.status(201).json(row);
});

// Read one
app.get("/api/customers/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(row);
});

// Update
app.put("/api/customers/:id", (req, res) => {
  const { name, phone, email } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: "Name is required" });
  const now = new Date().toISOString();
  const info = db.prepare(`
    UPDATE customers SET name = ?, phone = ?, email = ?, updated_at = ? WHERE id = ?
  `).run(name.trim(), phone || "", email || "", now, req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: "Not found" });
  const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(req.params.id);
  res.json(row);
});

// Delete
app.delete("/api/customers/:id", (req, res) => {
  const info = db.prepare("DELETE FROM customers WHERE id = ?").run(req.params.id);
  res.json({ deleted: info.changes });
});

// Danger: clear all
app.delete("/api/customers", (_req, res) => {
  const info = db.prepare("DELETE FROM customers").run();
  res.json({ deleted: info.changes });
});

// ===== Export =====
app.get("/api/customers/export.json", (_req, res) => {
  const items = db.prepare("SELECT * FROM customers ORDER BY id ASC").all();
  res.setHeader("Content-Disposition", `attachment; filename=customers.json`);
  res.json(items);
});

app.get("/api/customers/export.csv", (_req, res) => {
  const items = db.prepare("SELECT * FROM customers ORDER BY id ASC").all();
  const head = ["id","name","phone","email","created_at","updated_at"].join(",");
  const esc = v => `"${String(v ?? "").replaceAll('"','""')}"`;
  const rows = items.map(r => [r.id, r.name, r.phone, r.email, r.created_at, r.updated_at].map(esc).join(","));
  const csv = [head, ...rows].join("\r\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename=customers.csv`);
  res.send(csv);
});

// ===== Import (JSON array). mode=replace|append (default append) =====
app.post("/api/customers/import", (req, res) => {
  const mode = (req.query.mode || "append").toLowerCase();
  if (!Array.isArray(req.body)) return res.status(400).json({ error: "Body must be JSON array" });
  const trx = db.transaction((rows) => {
    if (mode === "replace") db.prepare("DELETE FROM customers").run();
    const ins = db.prepare(`
      INSERT INTO customers (name, phone, email, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    for (const r of rows) {
      ins.run(String(r.name||"").trim(), r.phone||"", r.email||"", r.created_at||now, r.updated_at||now);
    }
  });
  trx(req.body);
  res.json({ ok: true, count: req.body.length });
});

app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));

