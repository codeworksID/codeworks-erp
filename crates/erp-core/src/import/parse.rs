//! File parsing for `import:*`: Papa Parse (CSV), SheetJS (XLSX/XLS) and
//! `JSON.parse` behaviour copied from `src/main/import/pipeline.ts`.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;

use calamine::{open_workbook_auto, Data, Range, Reader};
use serde_json::{Map, Number, Value};

use crate::jsfmt;

/// Hard cap on the size of an import file (bytes).
const MAX_IMPORT_FILE_BYTES: u64 = 20 * 1024 * 1024;

/// Hard cap on data rows per import (header excluded).
pub(super) const MAX_IMPORT_ROWS: usize = 50_000;

/// Excel's hard column limit, and the header plus one row past the row cap:
/// bounds any grid a bloated sheet `!ref` might otherwise widen.
const MAX_IMPORT_COLUMNS: usize = 16_384;
const MAX_IMPORT_GRID_ROWS: usize = MAX_IMPORT_ROWS + 2;

/// Keys that must never be copied from untrusted row objects.
const FORBIDDEN_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

type ParsedSheet = (Vec<String>, Vec<Map<String, Value>>, Vec<Option<String>>);
type ParsedRows = (Vec<Map<String, Value>>, Vec<Option<String>>);

/// Facts from the first worksheet's XML that calamine does not expose:
/// cached `t="str"` cell text and the declared `!ref` start/end. Every
/// coordinate is absolute in the sheet (A1 = (0, 0)).
#[derive(Default)]
struct SheetMeta {
    overrides: HashMap<(usize, usize), String>,
    dimension_start: Option<(usize, usize)>,
    dimension_end: Option<(usize, usize)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Format {
    Xlsx,
    Xls,
    Csv,
    Json,
}

impl Format {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Format::Xlsx => "xlsx",
            Format::Xls => "xls",
            Format::Csv => "csv",
            Format::Json => "json",
        }
    }
}

/// Detect a file's import format by extension (case-insensitive), with the
/// exact TypeScript error text.
pub(super) fn detect_format(path: &Path) -> Result<Format, String> {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "xlsx" => Ok(Format::Xlsx),
        "xls" => Ok(Format::Xls),
        "csv" => Ok(Format::Csv),
        "json" => Ok(Format::Json),
        _ => {
            let shown = if ext.is_empty() {
                "(no extension)".to_string()
            } else {
                format!(".{ext}")
            };
            Err(format!(
                "Unsupported import format: {shown}. Supported: .xlsx, .xls, .csv, .json."
            ))
        }
    }
}

/// Refuse oversized files up front (stat — never reads the bytes).
pub(super) fn assert_file_size(path: &Path) -> Result<u64, String> {
    let metadata = fs::metadata(path).map_err(|_| stat_error_for(path))?;
    let size = metadata.len();
    if size > MAX_IMPORT_FILE_BYTES {
        let mb = (size as f64 / (1024.0 * 1024.0)).ceil() as i64; // REAL: src/main/import/pipeline.ts:174
        return Err(format!(
            "Import file is too large ({mb} MB); the limit is {} MB.",
            MAX_IMPORT_FILE_BYTES / (1024 * 1024)
        ));
    }
    Ok(size)
}

fn stat_error_for(path: &Path) -> String {
    format!(
        "ENOENT: no such file or directory, stat '{}'",
        path.display()
    )
}

/// Read the entire file, translating a missing file into Node's stat text.
pub(super) fn read_text(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            stat_error_for(path)
        } else {
            error.to_string()
        }
    })
}

/// Copy one parsed row into a fresh plain object: drop prototype-polluting
/// keys and turn blank / whitespace-only strings into `null`.
pub(super) fn sanitize(raw: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (key, value) in raw {
        if FORBIDDEN_KEYS.contains(&key.as_str()) {
            continue;
        }
        let cleaned = match value {
            Value::String(text) if text.trim().is_empty() => Value::Null,
            other => other.clone(),
        };
        out.insert(key.clone(), cleaned);
    }
    out
}

