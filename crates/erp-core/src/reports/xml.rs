//! Shared XML string helpers (plan e-invoicing D7).
//!
//! Moved out of `efaktur.rs`; `el` takes an indent string so e-Faktur keeps
//! tabs and UBL uses two spaces per nesting level.

use crate::jsfmt::js_trim;

fn is_invisible(code: u32) -> bool {
    (code < 0x20 && code != 0x09 && code != 0x0a && code != 0x0d)
        || (0x7f..=0x9f).contains(&code)
        || (0x200b..=0x200f).contains(&code)
        || code == 0x2028
        || code == 0x2029
        || code == 0xfeff
}

/// One-line, XML-safe text: control characters stripped, whitespace collapsed.
pub fn text(value: Option<&str>) -> String {
    let mut out = String::new();
    for ch in value.unwrap_or("").chars() {
        if !is_invisible(ch as u32) {
            out.push(ch);
        }
    }
    let collapsed: String = out.split_whitespace().collect::<Vec<_>>().join(" ");
    js_trim(&collapsed).to_string()
}

pub fn escape_xml(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

/// One element line; an empty value still writes a self-closing element.
pub fn el(indent: &str, name: &str, value: &str) -> String {
    if value.is_empty() {
        format!("{indent}<{name}/>")
    } else {
        format!("{indent}<{name}>{}</{name}>", escape_xml(value))
    }
}

/// UBL leaf element: attributes with a null or empty value are left out,
/// an empty text value writes nothing (`None`).
pub fn el_a(
    indent: &str,
    name: &str,
    attrs: &[(&str, Option<&str>)],
    value: Option<&str>,
) -> Option<String> {
    let body = text(value);
    if body.is_empty() {
        return None;
    }
    let mut out = format!("{indent}<{name}");
    for (attr_name, attr_value) in attrs {
        if let Some(attr_value) = attr_value {
            if !attr_value.is_empty() {
                out.push_str(&format!(" {attr_name}=\"{}\"", escape_xml(attr_value)));
            }
        }
    }
    out.push_str(&format!(">{}</{name}>", escape_xml(&body)));
    Some(out)
}
