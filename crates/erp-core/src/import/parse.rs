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
fn read_bytes(path: &Path) -> Result<Vec<u8>, String> {
    fs::read(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            stat_error_for(path)
        } else {
            error.to_string()
        }
    })
}

/// What bytes 0x80-0x9F mean in Windows-1252; every other byte is the
/// character with the same number. The five unassigned bytes keep their
/// control character, as browsers decode them.
const WINDOWS_1252_HIGH: [char; 32] = [
    '\u{20ac}', '\u{81}', '\u{201a}', '\u{192}', '\u{201e}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{2c6}', '\u{2030}', '\u{160}', '\u{2039}', '\u{152}', '\u{8d}', '\u{17d}', '\u{8f}',
    '\u{90}', '\u{2018}', '\u{2019}', '\u{201c}', '\u{201d}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{2dc}', '\u{2122}', '\u{161}', '\u{203a}', '\u{153}', '\u{9d}', '\u{17e}', '\u{178}',
];

fn decode_windows_1252(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|&byte| match byte {
            0x80..=0x9f => WINDOWS_1252_HIGH[usize::from(byte - 0x80)],
            _ => char::from(byte),
        })
        .collect()
}

fn decode_utf16(bytes: &[u8], unit: fn([u8; 2]) -> u16) -> Result<String, String> {
    let pairs = bytes.chunks_exact(2);
    let whole = pairs.remainder().is_empty();
    let units: Vec<u16> = pairs.map(|pair| unit([pair[0], pair[1]])).collect();
    String::from_utf16(&units)
        .ok()
        .filter(|_| whole)
        .ok_or_else(|| "the file is not valid UTF-16 text".to_string())
}

/// Decode UTF-8 or UTF-16 text and drop its byte order mark. `Ok(None)`
/// means there is no mark and the bytes are not UTF-8.
fn decode_unicode(bytes: &[u8]) -> Result<Option<String>, String> {
    if let Some(body) = bytes.strip_prefix(b"\xff\xfe") {
        return decode_utf16(body, u16::from_le_bytes).map(Some);
    }
    if let Some(body) = bytes.strip_prefix(b"\xfe\xff") {
        return decode_utf16(body, u16::from_be_bytes).map(Some);
    }
    if let Some(body) = bytes.strip_prefix(b"\xef\xbb\xbf") {
        return std::str::from_utf8(body)
            .map(|text| Some(text.to_string()))
            .map_err(|_| "the file is not valid UTF-8 text".to_string());
    }
    Ok(std::str::from_utf8(bytes).ok().map(str::to_string))
}

/// CSV has no declared encoding: text that is not Unicode is what Excel's
/// plain "CSV" writes on a Western Windows, Windows-1252.
fn read_csv_text(path: &Path) -> Result<String, String> {
    let bytes = read_bytes(path)?;
    Ok(decode_unicode(&bytes)?.unwrap_or_else(|| decode_windows_1252(&bytes)))
}

/// JSON is Unicode by definition; anything else is refused, not guessed.
fn read_json_text(path: &Path) -> Result<String, String> {
    decode_unicode(&read_bytes(path)?)?
        .ok_or_else(|| "the JSON file is not valid UTF-8 or UTF-16 text".to_string())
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
    let text = read_csv_text(path)?;
    let first = CsvRecords::new(&text, guess_delimiter(&text, false)).next();
    let Some(first) = first else {
        return Ok((Vec::new(), Vec::new()));
    };
    let raw = first.fields.clone();
    let names = normalize_headers(raw.clone());
    Ok((raw, names))
}

fn csv_rows(path: &Path, limit: Option<usize>) -> Result<ParsedSheet, String> {
    assert_file_size(path)?;
    let text = read_csv_text(path)?;
    let mut records = CsvRecords::new(&text, guess_delimiter(&text, true));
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

/// One XML tag: its name without prefix, and where it starts and ends.
struct XmlTag<'a> {
    name: &'a str,
    /// The tag from its name to before `>`.
    body: &'a str,
    closing: bool,
    self_closing: bool,
    end: usize,
}