/// Apply a column-rename map, preserving first-seen key order.
pub(super) fn apply_mapping(
    raw: &Map<String, Value>,
    mapping: &Map<String, Value>,
) -> Map<String, Value> {
    if mapping.is_empty() {
        return raw.clone();
    }
    let mut out = Map::new();
    for (key, value) in raw {
        let target = mapping
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or(key.as_str())
            .to_string();
        out.insert(target, value.clone());
    }
    out
}

/// Headers after mapping — target keys for every mapped source column,
/// de-duplicated in first-seen order.
pub(super) fn mapped_headers(headers: &[String], mapping: &Map<String, Value>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for header in headers {
        let target = mapping
            .get(header)
            .and_then(Value::as_str)
            .unwrap_or(header)
            .to_string();
        if seen.insert(target.clone()) {
            out.push(target);
        }
    }
    out
}

/// Papa Parse header naming: blank -> `__EMPTY`, duplicates gain `_1`, `_2`.
fn normalize_headers(names: Vec<String>) -> Vec<String> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    names
        .into_iter()
        .map(|name| {
            let base = if name.trim().is_empty() {
                "__EMPTY".to_string()
            } else {
                name
            };
            let count = seen.entry(base.clone()).or_insert(0);
            let result = if *count == 0 {
                base.clone()
            } else {
                format!("{base}_{count}")
            };
            *count += 1;
            result
        })
        .collect()
}

struct CsvRecord {
    fields: Vec<String>,
    error: Option<String>,
}

/// One papaparse record's byte range in the source text.
struct CsvSpan {
    start: usize,
    end: usize,
    unterminated: bool,
}

/// Lazily walks papaparse record boundaries: CRLF / CR / LF outside quotes,
/// with a quote opening a field only at field start. Kept hand-written because
/// `csv` drops blank lines and accepts an unterminated quote at EOF, both of
/// which papaparse surfaces. Streaming means a preview never scans past the
/// rows it needs.
struct CsvSpanIter<'a> {
    text: &'a str,
    chars: std::iter::Peekable<std::str::CharIndices<'a>>,
    delimiter: u8,
    start: usize,
    in_quotes: bool,
    at_field_start: bool,
    done: bool,
}

impl<'a> CsvSpanIter<'a> {
    fn new(text: &'a str, delimiter: u8) -> Self {
        Self {
            text,
            chars: text.char_indices().peekable(),
            delimiter,
            start: 0,
            in_quotes: false,
            at_field_start: true,
            done: false,
        }
    }
}

impl Iterator for CsvSpanIter<'_> {
    type Item = CsvSpan;

    fn next(&mut self) -> Option<CsvSpan> {
        if self.done {
            return None;
        }
        while let Some((index, ch)) = self.chars.next() {
            if self.in_quotes {
                if ch == '"' {
                    if matches!(self.chars.peek(), Some((_, '"'))) {
                        self.chars.next();
                    } else {
                        self.in_quotes = false;
                    }
                }
                continue;
            }
            match ch {
                '"' if self.at_field_start => {
                    self.in_quotes = true;
                    self.at_field_start = false;
                }
                ch if ch == char::from(self.delimiter) => self.at_field_start = true,
                '\r' => {
                    let next_start = if matches!(self.chars.peek(), Some((_, '\n'))) {
                        self.chars.next();
                        index + 2
                    } else {
                        index + 1
                    };
                    let span = CsvSpan {
                        start: self.start,
                        end: index,
                        unterminated: false,
                    };
                    self.start = next_start;
                    self.at_field_start = true;
                    return Some(span);
                }
                '\n' => {
                    let span = CsvSpan {
                        start: self.start,
                        end: index,
                        unterminated: false,
                    };
                    self.start = index + 1;
                    self.at_field_start = true;
                    return Some(span);
                }
                _ => self.at_field_start = false,
            }
        }
        self.done = true;
        if self.in_quotes {
            Some(CsvSpan {
                start: self.start,
                end: self.text.len(),
                unterminated: true,
            })
        } else if self.start < self.text.len() {
            Some(CsvSpan {
                start: self.start,
                end: self.text.len(),
                unterminated: false,
            })
        } else {
            None
        }
    }
}

