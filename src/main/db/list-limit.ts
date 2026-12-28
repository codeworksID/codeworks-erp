/**
 * Default row limit for list queries: none (SQLite reads `LIMIT -1` as
 * "no limit").
 *
 * The list screens and pickers search, filter, count and page in the
 * renderer over what the list channel returns, so a capped default
 * silently hid records: past 1,000 rows lists read "1000 of 1000",
 * older invoices vanished and some customers could not be picked
 * (UAT-04). Callers that want a slice pass `limit` explicitly.
 */
export const UNLIMITED_ROWS = -1
