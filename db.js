require('dotenv').config();
const pg = require('pg');
const { Pool } = pg;
const bcrypt = require('bcryptjs');

// node-postgres returns NUMERIC/DECIMAL (OID 1700) as strings to avoid precision
// loss. Our money columns are NUMERIC(16,4) but the whole app does JS-number
// arithmetic on them, so parse them back to numbers — storage stays exact, app
// behaviour is unchanged. (REAL/float8 already come back as numbers.)
pg.types.setTypeParser(1700, v => (v === null ? null : parseFloat(v)));

// pg-connection-string warns that sslmode 'require' is currently treated as
// 'verify-full' and will weaken to libpq semantics in pg v9. We pin TLS
// explicitly via the ssl object below, so the URL param is redundant — strip
// it to silence the deprecation warning without changing security posture.
function stripSslmode(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    u.searchParams.delete('sslmode');
    return u.toString();
  } catch {
    return url;
  }
}

// Railway private network (…railway.internal): plain TCP inside the datacenter,
// no TLS. Everything else (Neon, public proxies) keeps TLS on.
const isRailwayInternal = (() => {
  try { return new URL(process.env.DATABASE_URL).hostname.endsWith('.railway.internal'); }
  catch { return false; }
})();

const pgPool = new Pool({
  connectionString: stripSslmode(process.env.DATABASE_URL),
  ssl: isRailwayInternal ? false
    : process.env.NODE_ENV === 'production'
      ? { rejectUnauthorized: true }
      : { rejectUnauthorized: false }
});

const { toPostgres } = require('./lib/toPostgres');
const { ARCHIVE_SQL } = require('./lib/archiveSchema');

const pool = {
  query:   (sql, params = []) => pgPool.query(toPostgres(sql), params),
  connect: () => pgPool.connect()
};

