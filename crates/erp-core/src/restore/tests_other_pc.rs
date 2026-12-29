//! Restoring on a PC whose password secret is not the one the backup's
//! passwords were made with.

use super::tests::{make_snapshot, migrations, Folder};
use super::*;
use crate::backup::job::View;
use crate::offsite;
use crate::snapshot::{Contents, MissingCompany};
use crate::{boot, ArgonParams, CoreConfig, Sender};

const PASSWORD: &str = "recovery-word";
const NOW: i64 = 1_800_000_000;

/// One PC: a data folder and the app on it.
struct Pc {
    // Closed before the folder is removed.
    core: Option<Core>,
    folder: Folder,
}

impl Pc {
    fn new(pepper: &str) -> Self {
        let folder = Folder::new();
        pepper::write_install_pepper(&folder.0, pepper).expect("pepper");
        let mut pc = Self { core: None, folder };
        pc.start();
        pc
    }

    /// Start the app the way main.rs does: `prepare`, then the secret.
    fn start(&mut self) -> boot::BootReport {
        self.core = None;
        let report = self.folder.start().expect("prepare");
        let pepper = pepper::load_or_create_install_pepper(&self.folder.0).expect("secret");
        let mut core = Core::open(CoreConfig {
            db_path: self.folder.db().to_string_lossy().into_owned(),
            migrations_dir: migrations(),
            pepper,
            argon: ArgonParams {
                memory_cost: 1024,
                time_cost: 2,
                parallelism: 1,
            },
            app_version: "0.0.0-test".to_string(),
            system_language: String::new(),
            backups_dir: Some(self.folder.0.join("backups")),
            suppress_welcome: true,
        })
        .expect("open");
        core.set_now(Some(NOW));
        boot::finish(&mut core).expect("finish");
        core.attach_data_dir(self.folder.0.clone()).expect("attach");
        self.core = Some(core);
        report
    }

    fn core(&mut self) -> &mut Core {
        self.core.as_mut().expect("running")
    }

    fn call(&mut self, channel: &str, payload: Value) -> Value {
        let sender = Sender {
            id: 1,
            trusted: true,
            subframe: false,
        };
        self.core().invoke(&sender, channel, payload)
    }

    fn must(&mut self, channel: &str, payload: Value) -> Value {
        let answer = self.call(channel, payload);
        assert_eq!(answer["ok"], json!(true), "{channel}: {answer}");
        answer
    }

    fn can_sign_in(&mut self, username: &str, password: &str) -> bool {
        self.core()
            .conn
            .execute("DELETE FROM login_attempts", [])
            .expect("no throttle");
        let user = json!({ "username": username, "password": password });
        self.call("auth:login", user)["ok"] == json!(true)
    }

    fn add_user(&mut self, username: &str, password: &str, role: &str) -> String {
        let id = self
            .core()
            .seed_user(username, password, role)
            .expect("user");
        ensure_members(self.core());
        id
    }

    fn customers(&mut self) -> Vec<String> {
        let answer = self.must("masters:listCustomers", json!({}));
        let listed = answer["customers"].as_array().expect("customers");
        listed
            .iter()
            .map(|customer| customer["name"].as_str().expect("name").to_string())
            .collect()
    }

    /// The backup every version before this one made: without the secret.
    fn old_backup(&mut self) -> PathBuf {
        let core = self.core();
        let made = make_snapshot(
            Contents {
                home: View::of(core.home_conn()).expect("view"),
                companies: core
                    .opened_company(2)
                    .map(|conn| {
                        let company = MissingCompany {
                            id: 2,
                            name: String::new(),
                        };
                        (company, View::of(conn).expect("view"))
                    })
                    .into_iter()
                    .collect(),
                missing: Vec::new(),
                pepper: String::new(),
            },
            &core.backup_dirs().expect("folders").1,
            NOW,
            "manual",
        );
        PathBuf::from(made.path)
    }

