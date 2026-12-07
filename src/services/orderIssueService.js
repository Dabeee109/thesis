const db = require('../../database/db');

let tableReady = false;

async function ensureOrderIssuesTable() {
  if (tableReady) return;
  const isSqlite = typeof db.isUsingFallback === 'function' && db.isUsingFallback();
  const sql = isSqlite
    ? `CREATE TABLE IF NOT EXISTS order_issues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NULL,
        order_number VARCHAR(64) NULL,
        customer_psid VARCHAR(100) NULL,
        customer_name VARCHAR(150) NULL,
        issue_type VARCHAR(64) DEFAULT 'unreceived_order',
        message TEXT NOT NULL,
        status VARCHAR(32) DEFAULT 'open',
        resolved_by VARCHAR(120) NULL,
        resolved_at TIMESTAMP NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`
    : `CREATE TABLE IF NOT EXISTS order_issues (
        id INT AUTO_INCREMENT PRIMARY KEY,
        order_id INT NULL,
        order_number VARCHAR(64) NULL,
        customer_psid VARCHAR(100) NULL,
        customer_name VARCHAR(150) NULL,
        issue_type VARCHAR(64) DEFAULT 'unreceived_order',
        message TEXT NOT NULL,
        status VARCHAR(32) DEFAULT 'open',
        resolved_by VARCHAR(120) NULL,
        resolved_at TIMESTAMP NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

  await db.query(sql);
  tableReady = true;
}

function resetTableReadyFlag() {
  tableReady = false;
}

async function recordOrderIssue({ orderId = null, orderNumber = null, psid = null, customerName = 'Customer', issueType = 'unreceived_order', message = '' }) {
  await ensureOrderIssuesTable();
  const cleanOrderNum = orderNumber ? String(orderNumber).replace(/^#/, '') : null;
  const cleanMsg = String(message || '').trim().slice(0, 500) || 'Customer reported an order issue.';

  // Deduplicate rapid follow-ups for the same open issue (append follow-up message instead of spamming duplicate rows)
  if (psid) {
    const [existing] = await db.query(
      `SELECT id, message FROM order_issues
       WHERE customer_psid = ? AND status = 'open' AND (order_number = ? OR (? IS NULL AND order_number IS NULL))
       ORDER BY id DESC LIMIT 1`,
      [String(psid), cleanOrderNum, cleanOrderNum]
    );
    if (existing && existing.length > 0) {
      const prev = String(existing[0].message || '');
      const updatedMsg = prev.includes(cleanMsg) ? prev : `${prev} | Follow-up: ${cleanMsg}`.slice(0, 600);
      await db.query(`UPDATE order_issues SET message = ? WHERE id = ?`, [updatedMsg, existing[0].id]);
      return { id: existing[0].id, deduplicated: true, orderNumber: cleanOrderNum };
    }
  }

  const [res] = await db.query(
    `INSERT INTO order_issues (order_id, order_number, customer_psid, customer_name, issue_type, message, status)
     VALUES (?, ?, ?, ?, ?, ?, 'open')`,
    [orderId || null, cleanOrderNum, psid ? String(psid) : null, String(customerName || 'Customer').slice(0, 140), issueType, cleanMsg]
  );
  return { id: res?.insertId || null, deduplicated: false, orderNumber: cleanOrderNum };
}

async function getOpenOrderIssues() {
  await ensureOrderIssuesTable();
  const [rows] = await db.query(
    `SELECT id, order_id, order_number, customer_psid, customer_name, issue_type, message, status, created_at
     FROM order_issues
     WHERE status = 'open'
     ORDER BY id DESC
     LIMIT 30`
  );
  return Array.isArray(rows) ? rows : [];
}

async function resolveOrderIssue(issueId, resolvedBy = 'Admin') {
  await ensureOrderIssuesTable();
  const idNum = Number(issueId);
  if (!Number.isFinite(idNum) || idNum <= 0) {
    return { updated: false };
  }
  const [res] = await db.query(
    `UPDATE order_issues
     SET status = 'resolved', resolved_by = ?, resolved_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'open'`,
    [String(resolvedBy || 'Admin').slice(0, 110), idNum]
  );
  return { updated: Boolean(res && res.affectedRows > 0), id: idNum };
}

module.exports = {
  ensureOrderIssuesTable,
  resetTableReadyFlag,
  recordOrderIssue,
  getOpenOrderIssues,
  resolveOrderIssue
};
