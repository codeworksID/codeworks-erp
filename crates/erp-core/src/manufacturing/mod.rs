//! Manufacturing channels (`boms:*`, `workOrders:*`, `production:*`).

use serde_json::{json, Value};

use crate::accounting::LedgerError;
use crate::error::CoreError;
use crate::guard;
use crate::inventory::InvError;
use crate::reorder::ReorderError;
use crate::stock_lots::{self, StockLotError};

pub mod boms;
pub mod production;
pub mod work_orders;

/// Maximum BOM chain length (edges) allowed below/above an item (D4).
pub(crate) const MAX_BOM_DEPTH: i64 = 20;

#[allow(dead_code)]
pub(crate) type ManufacturingError = MfgError;

/// Refusals shared by every manufacturing channel (D13 and reused codes).
#[allow(dead_code)]
#[derive(Debug)]
pub(crate) enum MfgError {
    BomExists(String),
    BomNotStock(String),
    BomDuplicate(String),
    BomCycle(String),
    BomTooDeep(String),
    BomInUse(String),
    NoActiveBom(String),
    WorkOrderNotDraft(String),
    WorkOrderNotCompleted(String),
    WorkOrderMaterialUnknown(String),
    InsufficientStock(String),
    NotFound(String),
    PeriodClosed(String),
    AccountInvalid(String),
    /// A refusal with a stable code owned by another plan (lots, reorder).
    Coded(&'static str, String),
    Internal(String),
}

impl MfgError {
    fn prefixed(prefix: &str, value: &str) -> String {
        let full = format!("{prefix}: ");
        if value.starts_with(&full) {
            value.to_string()
        } else {
            format!("{full}{value}")
        }
    }

    fn code_message(code: &str, message: &str) -> Value {
        json!({
            "ok": false,
            "code": code,
            "message": message,
        })
    }

    pub(crate) fn envelope(&self) -> Value {
        match self {
            MfgError::BomExists(value) => {
                Self::code_message("BOM_EXISTS", &Self::prefixed("bom_exists", value))
            }
            MfgError::BomNotStock(value) => {
                Self::code_message("BOM_NOT_STOCK", &Self::prefixed("bom_not_stock", value))
            }
            MfgError::BomDuplicate(value) => {
                Self::code_message("BOM_DUPLICATE", &Self::prefixed("bom_duplicate", value))
            }
            MfgError::BomCycle(value) => {
                Self::code_message("BOM_CYCLE", &Self::prefixed("bom_cycle", value))
            }
            MfgError::BomTooDeep(value) => {
                Self::code_message("BOM_TOO_DEEP", &Self::prefixed("bom_too_deep", value))
            }
            MfgError::BomInUse(value) => {
                Self::code_message("BOM_IN_USE", &Self::prefixed("bom_in_use", value))
            }
            MfgError::NoActiveBom(value) => {
                Self::code_message("NO_ACTIVE_BOM", &Self::prefixed("no_active_bom", value))
            }
            MfgError::WorkOrderNotDraft(value) => Self::code_message(
                "WORK_ORDER_NOT_DRAFT",
                &Self::prefixed("work_order_not_draft", value),
            ),
            MfgError::WorkOrderNotCompleted(value) => Self::code_message(
                "WORK_ORDER_NOT_COMPLETED",
                &Self::prefixed("work_order_not_completed", value),
            ),
            MfgError::WorkOrderMaterialUnknown(value) => Self::code_message(
                "WORK_ORDER_MATERIAL_UNKNOWN",
                &Self::prefixed("work_order_material_unknown", value),
            ),
            MfgError::InsufficientStock(value) => Self::code_message(
                "INSUFFICIENT_STOCK",
                &Self::prefixed("insufficient_stock", value),
            ),
            MfgError::NotFound(message) => Self::code_message("NOT_FOUND", message),
            MfgError::PeriodClosed(message) => Self::code_message("PERIOD_CLOSED", message),
            MfgError::AccountInvalid(message) => Self::code_message("ACCOUNT_INVALID", message),
            MfgError::Coded(code, message) => Self::code_message(code, message),
            MfgError::Internal(message) => guard::internal_error(message),
        }
    }
}

#[allow(dead_code)]
impl MfgError {
    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound(message.into())
    }