    fn new_backup(&mut self) -> PathBuf {
        PathBuf::from(
            self.core()
                .begin_backup(Purpose::Manual, None)
                .and_then(|backup| backup.run().result())
                .expect("snapshot")
                .path,
        )
    }

    /// Carry a backup here as a `.erpbak`, ask for it as `actor`, and restart.
    fn restore(&mut self, zip: &Path, actor: &str) -> boot::BootReport {
        let salt = [7_u8; 16];
        let key = offsite::derive_key(PASSWORD, &salt).expect("key");
        let plain = fs::read(zip).expect("zip");
        let sealed =
            offsite::encrypt_backup(&plain, &key, &salt, "2027-01-15T08:00:00.000Z", "erp.zip")
                .expect("erpbak");
        let file = self.folder.0.join("picked.erpbak");
        fs::write(&file, sealed).expect("file");
        let core = self.core();
        let backups = core.backup_dirs().expect("folders").1;
        let name = offsite::import_backup(&file, PASSWORD, &backups, NOW)
            .unwrap_or_else(|error| panic!("{}", error.message));
        request_by_name(core, &name, Some(actor)).expect("request");
        let report = self.start();
        assert_eq!(report.restore, Some(Ok(())));
        report
    }
}

fn ensure_members(core: &Core) {
    crate::company_db::ensure_home_company(&core.conn, NOW).expect("members");
}

/// The PC that broke: two companies, an administrator and a cashier.
fn first_pc() -> Pc {
    let mut pc = Pc::new("pepper-of-the-first-pc");
    pc.add_user("root", "first-root-pass-1", "admin");
    pc.add_user("staff", "first-staff-pass-1", "user");
    assert!(pc.can_sign_in("root", "first-root-pass-1"));
    pc.must("masters:saveCustomer", json!({ "name": "Main customer" }));
    pc.must(
        "companies:create",
        json!({
            "name": "Beta", "country": "US", "baseCurrency": "USD",
            "timezone": "America/New_York", "fiscalYearStartMonth": 1,
        }),
    );
    pc.must("companies:switch", json!({ "companyId": 2 }));
    pc.must("masters:saveCustomer", json!({ "name": "Beta customer" }));
    pc.must("companies:switch", json!({ "companyId": 1 }));
    pc
}

fn assert_both_companies_open(pc: &mut Pc) {
    pc.must("companies:switch", json!({ "companyId": 1 }));
    assert_eq!(pc.customers(), ["Main customer"]);
    pc.must("companies:switch", json!({ "companyId": 2 }));
    assert_eq!(pc.customers(), ["Beta customer"]);
    pc.must("companies:switch", json!({ "companyId": 1 }));
}

#[test]
fn a_new_backup_brings_every_password_along() {
    let mut first = first_pc();
    let backup = first.new_backup();
    let mut second = Pc::new("pepper-of-the-second-pc");
    let boss = second.add_user("boss", "second-boss-pass-1", "admin");
    let report = second.restore(&backup, &boss);
    assert_eq!(report.sign_in_as, None);

    assert!(second.can_sign_in("staff", "first-staff-pass-1"));
    assert!(!second.can_sign_in("boss", "second-boss-pass-1"));
    assert!(second.can_sign_in("root", "first-root-pass-1"));
    assert_both_companies_open(&mut second);

    // Nothing that is sent to support holds the secret.
    fs::create_dir_all(second.folder.0.join("logs")).expect("logs");
    fs::write(second.folder.0.join("logs/main.log"), "started").expect("log");
    let bundle = second.must("support:generateBundle", json!({}));
    let mut archive =
        zip::ZipArchive::new(File::open(bundle["path"].as_str().expect("path")).expect("zip"))
            .expect("bundle");
    for index in 0..archive.len() {
        let mut text = String::new();
        io::Read::read_to_string(&mut archive.by_index(index).expect("entry"), &mut text)
            .expect("text");
        assert!(!text.contains("pepper"), "{text}");
    }
}