/// Streaming papaparse-style records: span boundaries drive the `csv` crate
/// (quoted delimiters, doubled quotes, embedded newlines) and blank lines stay
/// as one empty field. Parsing stops as soon as the caller stops pulling.
struct CsvRecords<'a> {
    text: &'a str,
    delimiter: u8,
    spans: CsvSpanIter<'a>,
    parsed: csv::StringRecordsIntoIter<&'a [u8]>,
    fall_back: bool,
}

impl<'a> CsvRecords<'a> {
    fn new(text: &'a str, delimiter: u8) -> Self {
        Self {
            text,
            delimiter,
            spans: CsvSpanIter::new(text, delimiter),
            parsed: csv::ReaderBuilder::new()
                .has_headers(false)
                .flexible(true)
                .delimiter(delimiter)
                .from_reader(text.as_bytes())
                .into_records(),
            fall_back: false,
        }
    }
}

impl Iterator for CsvRecords<'_> {
    type Item = CsvRecord;

    fn next(&mut self) -> Option<CsvRecord> {
        let span = self.spans.next()?;
        let record = if span.start == span.end {
            // Papa Parse keeps a blank line as one empty field; `csv` drops it.
            CsvRecord {
                fields: vec![String::new()],
                error: None,
            }
        } else if self.fall_back {
            parse_csv_record(&self.text[span.start..span.end], self.delimiter)
        } else {
            match self.parsed.next() {
                Some(Ok(record)) => CsvRecord {
                    fields: record.iter().map(str::to_string).collect(),
                    error: None,
                },
                Some(Err(err)) => CsvRecord {
                    fields: Vec::new(),
                    error: Some(err.to_string()),
                },
                None => {
                    self.fall_back = true;
                    parse_csv_record(&self.text[span.start..span.end], self.delimiter)
                }
            }
        };
        let mut record = record;
        if span.unterminated {
            record.error = Some("Quoted field unterminated".to_string());
        }
        Some(record)
    }
}

/// Field-split one record slice with the `csv` crate (alignment fallback).
fn parse_csv_record(slice: &str, delimiter: u8) -> CsvRecord {
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(delimiter)
        .from_reader(slice.as_bytes());
    let mut record = csv::StringRecord::new();
    match reader.read_record(&mut record) {
        Ok(true) => CsvRecord {
            fields: record.iter().map(str::to_string).collect(),
            error: None,
        },
        Ok(false) => CsvRecord {
            fields: Vec::new(),
            error: None,
        },
        Err(err) => CsvRecord {
            fields: Vec::new(),
            error: Some(err.to_string()),
        },
    }
}
fn csv_is_blank(record: &CsvRecord) -> bool {
    record.fields.iter().all(|field| field.trim().is_empty())
}

/// Papa's `guessDelimiter`: parse the first ten records with each candidate
/// and keep the most consistent (>1.99 average fields) delimiter.
fn guess_delimiter(text: &str, skip_empty_lines: bool) -> u8 {
    const CANDIDATES: [u8; 6] = [b',', b'\t', b'|', b';', 0x1e, 0x1f];
    let mut best_delimiter = b',';
    let mut best_delta: Option<usize> = None;
    let mut best_average = 0.0f64;
    for delimiter in CANDIDATES {
        let mut records: Vec<CsvRecord> = CsvRecords::new(text, delimiter).take(10).collect();
        if !skip_empty_lines && text.ends_with('\n') && records.len() < 10 {
            records.push(CsvRecord {
                fields: vec![String::new()],
                error: None,
            });
        }
        let preview: Vec<&CsvRecord> = records.iter().collect();
        let mut delta = 0usize;
        let mut average = 0.0f64;
        let mut empty_lines = 0usize;
        let mut previous: Option<usize> = None;
        for record in &preview {
            if skip_empty_lines && csv_is_blank(record) {
                empty_lines += 1;
                continue;
            }
            let count = record.fields.len();
            average += count as f64; // REAL: src/main/import/pipeline.ts:266
            if let Some(previous_count) = previous {
                delta += count.abs_diff(previous_count);
            }
            previous = Some(count);
        }
        if !preview.is_empty() {
            average /= (preview.len() - empty_lines) as f64; // REAL: src/main/import/pipeline.ts:266
        }
        let better = average > 1.99
            && (best_delta.is_none()
                || delta < best_delta.unwrap_or(usize::MAX)
                || (Some(delta) == best_delta && average > best_average));
        if better {
            best_delimiter = delimiter;
            best_delta = Some(delta);
            best_average = average;
        }
    }
    best_delimiter
}

