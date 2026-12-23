// Archive : lecture seule. Chaque ligne supprimée dans l'application est copiée
// dans deleted_records par un trigger PostgreSQL (voir lib/archiveSchema.js).
// Il n'y a volontairement aucune route pour vider ou modifier l'archive.
const router = require('express').Router();
const { pool } = require('../db');
const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);

// Tables qui ont une ligne supprimée, avec leur nombre (pour le filtre).
router.get('/tables', wrap(async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT table_name, COUNT(*)::int AS n FROM deleted_records GROUP BY table_name ORDER BY n DESC, table_name');
  res.json(rows);
}));

// Filtres : table, q (texte libre), page / per_page.
router.get('/', wrap(async (req, res) => {
  const { table, q } = req.query;
  const perPage = Math.min(500, Math.max(10, parseInt(req.query.per_page) || 100));
  const page    = Math.max(1, parseInt(req.query.page) || 1);

  // image_data (photo d'une facture scannée) reste en base mais n'est pas listée.
  // Les noms sont relus depuis les fiches, qui sont désactivées et non supprimées.
  const from = `
    FROM (
      SELECT d.id, d.table_name, d.record_id, d.deleted_at,
             d.row_data - 'image_data' AS row_data,
             cc.name AS client_name,
             em.name AS employee_name,
             COALESCE(p.name, tp.name, gp.name, cm.name, cs.name) AS product_name
      FROM deleted_records d
      LEFT JOIN credit_clients cc    ON cc.id::text = d.row_data->>'credit_client_id'
      LEFT JOIN employees em         ON em.id::text = d.row_data->>'employee_id'
      LEFT JOIN products p           ON d.table_name='product_sales' AND p.id::text = d.row_data->>'product_id'
      LEFT JOIN tabac_products tp    ON d.table_name LIKE 'tabac%' AND tp.id::text = d.row_data->>'product_id'
      LEFT JOIN graissage_products gp ON d.table_name LIKE 'graissage%' AND gp.id::text = d.row_data->>'product_id'
      LEFT JOIN cafe_menu cm         ON cm.id::text = d.row_data->>'menu_item_id'
      LEFT JOIN cafe_stock_items cs  ON cs.id::text = d.row_data->>'stock_item_id'
    ) a WHERE 1=1`;
  const params = [];
  let where = '';
  if (table) { params.push(String(table)); where += ` AND a.table_name=$${params.length}`; }
  if (q && String(q).trim()) {
    params.push('%' + String(q).trim() + '%');
    where += ` AND CONCAT_WS(' ', a.row_data::text, a.client_name, a.employee_name, a.product_name) ILIKE $${params.length}`;
  }

  const { rows: [{ n }] } = await pool.query(`SELECT COUNT(*)::int AS n ${from} ${where}`, params);
  params.push(perPage, (page - 1) * perPage);
  const { rows } = await pool.query(
    `SELECT a.* ${from} ${where} ORDER BY a.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  res.json({ rows, total: n, page, pages: Math.max(1, Math.ceil(n / perPage)) });
}));

module.exports = router;
