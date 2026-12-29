//! Finds the format of every line Yoke logs, for Copy logs (`src/log_copy.rs`), which shows only
//! what it knows: the fixed words of these formats and the fields named safe here. A new log line
//! is known as soon as it is written. The app's tests run this file's too (`log_copy::scan`).
//!
//! It reads the text of the calls, not Rust: a string literal given to `eprintln!`,
//! `report::record` or `applog::write`, itself or in a `format!`. A line built any other way isn't
//! found, and Copy logs hides it whole.

/// What a log call puts in one place of its line.
#[derive(Debug, PartialEq)]
pub enum Field {
    /// A count, a duration or a status code.
    Number,
    /// One of Yoke's own ids for a message, a project or a record.
    Id,
    /// One of these words, which the call itself holds.
    Words(Vec<String>),
    /// Another tool's or the system's error, of which only the kind is shown.
    Error,
    /// Anything else: a name, a path, a chat, whatever isn't known.
    Hidden,
}

/// One log call: its fixed words, and the fields between them.
#[derive(Debug, PartialEq)]
pub struct Format {
    pub words: Vec<String>,
    pub fields: Vec<Field>,
}

const CALLS: [&str; 3] = ["eprintln!(", "report::record(", "applog::write("];

/// The formats of the log calls in `source`, those of its unit tests left out.
pub fn formats(source: &str) -> Vec<Format> {
    let source = without_tests(source);
    let mut found = Vec::new();
    for call in CALLS {
        for (at, _) in source.match_indices(call) {
            let mut rest = source[at + call.len()..].trim_start();
            if let Some(inner) = rest.strip_prefix("&format!(") {
                rest = inner.trim_start();
            }
            if let Some((text, after)) = literal(rest) {
                found.extend(format(&text, &arguments(after)));
            }
        }
    }
    found
}

/// `source` without its unit test modules, whether they are written there or in a file of their own.
fn without_tests(source: &str) -> String {
    let mut parts = source.split("#[cfg(test)]\nmod ");
    let mut kept = parts.next().unwrap_or_default().to_string();
    for part in parts {
        // A module closes at the start of a line, since rustfmt indents all that is in it.
        let end = match part.find(['{', ';']) {
            Some(at) if part[at..].starts_with(';') => Some(at + 1),
            _ => part.find("\n}").map(|at| at + 2),
        };
        kept += end.map_or("", |at| &part[at..]);
    }
    kept
}

/// The string literal `code` starts with, unescaped, and the code after it.
fn literal(code: &str) -> Option<(String, &str)> {
    if let Some(raw) = code.strip_prefix('r') {
        let marks = raw.len() - raw.trim_start_matches('#').len();
        let body = raw[marks..].strip_prefix('"')?;
        let close = format!("\"{}", "#".repeat(marks));
        let end = body.find(&close)?;
        return Some((body[..end].to_string(), &body[end + close.len()..]));
    }
    let mut rest = code.strip_prefix('"')?;
    let mut text = String::new();
    loop {
        let c = rest.chars().next()?;
        rest = &rest[c.len_utf8()..];
        match c {
            '"' => return Some((text, rest)),
            '\\' => {
                let escaped = rest.chars().next()?;
                rest = &rest[escaped.len_utf8()..];
                match escaped {
                    'n' => text.push('\n'),
                    't' => text.push('\t'),
                    '"' | '\\' | '\'' => text.push(escaped),
                    // A text that goes on: the break and the next line's indent aren't in it.
                    '\n' => rest = rest.trim_start(),
                    _ => return None,
                }
            }
            c => text.push(c),
        }
    }
}

/// The arguments after a format string, up to the call's closing bracket.
fn arguments(code: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    let (mut depth, mut rest) = (0, code);
    while let Some(c) = rest.chars().next() {
        if let Some((_, after)) = literal(rest) {
            out.last_mut()
                .unwrap()
                .push_str(&rest[..rest.len() - after.len()]);
            rest = after;
            continue;
        }
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' if depth == 0 => break,
            ')' | ']' | '}' => depth -= 1,
            _ => {}
        }
        if c == ',' && depth == 0 {
            out.push(String::new());
        } else {
            out.last_mut().unwrap().push(c);
        }
        rest = &rest[c.len_utf8()..];
    }
    out.iter()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
        .collect()
}

/// `text` as its fixed words and fields, or None when its braces don't pair.
fn format(text: &str, arguments: &[String]) -> Option<Format> {
    let mut words = vec![String::new()];
    let mut fields = Vec::new();
    let mut next = arguments.iter();
    let mut rest = text;
    while let Some(at) = rest.find(['{', '}']) {
        words.last_mut()?.push_str(&rest[..at]);
        let brace = &rest[at..];
        if brace.starts_with("{{") || brace.starts_with("}}") {
            words.last_mut()?.push_str(&brace[..1]);
            rest = &brace[2..];
            continue;
        }
        let (inside, after) = brace.strip_prefix('{')?.split_once('}')?;
        let name = inside.split(':').next()?.trim();
        fields.push(match name {
            "" => next.next().map_or(Field::Hidden, |a| field(a)),
            name => field(name),
        });
        words.push(String::new());
        rest = after;
    }
    words.last_mut()?.push_str(rest);
    Some(Format { words, fields })
}