fn csv_headers(path: &Path) -> Result<(Vec<String>, Vec<String>), String> {
    assert_file_size(path)?;
    let text = read_text(path)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let first = CsvRecords::new(text, guess_delimiter(text, false)).next();
    let Some(first) = first else {
        return Ok((Vec::new(), Vec::new()));
    };
    let raw = first.fields.clone();
    let names = normalize_headers(raw.clone());
    Ok((raw, names))
}

fn csv_rows(path: &Path, limit: Option<usize>) -> Result<ParsedSheet, String> {
    assert_file_size(path)?;
    let text = read_text(path)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let mut records = CsvRecords::new(text, guess_delimiter(text, true));
    let Some(first) = records.next() else {
        return Ok((Vec::new(), Vec::new(), Vec::new()));
    };
    let raw_headers = first.fields.clone();
    let headers = normalize_headers(raw_headers.clone());
    let max = limit.unwrap_or(MAX_IMPORT_ROWS + 1);
    let mut rows = Vec::new();
    let mut errors = Vec::new();
    while rows.len() < max {
        let Some(record) = records.next() else {
            break;
        };
        if csv_is_blank(&record) {
            continue;
        }
        let mut row = Map::new();
        for (index, header) in headers.iter().enumerate() {
            if let Some(value) = record.fields.get(index) {
                row.insert(header.clone(), Value::String(value.clone()));
            }
        }
        let mut problems: Vec<String> = Vec::new();
        if record.fields.len() > headers.len() {
            let extra: Vec<Value> = record.fields[headers.len()..]
                .iter()
                .map(|value| Value::String(value.clone()))
                .collect();
            row.insert("__parsed_extra".to_string(), Value::Array(extra));
            problems.push(format!(
                "Too many fields: expected {} fields but parsed {}",
                headers.len(),
                record.fields.len()
            ));
        }
        if let Some(error) = &record.error {
            problems.push(error.clone());
        }
        errors.push(if problems.is_empty() {
            None
        } else {
            Some(problems.join("; "))
        });
        rows.push(sanitize(&row));
    }
    Ok((raw_headers, rows, errors))
}

fn cell_to_value(cell: &Data) -> Value {
    match cell {
        Data::Empty => Value::Null,
        Data::String(text) => Value::String(text.clone()),
        Data::Int(integer) => Value::Number(Number::from(*integer)),
        Data::Float(float) => Number::from_f64(*float) // REAL: src/main/import/pipeline.ts:256
            .map(Value::Number)
            .unwrap_or(Value::Null),
        Data::Bool(boolean) => Value::Bool(*boolean),
        Data::DateTime(datetime) => {
            Number::from_f64(datetime.as_f64()) // REAL: src/main/import/pipeline.ts:256
                .map(Value::Number)
                .unwrap_or(Value::Null)
        }
        Data::DateTimeIso(text) | Data::DurationIso(text) => Value::String(text.clone()),
        Data::Error(_) => Value::Null,
    }
}

fn cell_to_header(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(text) => text.clone(),
        Data::Int(integer) => integer.to_string(),
        Data::Float(float) => jsfmt::js_number_to_string(*float), // REAL: src/main/import/pipeline.ts:316
        Data::Bool(boolean) => boolean.to_string(),
        Data::DateTime(datetime) => jsfmt::js_number_to_string(datetime.as_f64()), // REAL: src/main/import/pipeline.ts:316
        Data::DateTimeIso(text) | Data::DurationIso(text) => text.clone(),
        Data::Error(_) => String::new(),
    }
}