/// The next element tag at or after `from`. Skips comments, CDATA,
/// declarations and processing instructions; `>` inside a quoted attribute
/// does not end a tag.
fn next_tag(xml: &str, mut from: usize) -> Option<XmlTag<'_>> {
    loop {
        let start = from + xml.get(from..)?.find('<')?;
        let rest = &xml[start..];
        let skipped = [("<!--", "-->"), ("<![CDATA[", "]]>"), ("<?", "?>")]
            .into_iter()
            .find(|(open, _)| rest.starts_with(open));
        if let Some((_, close)) = skipped {
            from = start + rest.find(close)? + close.len();
            continue;
        }
        let mut quote = None;
        let length = rest.bytes().position(|byte| {
            match quote {
                Some(open) if byte == open => quote = None,
                Some(_) => {}
                None if byte == b'"' || byte == b'\'' => quote = Some(byte),
                None => return byte == b'>',
            }
            false
        })?;
        let inner = &rest[1..length];
        let body = inner.strip_prefix('/').unwrap_or(inner);
        let full_name = body
            .split(|ch: char| ch.is_ascii_whitespace() || ch == '/')
            .next()
            .unwrap_or("");
        return Some(XmlTag {
            name: full_name.rsplit(':').next().unwrap_or(full_name),
            body,
            closing: inner.starts_with('/'),
            self_closing: inner.ends_with('/'),
            end: start + length + 1,
        });
    }
}

/// An attribute's raw value; `name` includes any prefix.
fn xml_attr(tag: &str, name: &str) -> Option<String> {
    let mut from = 0;
    while let Some(found) = tag[from..].find(name) {
        let start = from + found;
        from = start + name.len();
        if !tag[..start].ends_with(|ch: char| ch.is_ascii_whitespace()) {
            continue;
        }
        let Some(value) = tag[from..].trim_start().strip_prefix('=') else {
            continue;
        };
        let value = value.trim_start();
        let quote = value.chars().next().filter(|ch| matches!(ch, '"' | '\''))?;
        return value[1..].split(quote).next().map(str::to_string);
    }
    None
}

fn xml_unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let decoded = rest.find(';').and_then(|end| {
            let ch = match &rest[1..end] {
                "lt" => '<',
                "gt" => '>',
                "quot" => '"',
                "apos" => '\'',
                "amp" => '&',
                entity => {
                    let number = entity.strip_prefix('#')?;
                    let code = match number.strip_prefix(['x', 'X']) {
                        Some(hex) => u32::from_str_radix(hex, 16),
                        None => number.parse(),
                    };
                    char::from_u32(code.ok()?)?
                }
            };
            Some((ch, end + 1))
        });
        let (ch, length) = decoded.unwrap_or(('&', 1));
        out.push(ch);
        rest = &rest[length..];
    }
    out.push_str(rest);
    out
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
        column = column
            .checked_mul(26)?
            .checked_add(usize::from(letter.to_ascii_uppercase() - b'A' + 1))?;
    }
    let row: usize = digits.parse().ok()?;
    Some((row.checked_sub(1)?, column - 1))
}

type XlsxArchive = zip::ZipArchive<fs::File>;

fn archive_text(archive: &mut XlsxArchive, name: &str) -> Option<String> {
    let mut text = String::new();
    archive.by_name(name).ok()?.read_to_string(&mut text).ok()?;
    Some(text)
}

/// Where the workbook's first tab lives. File numbers need not follow the
/// tab order, so go through the workbook's relationships as calamine does.
fn first_sheet_path(archive: &mut XlsxArchive) -> Option<String> {
    let workbook = archive_text(archive, "xl/workbook.xml")?;
    let relationships = archive_text(archive, "xl/_rels/workbook.xml.rels")?;
    let find = |xml: &str, matches: &dyn Fn(&XmlTag) -> bool, attribute: &str| {
        let mut from = 0;
        while let Some(tag) = next_tag(xml, from) {
            if !tag.closing && matches(&tag) {
                return xml_attr(tag.body, attribute);
            }
            from = tag.end;
        }
        None
    };
    let id = find(&workbook, &|tag| tag.name == "sheet", "r:id")?;
    let target = find(
        &relationships,
        &|tag| {
            tag.name == "Relationship" && xml_attr(tag.body, "Id").as_deref() == Some(id.as_str())
        },
        "Target",
    )?;
    let target = xml_unescape(&target);
    Some(if let Some(absolute) = target.strip_prefix('/') {
        absolute.to_string()
    } else if target.starts_with("xl/") {
        target
    } else {
        format!("xl/{target}")
    })
}

/// Calamine parses `t="str"` (a cached formula string, which SheetJS also
/// uses for plain strings) as a number when it looks numeric. SheetJS keeps
/// those cells as strings, so overlay them from the sheet XML. The same pass
/// records the declared `!ref` start/end: calamine trims to the cells it
/// read, but SheetJS anchors its grid on `!ref`.
fn xlsx_sheet_meta(path: &Path) -> SheetMeta {
    fs::File::open(path)
        .ok()
        .and_then(|file| zip::ZipArchive::new(file).ok())
        .and_then(|mut archive| {
            let sheet = first_sheet_path(&mut archive)?;
            archive_text(&mut archive, &sheet)
        })
        .map(|xml| sheet_meta(&xml))
        .unwrap_or_default()
}

