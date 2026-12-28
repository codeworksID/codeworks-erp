//! `projects:*` channel handlers (TODO 16).
//!
//! The shared service (summary, billing, tasks, costs) lives in
//! [`service`]; the construction and services add-ons live in their own
//! modules and call these helpers.

pub(crate) mod service;

use service::{
    add_expense, bill_milestone, bill_progress, create_project, delete_task, get_project,
    issue_material, link_document, list_projects, record_project_withholding, release_retention,
    save_task, unlink_document, update_project, PResult,
};

use serde_json::Value;

use crate::dispatch::Core;
use crate::guard;

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let conn = &core.conn;
    match channel {
        "projects:list" => finish(list_projects(conn, payload, now)),
        "projects:get" => finish(get_project(conn, payload, now)),
        "projects:create" => finish(create_project(conn, now, ctx_actor, payload)),
        "projects:update" => finish(update_project(conn, now, ctx_actor, payload)),
        "projects:linkDocument" => finish(link_document(conn, now, payload)),
        "projects:unlinkDocument" => finish(unlink_document(conn, payload)),
        "projects:billProgress" => finish(bill_progress(conn, now, ctx_actor, payload)),
        "projects:releaseRetention" => finish(release_retention(conn, now, ctx_actor, payload)),
        "projects:saveTask" => finish(save_task(conn, now, payload)),
        "projects:deleteTask" => finish(delete_task(conn, payload)),
        "projects:billMilestone" => finish(bill_milestone(conn, now, ctx_actor, payload)),
        "projects:addExpense" => finish(add_expense(conn, now, ctx_actor, payload)),
        "projects:issueMaterial" => finish(issue_material(conn, now, ctx_actor, payload)),
        "projects:voidCost" => finish(service::void_cost(conn, now, ctx_actor, payload)),
        "projects:recordWithholding" => {
            finish(record_project_withholding(conn, now, ctx_actor, payload))
        }
        _ => guard::handler_not_implemented(channel),
    }
}

fn finish(result: PResult<Value>) -> Value {
    match result {
        Ok(value) => value,
        Err(error) => error.envelope(),
    }
}