fn cell_is_blank(cell: &Data) -> bool {
    match cell {
        Data::Empty => true,
        Data::String(text) => text.trim().is_empty(),
        _ => false,
    }
}

fn xml_attr(tag: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=\"");
    let start = tag.find(&needle)? + needle.len();
    let end = tag[start..].find('"')? + start;
    Some(tag[start..end].to_string())
}

fn xml_unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn cell_position(reference: &str) -> Option<(usize, usize)> {
    let letters: String = reference
        .chars()
        .take_while(char::is_ascii_alphabetic)
        .collect();
    let digits = &reference[letters.len()..];
    if letters.is_empty() || digits.is_empty() {
        return None;
    }
    let mut column = 0usize;
    for letter in letters.bytes() {
        column = column * 26 + usize::from(letter.to_ascii_uppercase() - b'A' + 1);
    }
    let row: usize = digits.parse().ok()?;
    Some((row - 1, column - 1))
}

/// Calamine parses `t="str"` (a cached formula string, which SheetJS also
/// uses for plain strings) as a number when it looks numeric. SheetJS keeps
/// those cells as strings, so overlay them from the sheet XML. The same pass
/// records the declared `!ref` start/end: calamine trims to the cells it
/// read, but SheetJS anchors its grid on `!ref`.
fn xlsx_sheet_meta(path: &Path) -> SheetMeta {
    let mut meta = SheetMeta::default();
    let Ok(file) = fs::File::open(path) else {
        return meta;
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return meta;
    };
    let sheet_name = (0..archive.len())
        .filter_map(|index| {
            archive
                .by_index(index)
                .ok()
                .map(|entry| entry.name().to_string())
        })
        .find(|name| name.starts_with("xl/worksheets/sheet") && name.ends_with(".xml"));
    let Some(sheet_name) = sheet_name else {
        return meta;
    };
    let Ok(mut sheet) = archive.by_name(&sheet_name) else {
        return meta;
    };
    let mut xml = String::new();
    if sheet.read_to_string(&mut xml).is_err() {
        return meta;
    }
    if let Some(position) = xml.find("<dimension") {
        if let Some(close) = xml[position..].find('>') {
            let tag = &xml[position..position + close];
            if let Some(reference) = xml_attr(tag, "ref") {
                meta.dimension_start = reference.split(':').next().and_then(cell_position);
                meta.dimension_end = reference.rsplit(':').next().and_then(cell_position);
            }
        }
    }
    let mut rest = xml.as_str();
    while let Some(position) = rest.find("<c ") {
        let cell = &rest[position..];
        let Some(close) = cell.find('>') else {
            break;
        };
        let tag = &cell[..close];
        if xml_attr(tag, "t").as_deref() == Some("str") {
            if let (Some(reference), Some(value)) = (
                xml_attr(tag, "r"),
                cell[close + 1..]
                    .strip_prefix("<v>")
                    .and_then(|body| body.find("</v>").map(|end| &body[..end])),
            ) {
                if let Some(position) = cell_position(&reference) {
                    meta.overrides.insert(position, xml_unescape(value));
                }
            }
        }
        rest = &cell[close + 1..];
    }
    meta
}

/// Open the first worksheet plus the metadata SheetJS also reads.
fn open_xlsx_sheet(path: &Path) -> Result<(Range<Data>, SheetMeta), String> {
    assert_file_size(path)?;
    let mut workbook = open_workbook_auto(path).map_err(|error| error.to_string())?;
    let range = workbook
        .worksheet_range_at(0)
        .ok_or_else(|| format!("xlsx file has no sheets: {}", path.display()))?
        .map_err(|error| error.to_string())?;
    Ok((range, xlsx_sheet_meta(path)))
}

