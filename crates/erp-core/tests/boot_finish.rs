//! The start-up steps after migrations: a new company needs its accounts,
//! and recurring invoices fall due while the app is closed.

use std::path::PathBuf;

use erp_core::{boot, ArgonParams, Core, CoreConfig};

const NOW: i64 = 1_800_000_000;

fn open_core() -> Core {
    let mut core = Core::open(CoreConfig {
        db_path: ":memory:".to_string(),
        migrations_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle"),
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
    .expect("open");
    core.set_now(Some(NOW));
    core
}

fn number(core: &Core, sql: &str) -> i64 {
    core.connection()
        .query_row(sql, [], |row| row.get(0))
        .expect("number")
}

#[test]
fn seeds_the_chart_once_and_keeps_renamed_accounts() {
    let mut core = open_core();
    assert_eq!(
        boot::finish(&mut core).expect("first start"),
        Vec::<String>::new()
    );
    let all = "SELECT count(*) FROM chart_of_accounts";
    assert_eq!(number(&core, all), 41);
    assert!(
        number(
            &core,
            "SELECT count(*) FROM chart_of_accounts WHERE type = 'expense'"
        ) > 0
    );

    let conn = core.connection();
    conn.execute_batch(
        "UPDATE chart_of_accounts SET name = 'Travel', is_active = 0 WHERE code = '5600';
         DELETE FROM chart_of_accounts WHERE code = '5960';",
    )
    .expect("edit");
    assert_eq!(
        boot::finish(&mut core).expect("next start"),
        Vec::<String>::new()
    );
    assert_eq!(number(&core, all), 41);
    let kept = "SELECT count(*) FROM chart_of_accounts
                 WHERE code = '5600' AND name = 'Travel' AND is_active = 0";
    assert_eq!(number(&core, kept), 1);
}

#[test]
fn drafts_the_recurring_invoices_that_fell_due() {
    let mut core = open_core();
    core.connection()
        .execute_batch(
            "INSERT INTO customers (id, code, name, default_currency, created_at, updated_at)
             VALUES ('c', 'C1', 'Customer', 'IDR', 1, 1);
             INSERT INTO items (id, sku, name, created_at, updated_at)
             VALUES ('i', 'S1', 'Item', 1, 1);
             INSERT INTO recurring_invoices (id, customer_id, currency_code, lines_json, interval,
               next_run_date, is_active, created_at, updated_at)
             VALUES ('r', 'c', 'IDR', '[{\"itemId\":\"i\",\"qty\":\"1\",\"unitPrice\":\"100\"}]',
               'monthly', '2027-01-10', 1, 1, 1);",
        )
        .expect("template");
    assert_eq!(
        boot::finish(&mut core).expect("start"),
        Vec::<String>::new()
    );
    let drafts = "SELECT count(*) FROM sales_invoices WHERE status = 'draft'";
    assert_eq!(number(&core, drafts), 1);
    assert_eq!(
        boot::finish(&mut core).expect("same day again"),
        Vec::<String>::new()
    );
    assert_eq!(number(&core, drafts), 1);
}