/// What `value`, the code of one argument, may show. Only what is known to be safe by its name is
/// anything but hidden, and Copy logs checks the shape of what was logged as well.
fn field(value: &str) -> Field {
    // `if created { "new" } else { "existing" }`: the call's own words.
    if value.starts_with("if ") {
        let mut said = Vec::new();
        let mut rest = value;
        while let Some(at) = rest.find('"') {
            match literal(&rest[at..]) {
                Some((text, after)) => {
                    said.push(text);
                    rest = after;
                }
                None => return Field::Hidden,
            }
        }
        // Every branch is a word of its own, so nothing else can come out.
        let branches = value.matches('{').count();
        return match said.len() == branches && !said.is_empty() {
            true => Field::Words(said),
            false => Field::Hidden,
        };
    }
    if value.contains(".len()") || value.ends_with(".as_secs()") || value.ends_with(".elapsed()") {
        return Field::Number;
    }
    let name = value.rsplit('.').next().unwrap_or(value);
    match name {
        "n" | "i" | "ms" | "count" | "code" | "status" | "ATTEMPTS" | "MAX_STARTS"
        | "failed_starts" => Field::Number,
        "id" | "message" | "thread" => Field::Id,
        "e" | "err" | "error" | "note_error" | "why" | "problem" | "detail" | "re" | "le"
        | "undo" | "back" | "what" => Field::Error,
        _ => Field::Hidden,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(source: &str) -> Format {
        let mut all = formats(source);
        assert_eq!(all.len(), 1, "{all:?}");
        all.remove(0)
    }

    fn words(f: &Format) -> Vec<&str> {
        f.words.iter().map(String::as_str).collect()
    }

    #[test]
    fn each_way_to_log_a_line_is_found_with_its_fields() {
        let f = one(r#"eprintln!("yoke: {n} of {} in {name}: {e:?}", wait.as_secs());"#);
        assert_eq!(words(&f), ["yoke: ", " of ", " in ", ": ", ""]);
        use Field::*;
        assert_eq!(f.fields, [Number, Number, Hidden, Error]);
        let f =
            one("crate::report::record(&format!(\n    \"a {} b {{c}}\",\n    f(x, \"y, z\"),\n));");
        assert_eq!(
            (words(&f), &f.fields[..]),
            (vec!["a ", " b {c}"], &[Hidden][..])
        );
        let f = one(r##"crate::applog::write(r#"a "quoted" {id}"#);"##);
        assert_eq!(
            (words(&f), &f.fields[..]),
            (vec!["a \"quoted\" ", ""], &[Id][..])
        );
    }

    #[test]
    fn a_text_that_goes_on_over_lines_is_read_whole() {
        let f = one("eprintln!(\n  \"yoke: one \\\n      two \\\"three\\\" \\\n      {n}\",\n);");
        assert_eq!(
            (words(&f), &f.fields[..]),
            (vec!["yoke: one two \"three\" ", ""], &[Field::Number][..])
        );
    }

    #[test]
    fn a_choice_between_the_calls_own_words_is_only_those_words() {
        let f = one(r#"eprintln!("chat {}", if new { "new" } else { "old" });"#);
        assert_eq!(f.fields, [Field::Words(vec!["new".into(), "old".into()])]);
        // A branch that is anything else could say anything.
        let f = one(r#"eprintln!("chat {}", if new { "new" } else { name });"#);
        assert_eq!(f.fields, [Field::Hidden]);
        let f = one(r#"eprintln!("chat {}", if new { "new" } else { format!("{name}") });"#);
        assert_eq!(f.fields, [Field::Hidden]);
    }

    #[test]
    fn a_line_built_elsewhere_and_a_test_modules_lines_arent_found() {
        assert_eq!(
            formats("eprintln!(concat!(\"a\"));record(\"b\");eprintln!(\"{\");"),
            []
        );
        let tests =
            "#[cfg(test)]\nmod tests {\n    fn a() {\n        eprintln!(\"a\");\n    }\n}\n";
        assert_eq!(formats(tests), []);
        // What comes after them is the app's again.
        assert_eq!(
            words(&one(&format!("{tests}fn b() {{ eprintln!(\"b\"); }}"))),
            ["b"]
        );
        let named = "#[cfg(test)]\nmod more_tests;\nfn b() { eprintln!(\"b\"); }";
        assert_eq!(words(&one(named)), ["b"]);
    }
}