/// SheetJS anchors its grid on `!ref`, so a sheet whose used range starts at
/// B2 has no grid row or column for A1. Calamine reports only the bounding box
/// of the cells it read; fall back to that when the file has no `<dimension>`
/// (BIFF, or an XLSX without one), and keep the earlier origin when `!ref`
/// starts before the first populated cell (leading blanks stay in the grid).
fn grid_origin(range: &Range<Data>, meta: &SheetMeta) -> (usize, usize) {
    let (calamine_row, calamine_column) = range.start().unwrap_or((0, 0));
    meta.dimension_start
        .unwrap_or((calamine_row as usize, calamine_column as usize))
}

fn xlsx_rows(path: &Path, limit: Option<usize>) -> Result<ParsedSheet, String> {
    let (range, meta) = open_xlsx_sheet(path)?;
    xlsx_rows_from(range, meta, limit)
}

fn xlsx_rows_from(
    range: Range<Data>,
    meta: SheetMeta,
    limit: Option<usize>,
) -> Result<ParsedSheet, String> {
    let (calamine_row, calamine_column) = range.start().unwrap_or((0, 0));
    let calamine_row = calamine_row as usize;
    let calamine_column = calamine_column as usize;
    let (origin_row, origin_column) = grid_origin(&range, &meta);
    // A bogus `!ref` (A1:XFD1048576) must not become a dense allocation:
    // clamp to Excel's column cap and the header plus one row past the row
    // cap, then keep only the rectangle from the origin.
    let last_row = (calamine_row + range.height().saturating_sub(1))
        .max(meta.dimension_end.map_or(0, |(end_row, _)| end_row));
    let last_column = (calamine_column + range.width().saturating_sub(1))
        .max(meta.dimension_end.map_or(0, |(_, end_column)| end_column));
    let row_count = last_row
        .saturating_add(1)
        .saturating_sub(origin_row)
        .min(MAX_IMPORT_GRID_ROWS);
    let column_count = last_column
        .saturating_add(1)
        .saturating_sub(origin_column)
        .min(MAX_IMPORT_COLUMNS);
    if row_count == 0 || column_count == 0 {
        return Ok((Vec::new(), Vec::new(), Vec::new()));
    }
    let sheet_rows: Vec<Vec<Data>> = range.rows().map(|cells| cells.to_vec()).collect();
    let mut overrides_by_row: HashMap<usize, HashMap<usize, String>> = HashMap::new();
    for ((row, column), text) in meta.overrides {
        if row < origin_row || column < origin_column {
            continue;
        }
        let grid_row = row - origin_row;
        let grid_column = column - origin_column;
        if grid_row < row_count && grid_column < column_count {
            overrides_by_row
                .entry(grid_row)
                .or_default()
                .insert(grid_column, text);
        }
    }
    let mut header_cells = vec![Data::Empty; column_count];
    if let Some(cells) =
        grid_source_index(0, origin_row, calamine_row).and_then(|index| sheet_rows.get(index))
    {
        for (source_column, cell) in cells.iter().enumerate() {
            let Some(grid_column) = (calamine_column + source_column).checked_sub(origin_column)
            else {
                continue;
            };
            if let Some(slot) = header_cells.get_mut(grid_column) {
                *slot = cell.clone();
            }
        }
    }
    if let Some(cells) = overrides_by_row.get(&0) {
        for (column, text) in cells {
            if let Some(slot) = header_cells.get_mut(*column) {
                *slot = Data::String(text.clone());
            }
        }
    }
    let raw_headers: Vec<String> = header_cells.iter().map(cell_to_header).collect();
    let headers = normalize_headers(raw_headers.clone());
    // `sheetRows` counts the header row too.
    let take = limit.map(|max| max + 1);
    let mut rows = Vec::new();
    for grid_row in 1..row_count {
        if let Some(max) = take {
            if grid_row >= max {
                break;
            }
        }
        let source = grid_source_index(grid_row, origin_row, calamine_row)
            .and_then(|index| sheet_rows.get(index))
            .map(Vec::as_slice);
        let row_overrides = overrides_by_row.get(&grid_row);
        let source_blank = source.is_none_or(|cells| {
            cells.iter().enumerate().all(|(source_column, cell)| {
                let absolute_column = calamine_column.saturating_add(source_column);
                match absolute_column.checked_sub(origin_column) {
                    Some(grid_column) if grid_column < column_count => cell_is_blank(cell),
                    _ => true,
                }
            })
        });
        let overrides_blank =
            row_overrides.is_none_or(|cells| cells.values().all(|text| text.trim().is_empty()));
        if source_blank && overrides_blank {
            continue;
        }
        let mut row = Map::new();
        for (grid_column, header) in headers.iter().enumerate() {
            let mut cell =
                usize::try_from(origin_column as i64 + grid_column as i64 - calamine_column as i64)
                    .ok()
                    .and_then(|source_column| source.and_then(|cells| cells.get(source_column)))
                    .cloned()
                    .unwrap_or(Data::Empty);
            if let Some(text) = row_overrides.and_then(|cells| cells.get(&grid_column)) {
                cell = Data::String(text.clone());
            }
            row.insert(header.clone(), cell_to_value(&cell));
        }
        rows.push(sanitize(&row));
    }
    Ok((raw_headers, rows, Vec::new()))
}