fn sheet_meta(xml: &str) -> SheetMeta {
    let mut meta = SheetMeta::default();
    // Cells without a reference follow the previous one, as in calamine.
    let (mut row, mut column) = (0usize, 0usize);
    let mut text_cell = None;
    let mut from = 0;
    while let Some(tag) = next_tag(xml, from) {
        from = tag.end;
        match (tag.name, tag.closing) {
            ("dimension", false) => {
                if let Some(reference) = xml_attr(tag.body, "ref") {
                    meta.dimension_start = reference.split(':').next().and_then(cell_position);
                    meta.dimension_end = reference.rsplit(':').next().and_then(cell_position);
                }
            }
            ("row", false) => {
                if let Some(number) = xml_attr(tag.body, "r").and_then(|r| r.parse().ok()) {
                    row = usize::saturating_sub(number, 1);
                }
            }
            ("c", false) => {
                let position = xml_attr(tag.body, "r")
                    .and_then(|reference| cell_position(&reference))
                    .unwrap_or((row, column));
                column = position.1 + 1;
                text_cell = (!tag.self_closing
                    && xml_attr(tag.body, "t").as_deref() == Some("str"))
                .then_some(position);
            }
            // The formula (`<f>`) may come before the cached value.
            ("v", false) if !tag.self_closing => {
                if let Some(position) = text_cell {
                    let value = xml[tag.end..].split('<').next().unwrap_or("");
                    meta.overrides.insert(position, xml_unescape(value));
                }
            }
            ("c", true) => text_cell = None,
            ("sheetData", true) => break,
            _ => {}
        }
        if tag.name == "row" && (tag.closing || tag.self_closing) {
            row += 1;
            column = 0;
        }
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
    let text = read_json_text(path)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::path::PathBuf;

    struct TempFile(PathBuf);

    impl TempFile {
        fn new(extension: &str, bytes: &[u8]) -> Self {
            let name = format!("erp-import-{}.{extension}", nanoid::nanoid!());
            let path = std::env::temp_dir().join(name);
            fs::write(&path, bytes).unwrap();
            Self(path)
        }
    }

    impl Drop for TempFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    fn rows_of(extension: &str, format: Format, bytes: &[u8]) -> Result<Vec<Value>, String> {
        let file = TempFile::new(extension, bytes);
        parse_file(&file.0, format, None)
            .map(|(rows, _)| rows.into_iter().map(Value::Object).collect())
    }

    fn csv(bytes: &[u8]) -> Result<Vec<Value>, String> {
        rows_of("csv", Format::Csv, bytes)
    }

    fn utf16(text: &str, mark: [u8; 2], bytes: fn(u16) -> [u8; 2]) -> Vec<u8> {
        let mut out = mark.to_vec();
        out.extend(text.encode_utf16().flat_map(bytes));
        out
    }

    const TEXT: &str = "code,name\r\n01,Caf\u{e9} \u{20ac} \u{201c}x\u{201d} \u{65e5}\u{1f600}\r\n";

    #[test]
    fn csv_reads_utf8_and_utf16() {
        let expected = vec![serde_json::json!({
            "code": "01", "name": "Caf\u{e9} \u{20ac} \u{201c}x\u{201d} \u{65e5}\u{1f600}",
        })];
        assert_eq!(csv(TEXT.as_bytes()).unwrap(), expected);
        assert_eq!(
            csv(&[b"\xef\xbb\xbf", TEXT.as_bytes()].concat()).unwrap(),
            expected
        );
        let little = utf16(TEXT, [0xff, 0xfe], u16::to_le_bytes);
        assert_eq!(csv(&little).unwrap(), expected);
        assert_eq!(
            csv(&utf16(TEXT, [0xfe, 0xff], u16::to_be_bytes)).unwrap(),
            expected
        );
        assert!(csv(&little[..little.len() - 1]).is_err());
        assert!(csv(b"\xef\xbb\xbfcode\r\n\xe9\r\n").is_err());
    }

    #[test]
    fn csv_falls_back_to_windows_1252() {
        // As German Excel saves it: semicolons, one byte per character.
        let bytes = b"Stra\xdfe;name;zip\r\nM\xfcnchen;\x80 5 \x93x\x94 \x96 \x92s \x8a\x9f;01\r\n";
        let file = TempFile::new("csv", bytes);
        assert_eq!(
            read_headers(&file.0, Format::Csv).unwrap(),
            ["Stra\u{df}e", "name", "zip"]
        );
        assert_eq!(
            csv(bytes).unwrap(),
            vec![serde_json::json!({
                "Stra\u{df}e": "M\u{fc}nchen",
                "name": "\u{20ac} 5 \u{201c}x\u{201d} \u{2013} \u{2019}s \u{160}\u{178}",
                "zip": "01",
            })]
        );
    }

    #[test]
    fn json_is_unicode_only() {
        let text = "[{\"name\":\"Caf\u{e9}\"}]";
        let expected = vec![serde_json::json!({ "name": "Caf\u{e9}" })];
        let json = |bytes: &[u8]| rows_of("json", Format::Json, bytes);
        assert_eq!(json(text.as_bytes()).unwrap(), expected);
        assert_eq!(
            json(&[b"\xef\xbb\xbf", text.as_bytes()].concat()).unwrap(),
            expected
        );
        assert_eq!(
            json(&utf16(text, [0xff, 0xfe], u16::to_le_bytes)).unwrap(),
            expected
        );
        assert_eq!(
            json(&utf16(text, [0xfe, 0xff], u16::to_be_bytes)).unwrap(),
            expected
        );
        assert!(json(b"[{\"name\":\"Caf\xe9\"}]").is_err());
    }

    /// A workbook whose first tab is `sheet2.xml`; `sheet1.xml` is the
    /// second tab and holds text that must never leak into the import.
    fn workbook(sheet_data: &str) -> Vec<u8> {
        const MAIN: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
        const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
        let sheet = |data: &str| {
            format!("<?xml version=\"1.0\"?><worksheet xmlns=\"{MAIN}\">{data}</worksheet>")
        };
        let parts = [
            (
                "[Content_Types].xml",
                "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"/>"
                    .to_string(),
            ),
            (
                "xl/worksheets/sheet1.xml",
                sheet("<sheetData><row r=\"2\"><c r=\"A2\" t=\"str\"><v>OTHER</v></c></row></sheetData>"),
            ),
            ("xl/worksheets/sheet2.xml", sheet(sheet_data)),
            (
                "xl/workbook.xml",
                format!(
                    "<workbook xmlns=\"{MAIN}\" xmlns:r=\"{REL}\"><sheets>\
                     <sheet name=\"Data\" sheetId=\"2\" r:id=\"rId2\"/>\
                     <sheet name=\"Other\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>"
                ),
            ),
            (
                "xl/_rels/workbook.xml.rels",
                format!(
                    "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
                     <Relationship Id=\"rId1\" Type=\"{REL}/worksheet\" Target=\"worksheets/sheet1.xml\"/>\
                     <Relationship Id=\"rId2\" Type=\"{REL}/worksheet\" Target=\"worksheets/sheet2.xml\"/>\
                     </Relationships>"
                ),
            ),
            (
                "xl/styles.xml",
                format!(
                    "<styleSheet xmlns=\"{MAIN}\"><cellXfs count=\"2\"><xf numFmtId=\"0\"/>\
                     <xf numFmtId=\"14\"/></cellXfs></styleSheet>"
                ),
            ),
        ];
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, text) in parts {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn xlsx_formula_text_keeps_leading_zeros() {
        let bytes = workbook(
            "<dimension ref=\"A1:F3\"/><sheetData><row r=\"1\">\
             <c r=\"A1\" t=\"str\"><v>code</v></c><c r=\"B1\" t=\"str\"><v>plain</v></c>\
             <c r=\"C1\" t=\"str\"><v>number</v></c><c r=\"D1\" t=\"str\"><v>date</v></c>\
             <c r=\"E1\" t=\"str\"><v>text</v></c><c r=\"F1\" t=\"str\"><v>sum</v></c></row>\
             <row r=\"2\"><c r=\"A2\" t=\"str\"><f>TEXT(C2,\"00000\")</f><v>00123</v></c>\
             <c r=\"B2\" t=\"str\"><v>00456</v></c><c r=\"C2\"><v>123</v></c>\
             <c r=\"D2\" s=\"1\"><v>45000</v></c>\
             <c r=\"E2\" t=\"inlineStr\"><is><t>007</t></is></c>\
             <c r=\"F2\"><f>C2+1</f><v>124</v></c></row>\
             <row><c t=\"str\"><f t=\"shared\" si=\"0\"/><v>1e5</v></c>\
             <c t='str'><f>B2&amp;\"&gt;\"</f><v>&#233; &amp;lt; &lt;</v></c></row></sheetData>",
        );
        assert_eq!(
            rows_of("xlsx", Format::Xlsx, &bytes).unwrap(),
            vec![
                serde_json::json!({
                    "code": "00123", "plain": "00456", "number": 123.0,
                    "date": 45000.0, "text": "007", "sum": 124.0,
                }),
                serde_json::json!({
                    "code": "1e5", "plain": "\u{e9} &lt; <", "number": null,
                    "date": null, "text": null, "sum": null,
                }),
            ]
        );
    }
}
