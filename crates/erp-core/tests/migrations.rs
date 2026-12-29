//! Upgrading a database that already holds a customer's rows: the backfills
//! of migrations 0010 to 0012, every later migration one by one, and the
//! safety copy taken before the first of them runs.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use erp_core::rusqlite::types::Value;
use erp_core::rusqlite::{Connection, OpenFlags};
use erp_core::{boot, db, ArgonParams, Core, CoreConfig};

/// Schema of the first installs: migrations 0000 to 0009.
const OLDEST: usize = 10;

fn drizzle() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle")
}

/// A folder of this test's own, removed when it ends.
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "erp-migrations-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir");
        Self(dir)
    }

    fn join(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn journal() -> serde_json::Value {
    let text = fs::read_to_string(drizzle().join("meta/_journal.json")).expect("journal");
    serde_json::from_str(&text).expect("journal json")
}

fn tags() -> Vec<String> {
    journal()["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .map(|entry| entry["tag"].as_str().expect("tag").to_string())
        .collect()
}

fn migration_sql(index: usize) -> String {
    fs::read_to_string(drizzle().join(format!("{}.sql", tags()[index]))).expect("migration")
}

/// The migrations folder of an app that ships only the first `count` files.
fn first_migrations(dir: &TempDir, count: usize) -> PathBuf {
    let target = dir.join(&format!("drizzle-{count}"));
    fs::create_dir_all(target.join("meta")).expect("meta");
    let mut journal = journal();
    let entries = journal["entries"].as_array_mut().expect("entries");
    entries.truncate(count);
    for entry in entries.iter() {
        let name = format!("{}.sql", entry["tag"].as_str().expect("tag"));
        fs::copy(drizzle().join(&name), target.join(&name)).expect("copy migration");
    }
    fs::write(target.join("meta/_journal.json"), journal.to_string()).expect("journal");
    target
}

/// A database at schema `count`, with the app's own pragmas.
fn database_at(dir: &TempDir, path: &str, count: usize) -> Connection {
    let mut conn = db::open(path).expect("open");
    db::apply_pragmas(&conn).expect("pragmas");
    db::migrate(&mut conn, &first_migrations(dir, count)).expect("first migrations");
    conn
}

fn upgrade(conn: &mut Connection) {
    db::migrate(conn, &drizzle()).expect("upgrade");
}

/// The rows of a small company on the first schema.
const FIRST_ROWS: &str = "
    INSERT INTO currencies (code, name, symbol) VALUES ('IDR','Rupiah','Rp'), ('USD','Dollar','$');
    INSERT INTO users (id, username, password_hash, role) VALUES ('u1','owner','hash','admin');
    INSERT INTO customers (id, code, name, default_currency, created_at, updated_at)
      VALUES ('c1','C-1','Cust','IDR',1700000000,1700000000);
    INSERT INTO suppliers (id, code, name, default_currency) VALUES ('s1','S-1','Sup','IDR');
    INSERT INTO items (id, sku, name, default_cost) VALUES ('it1','SKU1','Item','5000');
    INSERT INTO warehouses (id, code, name, is_default) VALUES ('w1','MAIN','Main',1);
    INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES ('it1','w1','7.0000','5000.0000');
    INSERT INTO stock_movements (id, ts_utc, item_id, warehouse_id, qty_in, unit_cost)
      VALUES ('m1',1700000000,'it1','w1','7.0000','5000');
    INSERT INTO sales_quotes (id, customer_id, currency_code, status, created_at, updated_at)
      VALUES ('sq1','c1','IDR','draft',1700000000,1700000000);
    INSERT INTO sales_orders (id, customer_id, currency_code, status, created_at, updated_at)
      VALUES ('so1','c1','IDR','draft',1700000000,1700000000);
    INSERT INTO sales_invoices (id, customer_id, currency_code, total, status, posted_at_utc, created_at, updated_at)
      VALUES ('i1','c1','IDR','100','posted',1700000500,1700000000,1700000000),
             ('i2','c1','IDR','50','draft',NULL,1700000100,1700000100),
             ('i3','c1','IDR','25','draft',NULL,1735700000,1735700000);
    INSERT INTO sales_invoice_lines (id, sales_invoice_id, item_id, qty, unit_price, line_total, currency_code)
      VALUES ('il1','i1','it1','1','100','100','IDR');
    INSERT INTO purchase_orders (id, supplier_id, currency_code, status, created_at, updated_at)
      VALUES ('po1','s1','IDR','draft',1700000000,1700000000);
    INSERT INTO vendor_bills (id, supplier_id, currency_code, status, created_at, updated_at)
      VALUES ('b1','s1','IDR','draft',1700000200,1700000200);
    INSERT INTO vendor_bill_lines (id, vendor_bill_id, item_id, qty, unit_cost, line_total, currency_code)
      VALUES ('bl1','b1','it1','1','5000','5000','IDR');
    INSERT INTO payments_received (id, customer_id, currency_code, amount, applied_to_invoice_id, paid_at_utc)
      VALUES ('p1','c1','IDR','40','i1',1700000600);
    INSERT INTO chart_of_accounts (id, code, name, type)
      VALUES ('a1','1200','Piutang','asset'), ('a2','4100','Penjualan','revenue');
    INSERT INTO journal_entries (id, ts_utc, memo, ref_type, ref_id)
      VALUES ('j1',1700000500,'Invoice','sales_invoice','i1');
    INSERT INTO journal_entry_lines (id, journal_entry_id, account_id, debit, credit, currency_code)
      VALUES ('jl1','j1','a1','100','0','IDR'), ('jl2','j1','a2','0','100','IDR');
    INSERT INTO settings (key, value, updated_at) VALUES ('company.name','Toko',1);
    INSERT INTO audit_log (id, actor_user_id, entity, entity_id, action, after_json, ts_utc)
      VALUES ('al1','u1','sales_invoice','i1','create','{\"total\":\"100\"}',1700000000),
             ('al2',NULL,'sales_invoice','i1','update',NULL,1700000500);
";

/// More rows in the tables migrations 0010 to 0022 added.
const LATER_ROWS: &str = "
    INSERT INTO sales_order_lines (id, sales_order_id, item_id, qty, unit_price, line_total)
      VALUES ('sol1','so1','it1','2','10','20');
    INSERT INTO sales_quote_lines (id, sales_quote_id, item_id, qty, unit_price, line_total)
      VALUES ('sql1','sq1','it1','2','10','20');
    INSERT INTO purchase_order_lines (id, purchase_order_id, item_id, qty, unit_price, line_total)
      VALUES ('pol1','po1','it1','2','10','20');
    INSERT INTO sales_credit_notes (id, customer_id, invoice_id, currency_code, total)
      VALUES ('cn1','c1','i1','IDR','10');
    INSERT INTO purchase_debit_notes (id, supplier_id, bill_id, currency_code, total)
      VALUES ('dn1','s1','b1','IDR','10');
    INSERT INTO delivery_orders (id, customer_id, sales_order_id, warehouse_id, issued_at_utc)
      VALUES ('do1','c1','so1','w1',1700000000);
    INSERT INTO delivery_order_lines (id, delivery_order_id, item_id, sales_order_line_id, qty)
      VALUES ('dol1','do1','it1','sol1','1');
    INSERT INTO employees (id, code, name) VALUES ('e1','E-1','Budi');
    INSERT INTO projects (id, code, name, customer_id) VALUES ('pr1','PRJ-0001','Situs','c1');
    INSERT INTO project_members (id, project_id, name) VALUES ('pm1','pr1','Andi');
    INSERT INTO project_time (id, project_id, member_id, date, hours) VALUES ('pt1','pr1','pm1',1700000000,'2');
    INSERT INTO audit_log (id, entity, entity_id, action, ts_utc, prev_hash, row_hash)
      VALUES ('al3','project','pr1','create',1700000700,'','aaa'),
             ('al4','project','pr1','update',1700000800,'aaa','bbb');
";

fn number(conn: &Connection, sql: &str) -> i64 {
    conn.query_row(sql, [], |row| row.get(0)).expect(sql)
}

fn text(conn: &Connection, sql: &str) -> Option<String> {
    conn.query_row(sql, [], |row| row.get(0)).expect(sql)
}

fn texts(conn: &Connection, sql: &str) -> Vec<String> {
    let mut statement = conn.prepare(sql).expect(sql);
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .expect(sql);
    rows.map(|row| row.expect("row")).collect()
}

fn refusal(conn: &Connection, sql: &str) -> String {
    conn.execute(sql, [])
        .expect_err("must be refused")
        .to_string()
}

type Table = (Vec<String>, Vec<Vec<Value>>);

/// Every row of every table that holds one, except the migrator's own.
fn contents(conn: &Connection) -> BTreeMap<String, Table> {
    let tables = texts(
        conn,
        "SELECT name FROM sqlite_master WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'",
    );
    let mut out = BTreeMap::new();
    for table in tables {
        let columns = texts(
            conn,
            &format!("SELECT name FROM pragma_table_info('{table}')"),
        );
        let rows = rows_of(conn, &table, &columns);
        if !rows.is_empty() {
            out.insert(table, (columns, rows));
        }
    }
    out
}

fn rows_of(conn: &Connection, table: &str, columns: &[String]) -> Vec<Vec<Value>> {
    let list = columns
        .iter()
        .map(|column| format!("\"{column}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("SELECT {list} FROM \"{table}\" ORDER BY rowid");
    let mut statement = conn.prepare(&sql).expect(&sql);
    let rows = statement
        .query_map([], |row| (0..columns.len()).map(|i| row.get(i)).collect())
        .expect(&sql);
    rows.map(|row| row.expect("row")).collect()
}

fn assert_sound(conn: &Connection, at: &str) {
    assert_eq!(
        text(conn, "PRAGMA integrity_check").as_deref(),
        Some("ok"),
        "{at}"
    );
    let broken = number(conn, "SELECT COUNT(*) FROM pragma_foreign_key_check");
    assert_eq!(broken, 0, "broken references after {at}");
}

#[test]
fn migration_0010_numbers_the_existing_documents_per_year() {
    let dir = TempDir::new();
    let mut conn = database_at(&dir, ":memory:", OLDEST);
    conn.execute_batch(FIRST_ROWS).expect("rows");
    upgrade(&mut conn);

    assert_eq!(
        texts(
            &conn,
            "SELECT document_number FROM sales_invoices ORDER BY id"
        ),
        ["CDW/INV-001/2023", "CDW/INV-002/2023", "CDW/INV-001/2025"]
    );
    for (table, expected) in [
        ("sales_quotes", "CDW/SQ-001/2023"),
        ("sales_orders", "CDW/SO-001/2023"),
        ("purchase_orders", "CDW/PO-001/2023"),
        ("vendor_bills", "CDW/BILL-001/2023"),
    ] {
        assert_eq!(
            texts(&conn, &format!("SELECT document_number FROM {table}")),
            [expected]
        );
    }
    assert_eq!(number(&conn, "SELECT COUNT(*) FROM customers"), 1);
    assert_sound(&conn, "0010");
}

#[test]
fn codes_of_deleted_rows_are_free_again_and_the_audit_log_is_append_only() {
    let dir = TempDir::new();
    let mut conn = database_at(&dir, ":memory:", OLDEST);
    conn.execute_batch(FIRST_ROWS).expect("rows");
    // Before 0010 a deleted customer kept its code for ever.
    conn.execute("UPDATE customers SET deleted_at = 1700000000", [])
        .expect("delete");
    let again =
        "INSERT INTO customers (id, code, name, default_currency) VALUES ('c2','C-1','B','IDR')";
    assert!(refusal(&conn, again).contains("UNIQUE"));
    upgrade(&mut conn);
    conn.execute(again, []).expect("the code is free");
    let third =
        "INSERT INTO customers (id, code, name, default_currency) VALUES ('c3','C-1','C','IDR')";
    assert!(refusal(&conn, third).contains("UNIQUE"));

    // Also for the rows written before the triggers existed.
    assert!(refusal(&conn, "DELETE FROM audit_log WHERE id = 'al1'").contains("append-only"));
    assert!(refusal(&conn, "UPDATE audit_log SET entity = 'z'").contains("append-only"));
    assert_eq!(number(&conn, "SELECT COUNT(*) FROM audit_log"), 2);
}

#[test]
fn migration_0011_dates_the_existing_documents() {
    let dir = TempDir::new();
    let mut conn = database_at(&dir, ":memory:", 11);
    conn.execute_batch(FIRST_ROWS).expect("rows");
    upgrade(&mut conn);

    // A posted document takes its posting date, a draft the day it was made.
    assert_eq!(
        texts(
            &conn,
            "SELECT id || ' ' || issued_at_utc FROM sales_invoices ORDER BY id"
        ),
        ["i1 1700000500", "i2 1700000100", "i3 1735700000"]
    );
    assert_eq!(
        number(&conn, "SELECT issued_at_utc FROM vendor_bills"),
        1700000200
    );
    assert_eq!(
        text(&conn, "SELECT sell_price FROM items").as_deref(),
        Some("0")
    );
    assert_eq!(text(&conn, "SELECT min_qty FROM items"), None);
    assert_eq!(
        number(
            &conn,
            "SELECT COUNT(*) FROM customers WHERE payment_terms_days IS NULL"
        ),
        1
    );
    assert_eq!(number(&conn, "SELECT is_active FROM users"), 1);

    let note = "INSERT INTO sales_credit_notes (id, customer_id, currency_code, status)
                VALUES ('x','c1','IDR','bogus')";
    assert!(refusal(&conn, note).contains("CHECK"));
    let recurring =
        "INSERT INTO recurring_invoices (id, customer_id, currency_code, interval, next_run_date)
         VALUES ('r','c1','IDR','daily','2026-01-01')";
    assert!(refusal(&conn, recurring).contains("CHECK"));
}

#[test]
fn migration_0012_makes_quotes_and_orders_restorable() {
    let dir = TempDir::new();
    let mut conn = database_at(&dir, ":memory:", 12);
    conn.execute_batch(FIRST_ROWS).expect("rows");
    upgrade(&mut conn);

    for (table, id) in [("sales_quotes", "sq1"), ("sales_orders", "so1")] {
        let live = format!("SELECT id FROM {table} WHERE deleted_at IS NULL");
        assert_eq!(texts(&conn, &live), [id]);
        conn.execute(&format!("UPDATE {table} SET deleted_at = 1700000999"), [])
            .expect("soft delete");
        assert_eq!(texts(&conn, &live), Vec::<String>::new());
        let index = format!(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = '{table}_deleted_at_idx'"
        );
        assert_eq!(number(&conn, &index), 1);
    }
}

#[test]
fn migration_0031_marks_old_orders_and_links_receipt_bills() {
    let dir = TempDir::new();
    let mut conn = database_at(&dir, ":memory:", 31);
    conn.execute_batch(FIRST_ROWS).expect("rows");
    // in: 10 x 16,650 with the tax inside. ex: the same prices, tax on top.
    // free: no tax. half: only 4 of 10 received and billed.
    conn.execute_batch(
        "INSERT INTO purchase_orders (id, supplier_id, currency_code, subtotal, tax_amount, total, status)
           VALUES ('in','s1','IDR','150000.0000','16500.0000','166500.0000','confirmed'),
                  ('ex','s1','IDR','166500.0000','18315.0000','184815.0000','confirmed'),
                  ('free','s1','IDR','166500.0000','0.0000','166500.0000','confirmed'),
                  ('half','s1','IDR','166500.0000','0.0000','166500.0000','confirmed');
         INSERT INTO purchase_order_lines (id, purchase_order_id, item_id, qty, unit_price, tax_rate, line_total)
           VALUES ('l-in','in','it1','10.0000','16650.0000','11','166500.0000'),
                  ('l-ex','ex','it1','10.0000','16650.0000','11','184815.0000'),
                  ('l-free','free','it1','10.0000','16650.0000','0','166500.0000'),
                  ('l-half','half','it1','10.0000','16650.0000','0','166500.0000');
         INSERT INTO vendor_bills (id, supplier_id, currency_code, total, status, goods_receipt_id)
           VALUES ('b-in','s1','IDR','184815.0000','posted','g-in'),
                  ('b-half','s1','IDR','66600.0000','draft','g-half');
         INSERT INTO goods_receipts (id, supplier_id, purchase_order_id, warehouse_id, status, issued_at_utc, bill_id)
           VALUES ('g-in','s1','in','w1','billed',1700000000,'b-in'),
                  ('g-ex','s1','ex','w1','received',1700000000,NULL),
                  ('g-half','s1','half','w1','billed',1700000000,'b-half');
         INSERT INTO goods_receipt_lines (id, goods_receipt_id, item_id, purchase_order_line_id, qty)
           VALUES ('gl-in','g-in','it1','l-in','10.0000'),
                  ('gl-ex','g-ex','it1','l-ex','10.0000'),
                  ('gl-half','g-half','it1','l-half','4.0000');",
    )
    .expect("orders");
    // The sales side: 'all' is delivered and invoiced, 'svc' too but its
    // service is on no invoice yet.
    conn.execute_batch(
        "INSERT INTO items (id, sku, name, default_cost, item_type) VALUES ('sv','SV','Pasang','0','service');
         INSERT INTO sales_orders (id, customer_id, currency_code, total, status)
           VALUES ('all','c1','IDR','20','confirmed'), ('svc','c1','IDR','30','confirmed');
         INSERT INTO sales_order_lines (id, sales_order_id, item_id, qty, unit_price, line_total)
           VALUES ('s-all','all','it1','2.0000','10','20'), ('s-svc','svc','it1','2.0000','10','20'),
                  ('s-fee','svc','sv','1.0000','10','10');
         INSERT INTO sales_invoices (id, customer_id, currency_code, total, status, delivery_order_id)
           VALUES ('i-all','c1','IDR','20','posted','d-all'), ('i-svc','c1','IDR','20','posted','d-svc');
         INSERT INTO delivery_orders (id, customer_id, sales_order_id, warehouse_id, status, issued_at_utc, invoice_id)
           VALUES ('d-all','c1','all','w1','invoiced',1700000000,'i-all'),
                  ('d-svc','c1','svc','w1','invoiced',1700000000,'i-svc');
         INSERT INTO delivery_order_lines (id, delivery_order_id, item_id, sales_order_line_id, qty)
           VALUES ('dl-all','d-all','it1','s-all','2.0000'), ('dl-svc','d-svc','it1','s-svc','2.0000');",
    )
    .expect("sales orders");
    upgrade(&mut conn);
    assert_eq!(
        texts(
            &conn,
            "SELECT id || ' ' || status || ' ' || total FROM sales_orders WHERE id <> 'so1' ORDER BY id"
        ),
        ["all invoiced 20", "svc confirmed 30"]
    );
    assert_eq!(
        texts(
            &conn,
            "SELECT id || ' ' || sales_order_id FROM sales_invoices
             WHERE sales_order_id IS NOT NULL ORDER BY id"
        ),
        ["i-all all", "i-svc svc"]
    );

    assert_eq!(
        texts(
            &conn,
            "SELECT id || ' ' || prices_include_tax || ' ' || status || ' ' || total
             FROM purchase_orders WHERE id <> 'po1' ORDER BY id"
        ),
        [
            "ex 0 confirmed 184815.0000",
            "free 0 confirmed 166500.0000",
            "half 0 confirmed 166500.0000",
            "in 1 billed 166500.0000",
        ]
    );
    assert_eq!(
        texts(
            &conn,
            "SELECT id || ' ' || coalesce(purchase_order_id, '-') || ' ' || total
             FROM vendor_bills WHERE id <> 'b1' ORDER BY id"
        ),
        ["b-half half 66600.0000", "b-in in 184815.0000"]
    );
}

#[test]
fn migrations_never_rebuild_a_table_except_the_audit_log() {
    for index in OLDEST..tags().len() {
        // Comments may talk about a rebuild; only statements count.
        let sql: String = migration_sql(index)
            .lines()
            .filter(|line| !line.trim_start().starts_with("--"))
            .collect::<Vec<_>>()
            .join("\n")
            .to_uppercase();
        let drops = sql.matches("DROP TABLE").count();
        let expected = usize::from(index == 24);
        assert_eq!(drops, expected, "{}", tags()[index]);
        assert_eq!(sql.contains("DROP TABLE `AUDIT_LOG`"), index == 24);
        assert!(!sql.contains("DROP COLUMN"), "{}", tags()[index]);
        assert!(!sql.contains("PRAGMA"), "{}", tags()[index]);
        assert!(!sql.contains("DELETE FROM"), "{}", tags()[index]);
    }
}

#[test]
fn every_later_migration_keeps_every_existing_row() {
    let dir = TempDir::new();
    let mut conn = database_at(&dir, ":memory:", OLDEST);
    conn.execute_batch(FIRST_ROWS).expect("first rows");
    // Every action the old audit log allowed must fit the rebuilt one.
    for action in [
        "create",
        "update",
        "delete",
        "restore",
        "login",
        "logout",
        "license_activate",
        "license_deactivate",
        "backup",
        "restore_db",
    ] {
        conn.execute(
            "INSERT INTO audit_log (id, entity, entity_id, action, ts_utc) VALUES (?1, 'e', '1', ?1, 1)",
            [action],
        )
        .expect(action);
    }
    let tags = tags();
    for (index, tag) in tags.iter().enumerate().skip(OLDEST) {
        if index == 23 {
            conn.execute_batch(LATER_ROWS).expect("later rows");
        }
        let mut before = contents(&conn);
        assert!(before.len() >= 19, "the fixture fills the tables");
        db::migrate(&mut conn, &first_migrations(&dir, index + 1)).expect(tag);
        if index == 23 {
            // The one value a migration corrects: the rupiah has no decimals.
            let (columns, rows) = before.get_mut("currencies").expect("currencies");
            let at = columns
                .iter()
                .position(|column| column == "decimal_places")
                .expect("decimal_places");
            assert_eq!(rows[0][0], Value::Text("IDR".to_string()));
            rows[0][at] = Value::Integer(0);
        }
        for (table, (columns, rows)) in &before {
            assert_eq!(&rows_of(&conn, table, columns), rows, "{table} after {tag}");
        }
        assert_sound(&conn, tag);
    }
    assert_eq!(
        number(&conn, "SELECT COUNT(*) FROM __drizzle_migrations"),
        tags.len() as i64
    );
    // The rebuilt audit log kept its order, its hash chain and its triggers.
    let ids = texts(&conn, "SELECT id FROM audit_log ORDER BY rowid");
    assert_eq!(ids.len(), 14);
    assert_eq!(
        (&ids[..2], &ids[12..]),
        (
            &["al1".to_string(), "al2".to_string()][..],
            &["al3".to_string(), "al4".to_string()][..]
        )
    );
    assert!(refusal(&conn, "DELETE FROM audit_log").contains("append-only"));

    // Going up one version at a time ends where one big step does.
    let mut direct = database_at(&dir, ":memory:", OLDEST);
    upgrade(&mut direct);
    let schema =
        "SELECT type || ' ' || name || ' ' || coalesce(sql, '') FROM sqlite_master ORDER BY 1";
    assert_eq!(texts(&conn, schema), texts(&direct, schema));
}

#[test]
fn a_failing_migration_changes_nothing() {
    let dir = TempDir::new();
    let mut conn = database_at(&dir, ":memory:", OLDEST);
    conn.execute_batch(FIRST_ROWS).expect("rows");
    let broken = first_migrations(&dir, OLDEST + 2);
    let last = broken.join(format!("{}.sql", tags()[OLDEST + 1]));
    let sql = fs::read_to_string(&last).expect("sql");
    fs::write(
        &last,
        format!("{sql}\n--> statement-breakpoint\nINSERT INTO no_such_table VALUES (1);"),
    )
    .expect("break it");

    let before = contents(&conn);
    assert!(db::migrate(&mut conn, &broken).is_err());
    assert_eq!(contents(&conn), before);
    assert_eq!(
        number(&conn, "SELECT COUNT(*) FROM __drizzle_migrations"),
        OLDEST as i64
    );
    // The repaired version then upgrades the same file.
    upgrade(&mut conn);
    assert_eq!(
        text(
            &conn,
            "SELECT document_number FROM sales_invoices WHERE id = 'i1'"
        )
        .as_deref(),
        Some("CDW/INV-001/2023")
    );
}

fn open_core(db_path: &Path) -> Core {
    Core::open(CoreConfig {
        db_path: db_path.to_string_lossy().into_owned(),
        migrations_dir: drizzle(),
        pepper: "p".repeat(64),
        argon: ArgonParams {
            memory_cost: 1024,
            time_cost: 2,
            parallelism: 1,
        },
        app_version: "0.0.0-test".to_string(),
        system_language: String::new(),
        backups_dir: None,
        suppress_welcome: true,
    })
    .expect("open")
}

/// The safety copies made so far, without SQLite's own side files.
fn copies(data_dir: &Path) -> Vec<String> {
    fs::read_dir(data_dir.join("backups"))
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| name.ends_with(".db"))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn a_start_with_pending_migrations_copies_the_old_database_first() {
    let dir = TempDir::new();
    let data_dir = dir.join("data");
    let db_path = data_dir.join("erp.db");
    fs::create_dir_all(&data_dir).expect("data dir");

    // An old install that did not close cleanly: its rows are still in the WAL.
    let old_path = dir.join("old.db");
    let old = database_at(&dir, &old_path.to_string_lossy(), OLDEST);
    old.pragma_update(None, "wal_autocheckpoint", 0)
        .expect("no checkpoint");
    old.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
        .expect("schema in the main file");
    old.execute_batch(FIRST_ROWS).expect("rows");
    let expected = contents(&old);
    for suffix in ["", "-wal"] {
        fs::copy(
            dir.join(&format!("old.db{suffix}")),
            data_dir.join(format!("erp.db{suffix}")),
        )
        .expect("copy");
    }
    drop(old);
    assert!(
        fs::metadata(data_dir.join("erp.db-wal"))
            .expect("wal")
            .len()
            > 0
    );

    let report = boot::prepare(&data_dir, &db_path, &drizzle()).expect("prepare");
    assert!(report.restore.is_none());
    let copy = report.pre_migrate_copy.expect("a safety copy");
    assert_eq!(copy.parent(), Some(data_dir.join("backups").as_path()));
    let name = copy
        .file_name()
        .expect("name")
        .to_string_lossy()
        .into_owned();
    assert!(name.starts_with("pre-migrate-") && name.ends_with(".db"));

    // Then the database itself is upgraded, with its rows.
    let core = open_core(&db_path);
    assert_eq!(
        number(
            core.connection(),
            "SELECT COUNT(*) FROM __drizzle_migrations"
        ),
        tags().len() as i64
    );
    assert_eq!(
        text(
            core.connection(),
            "SELECT document_number FROM sales_invoices WHERE id = 'i1'"
        )
        .as_deref(),
        Some("CDW/INV-001/2023")
    );
    drop(core);

    // The copy is the database as it was: same rows, old schema.
    let kept = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY).expect("copy");
    assert_eq!(contents(&kept), expected);
    assert_eq!(
        number(&kept, "SELECT COUNT(*) FROM __drizzle_migrations"),
        OLDEST as i64
    );
    drop(kept);

    // Up to date now: the next start copies nothing.
    let next = boot::prepare(&data_dir, &db_path, &drizzle()).expect("next start");
    assert!(next.pre_migrate_copy.is_none());
    assert_eq!(copies(&data_dir), [name]);
}

#[test]
fn a_new_install_has_nothing_to_copy() {
    let dir = TempDir::new();
    let db_path = dir.join("erp.db");
    let report = boot::prepare(&dir.0, &db_path, &drizzle()).expect("prepare");
    assert!(report.pre_migrate_copy.is_none());
    assert!(!db_path.exists());
    assert_eq!(copies(&dir.0), Vec::<String>::new());
}