/// Map a grid coordinate to an index in calamine's trimmed rectangle, or
/// `None` when it falls before the first cell calamine read.
fn grid_source_index(grid: usize, origin: usize, first_used: usize) -> Option<usize> {
    usize::try_from(origin as i64 + grid as i64 - first_used as i64).ok()
}

fn json_rows(path: &Path, limit: Option<usize>) -> Result<ParsedSheet, String> {
    assert_file_size(path)?;
    let text = read_text(path)?;
    let data: Value = serde_json::from_str(&text).map_err(|error| error.to_string())?;
    let Value::Array(items) = data else {
        return Err(format!(
            "json import must be an array of objects: {}",
            path.display()
        ));
    };
    if items.iter().any(|item| !item.is_object()) {
        return Err(format!(
            "json import must be an array of objects: {}",
            path.display()
        ));
    }
    let take = limit.unwrap_or(MAX_IMPORT_ROWS + 1);
    let mut rows = Vec::new();
    for item in items.into_iter().take(take) {
        if let Value::Object(object) = item {
            rows.push(sanitize(&object));
        }
    }
    let headers = rows
        .first()
        .map(|row| row.keys().cloned().collect())
        .unwrap_or_default();
    Ok((headers, rows, Vec::new()))
}

/// Read a file into sanitized row objects. `limit` asks for a preview slice;
/// without it the whole file is read and more than 50 000 rows is an error.
pub(super) fn parse_file(
    path: &Path,
    format: Format,
    limit: Option<usize>,
) -> Result<ParsedRows, String> {
    let (_headers, rows, errors) = match format {
        Format::Csv => csv_rows(path, limit)?,
        Format::Xlsx | Format::Xls => xlsx_rows(path, limit)?,
        Format::Json => json_rows(path, limit)?,
    };
    if limit.is_none() && rows.len() > MAX_IMPORT_ROWS {
        return Err(format!(
            "Import file has more than {MAX_IMPORT_ROWS} rows; split it into smaller files."
        ));
    }
    Ok((rows, errors))
}

/// Header-only read for the file picker.
pub(super) fn read_headers(path: &Path, format: Format) -> Result<Vec<String>, String> {
    let names = match format {
        Format::Csv => csv_headers(path)?.0,
        Format::Xlsx | Format::Xls => {
            let (range, meta) = open_xlsx_sheet(path)?;
            // `sheetRows: 1` keeps only absolute row 1, so a sheet whose used
            // range starts below it has no header row to read.
            if grid_origin(&range, &meta).0 > 0 {
                Vec::new()
            } else {
                xlsx_rows_from(range, meta, Some(0))?.0
            }
        }
        Format::Json => {
            let (headers, _rows, _errors) = json_rows(path, Some(1))?;
            headers
        }
    };
    Ok(names
        .into_iter()
        .filter(|name| !name.trim().is_empty())
        .filter(|name| !FORBIDDEN_KEYS.contains(&name.as_str()))
        .collect())
}
