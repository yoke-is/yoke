//! `formats!()` and `files!()`: every line the crate that uses them logs, and every source file it
//! has, read from its `src/` each time it compiles (see `scan`). A macro and not a build script:
//! checkouts that share a build folder also share what a build script writes there.

mod scan;

use proc_macro::TokenStream;
use scan::{Field, Format};
use std::path::{Path, PathBuf};

/// `&[Format { words: &[…], fields: &[…] }, …]`, with the caller's own `Format` and `Field`.
#[proc_macro]
pub fn formats(_: TokenStream) -> TokenStream {
    let mut code = String::from("&[");
    for (path, name) in sources() {
        // A test's own lines say nothing about the app's.
        if name.contains("/tests/") || name.ends_with("tests.rs") {
            continue;
        }
        let source = std::fs::read_to_string(path).expect("a source file reads");
        for Format { words, fields } in scan::formats(&source) {
            let fields: Vec<String> = fields
                .iter()
                .map(|f| match f {
                    Field::Words(said) => format!("Field::Words(&{said:?})"),
                    plain => format!("Field::{plain:?}"),
                })
                .collect();
            code += &format!(
                "Format {{ words: &{words:?}, fields: &[{}] }},",
                fields.join(",")
            );
        }
    }
    (code + "]").parse().expect("a list of formats is code")
}

/// `&["src/lib.rs", …]`.
#[proc_macro]
pub fn files(_: TokenStream) -> TokenStream {
    let names: Vec<String> = sources().into_iter().map(|(_, name)| name).collect();
    format!("&{names:?}").parse().expect("a list is code")
}

/// Each Rust file under the calling crate's `src/`, with its path from the crate.
fn sources() -> Vec<(PathBuf, String)> {
    let root = std::env::var_os("CARGO_MANIFEST_DIR").expect("cargo sets it");
    let root = PathBuf::from(root);
    let mut files = Vec::new();
    rust_files(&root.join("src"), &mut files);
    files.sort();
    let name = |f: &PathBuf| f.strip_prefix(&root).unwrap_or(f).display().to_string();
    files.into_iter().map(|f| (f.clone(), name(&f))).collect()
}

fn rust_files(dir: &Path, files: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("src reads") {
        let path = entry.expect("src reads").path();
        if path.is_dir() {
            rust_files(&path, files);
        } else if path.extension().is_some_and(|e| e == "rs") {
            files.push(path);
        }
    }
}