#[test]
fn an_old_backup_carries_the_administrator_who_restores_it() {
    let mut first = first_pc();
    let root = json!({ "username": "root", "password": "first-root-pass-1" });
    first.must("auth:login", root);
    let code = first.must(
        "auth:createRecoveryCode",
        json!({ "password": "first-root-pass-1" }),
    );
    let backup = first.old_backup();

    let mut second = Pc::new("pepper-of-the-second-pc");
    let boss = second.add_user("boss", "second-boss-pass-1", "admin");
    let report = second.restore(&backup, &boss);
    assert_eq!(report.sign_in_as.as_deref(), Some("boss"));
    let told = read_last_result(&second.folder.0);
    assert_eq!(told["signInAs"], json!("boss"));

    let count = |pc: &mut Pc, sql: &str| -> i64 {
        pc.core()
            .conn
            .query_row(sql, [], |row| row.get(0))
            .expect("count")
    };
    assert_eq!(
        count(
            &mut second,
            "SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL"
        ),
        0
    );
    assert_eq!(
        count(
            &mut second,
            "SELECT COUNT(*) FROM audit_log WHERE entity = 'users' AND action = 'create'
              AND after_json LIKE '%carriedOverByRestore%'"
        ),
        1
    );

    // This is the problem: the passwords of the other PC say nothing here.
    assert!(!second.can_sign_in("root", "first-root-pass-1"));
    assert!(!second.can_sign_in("staff", "first-staff-pass-1"));
    assert!(second.can_sign_in("boss", "second-boss-pass-1"));
    assert_both_companies_open(&mut second);

    // Settings > Users gives the others a new password, root of company 2 too.
    let people = second.must("users:list", json!({}));
    for (username, password) in [("root", "root-again-1"), ("staff", "staff-again-1")] {
        let id = people["users"]
            .as_array()
            .expect("users")
            .iter()
            .find(|user| user["username"] == json!(username))
            .expect("listed")["id"]
            .clone();
        if username == "staff" {
            second.must(
                "users:resetPassword",
                json!({ "id": id, "newPassword": password }),
            );
            assert!(second.can_sign_in(username, password));
            continue;
        }
        // Root still holds the recovery code of the other PC.
        second.must(
            "auth:resetWithRecoveryCode",
            json!({ "username": "root", "code": code["code"], "newPassword": password }),
        );
        assert!(second.can_sign_in(username, password));
        assert!(second.can_sign_in("boss", "second-boss-pass-1"));
    }
}

#[test]
fn an_old_backup_with_the_same_username_gets_the_present_password() {
    let mut first = first_pc();
    let backup = first.old_backup();
    let mut second = Pc::new("pepper-of-the-second-pc");
    let root = second.add_user("root", "second-root-pass-1", "admin");
    let report = second.restore(&backup, &root);
    assert_eq!(report.sign_in_as.as_deref(), Some("root"));
    assert!(!second.can_sign_in("root", "first-root-pass-1"));
    assert!(second.can_sign_in("root", "second-root-pass-1"));
    assert_both_companies_open(&mut second);

    // Now both PCs know root by the same id, but not by the same password.
    let same_id: String = second
        .core()
        .conn
        .query_row("SELECT id FROM users WHERE username = 'root'", [], |row| {
            row.get(0)
        })
        .expect("root");
    let report = second.restore(&backup, &same_id);
    assert_eq!(report.sign_in_as.as_deref(), Some("root"));
    assert!(second.can_sign_in("root", "second-root-pass-1"));
}

#[test]
fn an_old_backup_of_this_pc_changes_no_account() {
    let mut pc = first_pc();
    let backup = pc.old_backup();
    let root: String = pc
        .core()
        .conn
        .query_row("SELECT id FROM users WHERE username = 'root'", [], |row| {
            row.get(0)
        })
        .expect("root");
    pc.must(
        "users:resetPassword",
        json!({ "id": root, "newPassword": "changed-since-1" }),
    );
    let report = pc.restore(&backup, &root);
    assert_eq!(report.sign_in_as, None);
    assert!(pc.can_sign_in("root", "first-root-pass-1"));
    assert!(pc.can_sign_in("staff", "first-staff-pass-1"));
}
