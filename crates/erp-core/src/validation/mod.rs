//! Per-module request validation for the channels wired by the remaining plan.
//!
//! `crate::validate::validate` calls this for a channel that has no
//! hand-written row, routing it by prefix to the module that owns it.

use serde_json::{Map, Value};

mod assets;
mod attachments;
mod audit;
mod budget;
mod commission;
mod companies;
mod construction;
mod crm;
mod delivery;
mod einvoice;
mod expenses;
mod files;
mod hr;
mod import;
mod inventory;
mod mail;
mod manufacturing;
mod payroll;
mod pos;
mod pricing;
mod projects;
mod purchase_requests;
mod purchasing;
mod receipts;
mod recurring;
mod reports;
mod sales;
mod services;
mod stock;
mod trash;

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel
        .split_once(':')
        .map_or(channel, |(prefix, _)| prefix)
    {
        "assets" => assets::validate(channel, object),
        "attachments" => attachments::validate(channel, object),
        "audit" => audit::validate(channel, object),
        "budget" => budget::validate(channel, object),
        "commission" => commission::validate(channel, object),
        "companies" => companies::validate(channel, object),
        "construction" => construction::validate(channel, object),
        "crm" => crm::validate(channel, object),
        "delivery" => delivery::validate(channel, object),
        "einvoice" => einvoice::validate(channel, object),
        "files" => files::validate(channel, object),
        "expenses" => expenses::validate(channel, object),
        "attendance" | "hr" | "leave" => hr::validate(channel, object),
        "import" => import::validate(channel, object),
        "inventory" => inventory::validate(channel, object),
        "mail" => mail::validate(channel, object),
        "boms" | "production" | "workOrders" => manufacturing::validate(channel, object),
        "payroll" => payroll::validate(channel, object),
        "pos" => pos::validate(channel, object),
        "pricing" => pricing::validate(channel, object),
        "projects" => projects::validate(channel, object),
        "purchaseRequests" => purchase_requests::validate(channel, object),
        "purchasing" => purchasing::validate(channel, object),
        "receipts" => receipts::validate(channel, object),
        "recurring" => recurring::validate(channel, object),
        "reports" => reports::validate(channel, object),
        "sales" => sales::validate(channel, object),
        "services" => services::validate(channel, object),
        "landedCosts" | "lots" | "reorder" => stock::validate(channel, object),
        "trash" => trash::validate(channel, object),
        _ => Ok(()),
    }
}
