//! Request validation for the `attachments:*` channels.

use serde_json::{Map, Value};

use crate::validate::{require_string, require_string_len};

/// Entities a file may be attached to (`ATTACHMENT_ENTITIES`).
pub(crate) const ATTACHMENT_ENTITIES: [&str; 16] = [
    "sales_quote",
    "sales_order",
    "sales_invoice",
    "sales_credit_note",
    "payment_received",
    "purchase_order",
    "vendor_bill",
    "purchase_debit_note",
    "payment_made",
    "journal_entry",
    "stock_adjustment",
    "stock_transfer",
    "customer",
    "supplier",
    "item",
    "expense_claim",
];

fn require_entity(object: &Map<String, Value>) -> Result<(), String> {
    let entity = require_string(object, "entity")?;
    if ATTACHMENT_ENTITIES.contains(&entity.as_str()) {
        Ok(())
    } else {
        Err("entity: invalid".to_string())
    }
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "attachments:add" | "attachments:list" => {
            require_entity(object)?;
            require_string_len(object, "entityId", 1, Some(64))
        }
        "attachments:open" | "attachments:delete" => require_string_len(object, "id", 1, Some(64)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn object(value: Value) -> Map<String, Value> {
        match value {
            Value::Object(map) => map,
            _ => unreachable!(),
        }
    }

    #[test]
    fn targets_must_be_a_known_entity() {
        let target = json!({ "entity": "item", "entityId": "INV-1" });
        assert!(validate("attachments:list", &object(target)).is_ok());
        assert!(validate(
            "attachments:add",
            &object(json!({ "entity": "nope", "entityId": "x" }))
        )
        .is_err());
        assert!(validate(
            "attachments:add",
            &object(json!({ "entity": "item", "entityId": "" }))
        )
        .is_err());
        let long_entity = "x".repeat(65);
        assert!(validate(
            "attachments:add",
            &object(json!({ "entity": "item", "entityId": long_entity }))
        )
        .is_err());
        assert!(validate("attachments:open", &object(json!({ "id": "" }))).is_err());
        assert!(validate("attachments:delete", &object(json!({ "id": "abc" }))).is_ok());
    }
}