    pub(crate) fn bom_exists(value: impl Into<String>) -> Self {
        Self::BomExists(value.into())
    }

    pub(crate) fn bom_not_stock(value: impl Into<String>) -> Self {
        Self::BomNotStock(value.into())
    }

    pub(crate) fn bom_duplicate(value: impl Into<String>) -> Self {
        Self::BomDuplicate(value.into())
    }

    pub(crate) fn bom_cycle(value: impl Into<String>) -> Self {
        Self::BomCycle(value.into())
    }

    pub(crate) fn bom_too_deep(value: impl Into<String>) -> Self {
        Self::BomTooDeep(value.into())
    }

    pub(crate) fn bom_in_use(value: impl Into<String>) -> Self {
        Self::BomInUse(value.into())
    }

    pub(crate) fn no_active_bom(value: impl Into<String>) -> Self {
        Self::NoActiveBom(value.into())
    }

    pub(crate) fn work_order_not_draft(value: impl Into<String>) -> Self {
        Self::WorkOrderNotDraft(value.into())
    }

    pub(crate) fn work_order_not_completed(value: impl Into<String>) -> Self {
        Self::WorkOrderNotCompleted(value.into())
    }

    pub(crate) fn work_order_material_unknown(value: impl Into<String>) -> Self {
        Self::WorkOrderMaterialUnknown(value.into())
    }

    pub(crate) fn insufficient_stock(value: impl Into<String>) -> Self {
        Self::InsufficientStock(value.into())
    }

    pub(crate) fn period_closed(message: impl Into<String>) -> Self {
        Self::PeriodClosed(message.into())
    }

    pub(crate) fn account_invalid(message: impl Into<String>) -> Self {
        Self::AccountInvalid(message.into())
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self::Internal(message.into())
    }
}

impl From<rusqlite::Error> for MfgError {
    fn from(error: rusqlite::Error) -> Self {
        MfgError::Internal(error.to_string())
    }
}

impl From<CoreError> for MfgError {
    fn from(error: CoreError) -> Self {
        MfgError::Internal(error.to_string())
    }
}

impl From<StockLotError> for MfgError {
    fn from(error: StockLotError) -> Self {
        match error.code() {
            Some(code) => MfgError::Coded(code, error.message()),
            None => MfgError::Internal(error.message()),
        }
    }
}

impl From<ReorderError> for MfgError {
    fn from(error: ReorderError) -> Self {
        match error {
            ReorderError::NotFound(message) => MfgError::NotFound(message),
            ReorderError::NotStock(sku) => {
                MfgError::Coded("REORDER_NOT_STOCK", format!("reorder_not_stock: {sku}"))
            }
            ReorderError::Purchasing(message) => MfgError::Internal(message),
            ReorderError::Core(error) => MfgError::Internal(error.to_string()),
            ReorderError::Sqlite(error) => MfgError::Internal(error.to_string()),
        }
    }
}

impl From<InvError> for MfgError {
    fn from(error: InvError) -> Self {
        let message = error.message().to_string();
        if let Some(code) = stock_lots::code_from_message(&message) {
            return MfgError::Coded(code, message);
        }
        match message.split(':').next().unwrap_or_default() {
            "period_closed" => MfgError::PeriodClosed(message),
            "account_inactive" | "account_not_found" => MfgError::AccountInvalid(message),
            "insufficient_stock" => MfgError::InsufficientStock(message),
            "item_not_found" | "warehouse_not_found" | "bom_not_found" | "work_order_not_found" => {
                MfgError::NotFound(message)
            }
            _ => MfgError::Internal(message),
        }
    }
}

impl From<LedgerError> for MfgError {
    fn from(error: LedgerError) -> Self {
        match &error {
            LedgerError::PeriodClosed { .. } => MfgError::PeriodClosed(error.to_string()),
            LedgerError::NotFound(_) | LedgerError::Inactive(_) => {
                MfgError::AccountInvalid(error.to_string())
            }
            _ => MfgError::Internal(error.to_string()),
        }
    }
}