async function initDB() {
  // ── Core schema (safe to run on existing DB — all IF NOT EXISTS) ──
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            SERIAL PRIMARY KEY,
      username      TEXT NOT NULL UNIQUE,
      full_name     TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'caissier',
      is_active     INTEGER NOT NULL DEFAULT 1,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS fuel_types (
      id              SERIAL PRIMARY KEY,
      name            TEXT NOT NULL,
      price_per_liter REAL NOT NULL DEFAULT 0,
      color_hex       TEXT NOT NULL DEFAULT '#0070F2',
      is_active       INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS pumps (
      id           SERIAL PRIMARY KEY,
      name         TEXT NOT NULL,
      fuel_type_id INTEGER NOT NULL REFERENCES fuel_types(id),
      status       TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS shifts (
      id                    SERIAL PRIMARY KEY,
      opened_by             INTEGER REFERENCES users(id),
      status                TEXT NOT NULL DEFAULT 'open',
      opened_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at             TIMESTAMPTZ,
      total_liters_sold     REAL,
      total_fuel_revenue    REAL,
      total_credit_deducted REAL,
      total_product_sales   REAL,
      net_cash              REAL,
      notes                 TEXT,
      avance                REAL NOT NULL DEFAULT 0,
      pompiste              TEXT,
      heure_debut           TEXT,
      heure_fin             TEXT
    );
    CREATE TABLE IF NOT EXISTS pump_readings (
      id           SERIAL PRIMARY KEY,
      shift_id     INTEGER NOT NULL REFERENCES shifts(id),
      pump_id      INTEGER NOT NULL REFERENCES pumps(id),
      reading_type TEXT NOT NULL,
      meter_value  REAL NOT NULL,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(shift_id, pump_id, reading_type)
    );
    CREATE TABLE IF NOT EXISTS credit_clients (
      id           SERIAL PRIMARY KEY,
      name         TEXT NOT NULL,
      phone        TEXT,
      company      TEXT,
      notes        TEXT,
      credit_limit REAL,
      balance_due  REAL NOT NULL DEFAULT 0,
      is_active    INTEGER NOT NULL DEFAULT 1,
      ice          TEXT,
      adresse      TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS credit_sales (
      id                SERIAL PRIMARY KEY,
      shift_id          INTEGER NOT NULL REFERENCES shifts(id),
      credit_client_id  INTEGER NOT NULL REFERENCES credit_clients(id),
      pump_id           INTEGER REFERENCES pumps(id),
      liters            REAL NOT NULL DEFAULT 0,
      price_per_liter   REAL NOT NULL DEFAULT 0,
      amount            REAL NOT NULL,
      recorded_by       INTEGER REFERENCES users(id),
      notes             TEXT,
      product_type      TEXT NOT NULL DEFAULT 'carburant',
      sale_time         TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS credit_payments (
      id               SERIAL PRIMARY KEY,
      credit_client_id INTEGER NOT NULL REFERENCES credit_clients(id),
      shift_id         INTEGER REFERENCES shifts(id),
      amount           REAL NOT NULL,
      recorded_by      INTEGER REFERENCES users(id),
      notes            TEXT,
      payment_time     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS products (
      id        SERIAL PRIMARY KEY,
      reference TEXT NOT NULL,
      name      TEXT NOT NULL,
      category  TEXT NOT NULL DEFAULT 'Huiles',
      unit      TEXT NOT NULL DEFAULT 'unité',
      price     REAL NOT NULL,
      stock_qty REAL NOT NULL DEFAULT 0,
      stock_min REAL NOT NULL DEFAULT 5,
      is_active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS product_sales (
      id           SERIAL PRIMARY KEY,
      shift_id     INTEGER NOT NULL REFERENCES shifts(id),
      product_id   INTEGER NOT NULL REFERENCES products(id),
      quantity     REAL NOT NULL,
      unit_price   REAL NOT NULL,
      total_amount REAL NOT NULL,
      recorded_by  INTEGER REFERENCES users(id),
      sale_time    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id           SERIAL PRIMARY KEY,
      category     TEXT NOT NULL DEFAULT 'Autre',
      description  TEXT NOT NULL,
      amount       REAL NOT NULL,
      expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
      notes        TEXT,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS fuel_deliveries (
      id               SERIAL PRIMARY KEY,
      fuel_type_id     INTEGER NOT NULL REFERENCES fuel_types(id),
      quantity_liters  REAL NOT NULL,
      delivery_date    DATE NOT NULL DEFAULT CURRENT_DATE,
      supplier         TEXT,
      notes            TEXT,
      cost_per_liter   REAL,
      recorded_by      INTEGER REFERENCES users(id),
      numero_cheque    TEXT,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS bank_settings (
      id              SERIAL PRIMARY KEY,
      account_name    TEXT NOT NULL DEFAULT 'Compte Principal',
      initial_balance REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS bank_transactions (
      id            SERIAL PRIMARY KEY,
      txn_date      DATE NOT NULL DEFAULT CURRENT_DATE,
      type          TEXT NOT NULL,
      category      TEXT NOT NULL DEFAULT 'Autre',
      description   TEXT NOT NULL,
      amount        REAL NOT NULL,
      check_number  TEXT,
      beneficiary   TEXT,
      due_date      DATE,
      check_status  TEXT,
      notes         TEXT,
      recorded_by   INTEGER REFERENCES users(id),
      is_reconciled INTEGER NOT NULL DEFAULT 0,
      reconciled_at DATE,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS cafe_menu (
      id        SERIAL PRIMARY KEY,
      name      TEXT NOT NULL,
      emoji     TEXT NOT NULL DEFAULT '☕',
      price     REAL NOT NULL DEFAULT 7,
      is_active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS cafe_sales (
      id           SERIAL PRIMARY KEY,
      sale_date    DATE NOT NULL DEFAULT CURRENT_DATE,
      menu_item_id INTEGER NOT NULL REFERENCES cafe_menu(id),
      quantity     REAL NOT NULL DEFAULT 0,
      unit_price   REAL NOT NULL DEFAULT 0,
      total        REAL NOT NULL DEFAULT 0,
      recorded_by  INTEGER REFERENCES users(id),
      UNIQUE(sale_date, menu_item_id)
    );
    CREATE TABLE IF NOT EXISTS cafe_stock_items (
      id            SERIAL PRIMARY KEY,
      name          TEXT NOT NULL,
      unit          TEXT NOT NULL DEFAULT 'unité',
      cost_per_unit REAL NOT NULL DEFAULT 0,
      is_active     INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS cafe_stock_usage (
      id            SERIAL PRIMARY KEY,
      usage_date    DATE NOT NULL DEFAULT CURRENT_DATE,
      stock_item_id INTEGER NOT NULL REFERENCES cafe_stock_items(id),
      quantity_used REAL NOT NULL DEFAULT 0,
      cost_per_unit REAL NOT NULL DEFAULT 0,
      total_cost    REAL NOT NULL DEFAULT 0,
      recorded_by   INTEGER REFERENCES users(id),
      UNIQUE(usage_date, stock_item_id)
    );
    CREATE TABLE IF NOT EXISTS service_entries (
      id           SERIAL PRIMARY KEY,
      entry_date   DATE NOT NULL DEFAULT CURRENT_DATE,
      service_type TEXT NOT NULL,
      montant      REAL NOT NULL DEFAULT 0,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // ── Seed fuel types ──
  const { rows: [{ c: ftc }] } = await pgPool.query('SELECT COUNT(*) as c FROM fuel_types');
  if (parseInt(ftc) === 0) {
    await pgPool.query(`INSERT INTO fuel_types (name,price_per_liter,color_hex) VALUES ('Gazoil',11.00,'#0070F2'),('Essence',12.50,'#E84C3D')`);
  }

  // ── Ensure bank_settings has a row ──
  await pgPool.query(`INSERT INTO bank_settings (id,account_name,initial_balance) VALUES (1,'Compte Principal',0) ON CONFLICT (id) DO NOTHING`);

  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS cuves (
      id             SERIAL PRIMARY KEY,
      name           TEXT NOT NULL,
      fuel_type_id   INTEGER NOT NULL REFERENCES fuel_types(id),
      capacite_max   REAL NOT NULL DEFAULT 20000,
      niveau_alerte  REAL NOT NULL DEFAULT 3000,
      is_active      INTEGER NOT NULL DEFAULT 1,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS cuve_lectures (
      id            SERIAL PRIMARY KEY,
      cuve_id       INTEGER NOT NULL REFERENCES cuves(id),
      lecture_date  DATE NOT NULL DEFAULT CURRENT_DATE,
      niveau_litres REAL NOT NULL,
      recorded_by   INTEGER REFERENCES users(id),
      notes         TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(cuve_id, lecture_date)
    );
    CREATE TABLE IF NOT EXISTS cuve_livraisons (
      id             SERIAL PRIMARY KEY,
      cuve_id        INTEGER NOT NULL REFERENCES cuves(id),
      livraison_date DATE NOT NULL DEFAULT CURRENT_DATE,
      litres_recus   REAL NOT NULL,
      fournisseur    TEXT,
      prix_unitaire  REAL,
      bon_livraison  TEXT,
      recorded_by    INTEGER REFERENCES users(id),
      notes          TEXT,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS tabac_products (
      id         SERIAL PRIMARY KEY,
      name       TEXT NOT NULL,
      prix_achat REAL NOT NULL,
      prix_vente REAL NOT NULL,
      is_active  INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS tabac_ventes (
      id          SERIAL PRIMARY KEY,
      vente_date  DATE NOT NULL DEFAULT CURRENT_DATE,
      product_id  INTEGER NOT NULL REFERENCES tabac_products(id),
      quantite    REAL NOT NULL DEFAULT 1,
      prix_vente  REAL NOT NULL,
      prix_achat  REAL NOT NULL,
      montant     REAL NOT NULL,
      benefice    REAL NOT NULL,
      recorded_by INTEGER REFERENCES users(id),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(vente_date, product_id)
    );
    CREATE TABLE IF NOT EXISTS factures (
      id             SERIAL PRIMARY KEY,
      numero         TEXT NOT NULL UNIQUE,
      facture_date   DATE NOT NULL DEFAULT CURRENT_DATE,
      client_name    TEXT NOT NULL,
      client_adresse TEXT,
      client_ice     TEXT,
      total_ht       REAL NOT NULL DEFAULT 0,
      montant_tva    REAL NOT NULL DEFAULT 0,
      total_ttc      REAL NOT NULL DEFAULT 0,
      notes          TEXT,
      recorded_by    INTEGER REFERENCES users(id),
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS facture_lignes (
      id           SERIAL PRIMARY KEY,
      facture_id   INTEGER NOT NULL REFERENCES factures(id),
      code_produit TEXT,
      designation  TEXT NOT NULL,
      quantite     REAL NOT NULL,
      prix_ht      REAL NOT NULL,
      taux_tva     REAL NOT NULL DEFAULT 10,
      total_ht     REAL NOT NULL,
      montant_tva  REAL NOT NULL,
      montant_ttc  REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS facture_clients (
      id         SERIAL PRIMARY KEY,
      name       TEXT NOT NULL,
      ice        TEXT,
      adresse    TEXT,
      is_active  INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS activity_logs (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER,
      username   TEXT NOT NULL DEFAULT '?',
      module     TEXT NOT NULL DEFAULT 'API',
      action     TEXT NOT NULL,
      details    TEXT,
      ip_addr    TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_logs_created ON activity_logs(created_at DESC);
  `);

  await pgPool.query('ALTER TABLE factures ADD COLUMN IF NOT EXISTS mode_paiement TEXT');
  await pgPool.query('ALTER TABLE shifts ADD COLUMN IF NOT EXISTS avance REAL NOT NULL DEFAULT 0');
  await pgPool.query('ALTER TABLE shifts ADD COLUMN IF NOT EXISTS credit_paid REAL NOT NULL DEFAULT 0');
  await pgPool.query('ALTER TABLE shifts ADD COLUMN IF NOT EXISTS pompiste TEXT');
  await pgPool.query('ALTER TABLE shifts ADD COLUMN IF NOT EXISTS heure_debut TEXT');
  await pgPool.query('ALTER TABLE shifts ADD COLUMN IF NOT EXISTS heure_fin TEXT');
  await pgPool.query('ALTER TABLE credit_sales ADD COLUMN IF NOT EXISTS product_type TEXT NOT NULL DEFAULT \'carburant\'');
  try { await pgPool.query('ALTER TABLE credit_sales ALTER COLUMN pump_id DROP NOT NULL'); } catch(_) {}
  // Bon reel mais que le client ne reconnait pas (pas de bon papier): il reste
  // dans la caisse, le CA et le solde, mais n'apparait pas sur le releve client.
  await pgPool.query('ALTER TABLE credit_sales ADD COLUMN IF NOT EXISTS hors_releve BOOLEAN NOT NULL DEFAULT FALSE');
  await pgPool.query('ALTER TABLE credit_clients ADD COLUMN IF NOT EXISTS credit_limit REAL');
  await pgPool.query('ALTER TABLE fuel_deliveries ADD COLUMN IF NOT EXISTS numero_cheque TEXT');
  await pgPool.query('ALTER TABLE fuel_types ADD COLUMN IF NOT EXISTS cost_per_liter REAL NOT NULL DEFAULT 0');
  await pgPool.query('ALTER TABLE credit_clients ADD COLUMN IF NOT EXISTS ice TEXT');
  await pgPool.query('ALTER TABLE credit_clients ADD COLUMN IF NOT EXISTS adresse TEXT');
  await pgPool.query('ALTER TABLE expenses ADD COLUMN IF NOT EXISTS shift_id INTEGER REFERENCES shifts(id)');
  // Boutique QR scan sales record without an open poste — make shift_id optional.
  try { await pgPool.query('ALTER TABLE product_sales ALTER COLUMN shift_id DROP NOT NULL'); } catch(_) {}
  // Credit sales can be recorded without an open poste too.
  try { await pgPool.query('ALTER TABLE credit_sales ALTER COLUMN shift_id DROP NOT NULL'); } catch(_) {}
  // Offline QR scan sales carry a client-generated id so replays don't double-count.
  await pgPool.query('ALTER TABLE product_sales ADD COLUMN IF NOT EXISTS client_uid TEXT');
  try { await pgPool.query('CREATE UNIQUE INDEX IF NOT EXISTS product_sales_client_uid_idx ON product_sales(client_uid) WHERE client_uid IS NOT NULL'); } catch(_) {}
  // Client payments: a client-generated id per submission so a double-click or a
  // network retry on a slow connection returns the first payment instead of
  // recording it twice.
  await pgPool.query('ALTER TABLE credit_payments ADD COLUMN IF NOT EXISTS client_uid TEXT');
  try { await pgPool.query('CREATE UNIQUE INDEX IF NOT EXISTS credit_payments_client_uid_idx ON credit_payments(client_uid) WHERE client_uid IS NOT NULL'); } catch(_) {}
  // What the payment really took off balance_due (it is clamped at 0), so an
  // annulation gives back exactly that and not the full amount. NULL = legacy row.
  await pgPool.query('ALTER TABLE credit_payments ADD COLUMN IF NOT EXISTS balance_applied REAL');
  // Real entry time (payment_time can be backdated) — used to spot re-typed duplicates.
  // No default on ADD so existing rows stay NULL instead of all looking "just entered".
  await pgPool.query('ALTER TABLE credit_payments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ');
  await pgPool.query('ALTER TABLE credit_payments ALTER COLUMN created_at SET DEFAULT NOW()');
  await pgPool.query('ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS bank_ref TEXT');
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS bank_import_rules (
      id          SERIAL PRIMARY KEY,
      signature   TEXT NOT NULL UNIQUE,
      category    TEXT,
      txn_type    TEXT,
      hits        INTEGER NOT NULL DEFAULT 1,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS tabac_achats (
      id          SERIAL PRIMARY KEY,
      product_id  INTEGER NOT NULL REFERENCES tabac_products(id),
      quantite    REAL NOT NULL,
      prix_achat  REAL NOT NULL,
      achat_date  DATE NOT NULL DEFAULT CURRENT_DATE,
      notes       TEXT,
      recorded_by INTEGER REFERENCES users(id),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Manual stock adjustment column for tabac (inventory corrections, kept
  // separate from purchases so cost reports stay clean).
  await pgPool.query('ALTER TABLE tabac_products ADD COLUMN IF NOT EXISTS stock_adjust REAL NOT NULL DEFAULT 0');

  // Stock change history — every manual stock change (both carburant huile
  // products and tabac), with the date it happened.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS stock_adjustments (
      id           SERIAL PRIMARY KEY,
      module       TEXT NOT NULL,            -- 'produit' | 'tabac'
      product_id   INTEGER,
      product_name TEXT,
      old_stock    REAL,
      new_stock    REAL,
      delta        REAL,
      action       TEXT NOT NULL DEFAULT 'modification', -- 'modification' | 'suppression'
      note         TEXT,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Scanned supplier factures/receipts: archived photo + extracted data. When
  // saved from the scanner, the detected articles are added to product stock
  // (see stock_items), and the facture is kept here for the history.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS scanned_factures (
      id           SERIAL PRIMARY KEY,
      type         TEXT,
      fournisseur  TEXT,
      description  TEXT,
      total        NUMERIC(12,2),
      facture_date DATE,
      image_data   TEXT,
      articles     JSONB DEFAULT '[]',
      stock_items  JSONB DEFAULT '[]',
      created_by   INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Mid-shift fuel price changes: an intermediate meter reading per pump at the
  // moment the price changed, so revenue splits old-price vs new-price.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS shift_price_changes (
      id           SERIAL PRIMARY KEY,
      shift_id     INTEGER NOT NULL REFERENCES shifts(id),
      pump_id      INTEGER NOT NULL REFERENCES pumps(id),
      meter_value  REAL NOT NULL,
      price_before REAL NOT NULL,
      price_after  REAL NOT NULL,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Stock de départ par carburant pour le calcul du bénéfice en FIFO : les litres
  // déjà en cuve à l'ancien prix d'achat. À partir de since_date, les ventes
  // consomment d'abord ce stock (ancien prix) puis les livraisons (cuve_livraisons,
  // chacune à son prix d'achat). Les ventes avant since_date gardent l'ancien coût.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS fuel_opening_stock (
      fuel_type_id   INTEGER PRIMARY KEY REFERENCES fuel_types(id),
      liters         REAL NOT NULL DEFAULT 0,
      cost_per_liter REAL NOT NULL DEFAULT 0,
      since_date     DATE NOT NULL DEFAULT CURRENT_DATE,
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Pompiste submissions: simple entries punched in by pump attendants from
  // their phone (compteur, vente crédit, espèces, vente produit). They stay
  // 'pending' until a caissier/patron confirms them into the open poste.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS pompiste_submissions (
      id           SERIAL PRIMARY KEY,
      pompiste_id  INTEGER REFERENCES users(id),
      pompiste_name TEXT,
      kind         TEXT NOT NULL,            -- 'compteur' | 'credit' | 'espece' | 'produit'
      data         JSONB NOT NULL DEFAULT '{}',
      label        TEXT,                     -- human-readable summary for the review screen
      status       TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'confirmed' | 'rejected'
      shift_id     INTEGER REFERENCES shifts(id),
      reviewed_by  INTEGER REFERENCES users(id),
      reviewed_at  TIMESTAMPTZ,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_pompiste_sub_status ON pompiste_submissions(status, created_at DESC);
  `);

  // ── Graissage stock (dépôt → vendeur consignment) ──
  // Stock lives in two places: `depot_qty` (our warehouse) and `held_qty` (what
  // the graissage employee currently holds). We hand him a batch (depot → held),
  // he sells from what he holds (held − 1 per scan, and he owes price×qty), and
  // he settles by paying. Every movement is logged for a full audit trail.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS graissage_products (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      price       REAL NOT NULL DEFAULT 0,   -- prix de vente
      cost        REAL NOT NULL DEFAULT 0,   -- prix d'achat (optionnel, pour le bénéfice)
      unit        TEXT NOT NULL DEFAULT 'unité',
      image_data  TEXT,                      -- photo (base64, miniature)
      depot_qty   REAL NOT NULL DEFAULT 0,   -- en dépôt (chez nous)
      held_qty    REAL NOT NULL DEFAULT 0,   -- chez l'employé
      is_active   INTEGER NOT NULL DEFAULT 1,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS graissage_movements (
      id           SERIAL PRIMARY KEY,
      product_id   INTEGER REFERENCES graissage_products(id),
      type         TEXT NOT NULL,            -- 'reception' | 'handout' | 'sale' | 'return' | 'adjust'
      qty          REAL NOT NULL DEFAULT 0,
      unit_price   REAL,                     -- prix figé au moment de la vente
      amount       REAL,                     -- qty × unit_price (ventes)
      client_uid   TEXT,                     -- idempotence des ventes hors-ligne
      note         TEXT,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS graissage_mv_uid_idx ON graissage_movements(client_uid) WHERE client_uid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS graissage_mv_type_idx ON graissage_movements(type, created_at DESC);
    CREATE TABLE IF NOT EXISTS graissage_payments (
      id           SERIAL PRIMARY KEY,
      amount       REAL NOT NULL,
      note         TEXT,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // Historique complet des pièces vendues : on ne supprime plus une vente annulée,
  // on la marque (cancelled_at) — la ligne reste dans l'historique. `source` dit si
  // la pièce est passée par le QR ('scan') ou a été saisie à la main ('manual').
  await pgPool.query("ALTER TABLE graissage_movements ADD COLUMN IF NOT EXISTS source TEXT");
  await pgPool.query('ALTER TABLE graissage_movements ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ');
  await pgPool.query('ALTER TABLE graissage_movements ADD COLUMN IF NOT EXISTS cancelled_by INTEGER REFERENCES users(id)');
  await pgPool.query("UPDATE graissage_movements SET source='scan' WHERE type='sale' AND source IS NULL");
  await pgPool.query("CREATE INDEX IF NOT EXISTS graissage_mv_sale_idx ON graissage_movements(created_at DESC) WHERE type='sale'");

  // ── Employés + salaires ──
  // Each employee has a monthly salary. When they take money in advance we log
  // an "avance" — the reste à payer for a month = salaire − avances du mois.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS employees (
      id             SERIAL PRIMARY KEY,
      name           TEXT NOT NULL,
      monthly_salary NUMERIC(16,4) NOT NULL DEFAULT 0,
      phone          TEXT,
      notes          TEXT,
      is_active      INTEGER NOT NULL DEFAULT 1,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS employee_advances (
      id           SERIAL PRIMARY KEY,
      employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      amount       NUMERIC(16,4) NOT NULL,
      advance_date DATE NOT NULL DEFAULT CURRENT_DATE,
      note         TEXT,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_emp_adv ON employee_advances(employee_id, advance_date DESC);
  `);

  // ── Prélèvements carburant (gazoil gratuit famille / employés) ──
  // Fuel taken for free (family, staff, patron). Tracked separately — NOT an
  // expense, so it never pollutes the "Dépenses" totals.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS fuel_withdrawals (
      id           SERIAL PRIMARY KEY,
      taker_name   TEXT NOT NULL,
      category     TEXT NOT NULL DEFAULT 'Famille',   -- Famille | Employé | Patron | Autre
      fuel_type_id INTEGER REFERENCES fuel_types(id),
      liters       NUMERIC(16,4) NOT NULL DEFAULT 0,
      amount       NUMERIC(16,4) NOT NULL DEFAULT 0,  -- valeur MAD
      wdate        DATE NOT NULL DEFAULT CURRENT_DATE,
      note         TEXT,
      recorded_by  INTEGER REFERENCES users(id),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fuelwd_date ON fuel_withdrawals(wdate DESC);

    -- Relevés générés pour la comptabilité (Tabac, Café, Service) : on garde le
    -- mois, le montant et le détail ligne à ligne, pour pouvoir les rouvrir et
    -- les réimprimer à l'identique. (Table historiquement nommée releves_tabac.)
    CREATE TABLE IF NOT EXISTS releves_tabac (
      id          SERIAL PRIMARY KEY,
      module      TEXT NOT NULL DEFAULT 'tabac',     -- tabac | cafe | service
      mois        TEXT NOT NULL,                     -- 'YYYY-MM'
      mois_label  TEXT NOT NULL,                     -- 'janvier 2026'
      montant     NUMERIC(16,4) NOT NULL DEFAULT 0,  -- total du relevé
      is_manuel   INTEGER NOT NULL DEFAULT 0,        -- 1 = montant imposé, 0 = ventes réelles
      lignes      JSONB NOT NULL DEFAULT '[]',       -- [{name, total_montant}] (marque, ou date pour café/service)
      recorded_by INTEGER REFERENCES users(id),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_releves_tabac_mois ON releves_tabac(mois DESC, id DESC);
  `);

  // Les relevés Café/Service partagent la table des relevés Tabac : colonne
  // ajoutée après coup pour les bases où elle a déjà été créée sans.
  await pgPool.query("ALTER TABLE releves_tabac ADD COLUMN IF NOT EXISTS module TEXT NOT NULL DEFAULT 'tabac'");

  // Link free-fuel & employee advances to the poste they were taken during, so
  // they reduce that poste's net cash (money/fuel left the drawer that shift).
  await pgPool.query('ALTER TABLE fuel_withdrawals  ADD COLUMN IF NOT EXISTS shift_id INTEGER REFERENCES shifts(id)');
  await pgPool.query('ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS shift_id INTEGER REFERENCES shifts(id)');

  // Snapshot the fuel price into each poste's start reading, so changing the
  // price later never rewrites an old poste's CA. NULL/0 falls back to current.
  await pgPool.query('ALTER TABLE pump_readings ADD COLUMN IF NOT EXISTS price_per_liter REAL');

  // Seed cuves
  const { rows: [{ c: cuvc }] } = await pgPool.query('SELECT COUNT(*) as c FROM cuves');
  if (parseInt(cuvc) === 0) {
    const { rows: fts } = await pgPool.query("SELECT id, name FROM fuel_types WHERE name IN ('Gazoil','Essence')");
    for (const ft of fts) {
      await pgPool.query('INSERT INTO cuves (name,fuel_type_id,capacite_max,niveau_alerte) VALUES ($1,$2,$3,$4)',
        [`Cuve ${ft.name}`, ft.id, 20000, 3000]);
    }
  }

  // ── Bootstrap account (only on a truly empty users table) ──
  // No hard-coded credentials. Set BOOTSTRAP_ADMIN_USER + BOOTSTRAP_ADMIN_PASSWORD
  // (min 12 chars) in the environment to create the first patron account on a fresh DB.
  const { rows: [{ c: uc }] } = await pgPool.query('SELECT COUNT(*) as c FROM users');
  if (parseInt(uc) === 0) {
    const bu = (process.env.BOOTSTRAP_ADMIN_USER || '').trim();
    const bp = process.env.BOOTSTRAP_ADMIN_PASSWORD || '';
    if (bu && bp.length >= 12) {
      const hash = await bcrypt.hash(bp, 12);
      await pgPool.query(
        'INSERT INTO users (full_name,username,password_hash,role) VALUES ($1,$2,$3,$4)',
        ['Administrateur', bu, hash, 'patron']
      );
      console.log(`✅ Compte initial '${bu}' (patron) créé depuis les variables d'environnement.`);
    } else {
      console.warn("⚠️  Aucun utilisateur en base. Définissez BOOTSTRAP_ADMIN_USER et BOOTSTRAP_ADMIN_PASSWORD (≥12 caractères) puis redémarrez pour créer le compte initial.");
    }
  }

  // Tabac seed
  const { rows: [{ c: tc }] } = await pgPool.query('SELECT COUNT(*) as c FROM tabac_products');
  if (parseInt(tc) === 0) {
    const ip = 'INSERT INTO tabac_products (name,prix_achat,prix_vente) VALUES ($1,$2,$3)';
    for (const [n,a,v] of [
      ['Camel',32.90,36.00],['LM Malboro',26.30,30.00],
      ['Zig Zag Orange',3.20,4.00],['Zig Zag Noire',3.90,5.00],
      ['Gauloises Generation FF KS',28.57,30.00],['Marquise',29.90,31.00],
      ['Winston',37.70,40.00],['Malboro',37.05,39.50],
    ]) await pgPool.query(ip, [n,a,v]);
  }

  // Archive : toute ligne supprimée est conservée (après la création de toutes les tables).
  // ── Impôts (page /impots) ──
  // La lecture IA d'un relevé est gardée ligne à ligne ; rien n'est écrit dans Banque.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS tax_settings (
      id         INTEGER PRIMARY KEY,
      data       JSONB NOT NULL DEFAULT '{}',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS tax_achats (
      id            SERIAL PRIMARY KEY,
      entity        TEXT NOT NULL,              -- 'menasta' | 'hassan'
      month         TEXT NOT NULL,              -- 'YYYY-MM' du paiement (droit à déduction)
      doc_date      DATE NOT NULL,
      fournisseur   TEXT,
      ice           TEXT,
      numero        TEXT,
      categorie     TEXT NOT NULL DEFAULT 'Autre',
      ht            NUMERIC(16,4) NOT NULL,
      tva           NUMERIC(16,4) NOT NULL,
      ttc           NUMERIC(16,4) NOT NULL,
      mode_paiement TEXT,
      source        TEXT NOT NULL DEFAULT 'manuel', -- 'manuel' | 'scan'
      verified      BOOLEAN NOT NULL DEFAULT TRUE,
      scan_id       INTEGER UNIQUE,             -- facture reprise du Scanner
      recorded_by   INTEGER REFERENCES users(id),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tax_achats_month ON tax_achats(month);
    CREATE TABLE IF NOT EXISTS tax_releves (
      id          SERIAL PRIMARY KEY,
      entity      TEXT NOT NULL,
      month       TEXT NOT NULL,
      filename    TEXT,
      file_hash   TEXT NOT NULL,
      solde_debut NUMERIC(16,4),
      solde_fin   NUMERIC(16,4),
      lignes      JSONB NOT NULL DEFAULT '[]',
      recorded_by INTEGER REFERENCES users(id),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(entity, file_hash)
    );
    CREATE TABLE IF NOT EXISTS tax_months (
      entity      TEXT NOT NULL,
      month       TEXT NOT NULL,
      credit_prev NUMERIC(16,4),                -- crédit de TVA saisi à la main
      credit_next NUMERIC(16,4),                -- crédit reporté après déclaration
      tva         NUMERIC(16,4),
      provision   NUMERIC(16,4),
      detail      JSONB,                        -- chiffres figés au moment de la déclaration
      declared_at TIMESTAMPTZ,
      PRIMARY KEY (entity, month)
    );
    CREATE TABLE IF NOT EXISTS tax_dues (
      id          SERIAL PRIMARY KEY,
      entity      TEXT NOT NULL,
      month       TEXT NOT NULL,
      label       TEXT NOT NULL,
      amount      NUMERIC(16,4) NOT NULL,
      due_date    DATE,
      paid_at     TIMESTAMPTZ,
      recorded_by INTEGER REFERENCES users(id),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pgPool.query(ARCHIVE_SQL);

  console.log('✅ PostgreSQL prêt');
}

module.exports = { pool, initDB };
