//! POSIX `sh` quoting. Every argument that reaches a shell (local `/bin/sh -s`
//! or a remote one over ssh) passes through `sh_quote`.

/// Quote `s` so that `/bin/sh` reads it back as exactly one word equal to `s`.
pub fn sh_quote(s: &str) -> String {
    if !s.is_empty()
        && s
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./=:,@+%".contains(c))
    {
        return s.to_string();
    }
    // Inside single quotes nothing is special except the closing quote, so a
    // literal ' becomes: close quote, escaped quote, reopen quote.
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Quote and join an argv into one shell command line.
pub fn sh_join<S: AsRef<str>>(argv: &[S]) -> String {
    argv.iter()
        .map(|a| sh_quote(a.as_ref()))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// Ask a real /bin/sh to print each word it parsed, NUL-separated.
    fn sh_words(line: &str) -> Vec<String> {
        let out = Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("for w in {line}; do printf '%s\\0' \"$w\"; done"))
            .env_clear()
            .output()
            .expect("run sh");
        assert!(out.status.success(), "sh failed: {out:?}");
        let mut words: Vec<String> = String::from_utf8(out.stdout)
            .unwrap()
            .split('\0')
            .map(str::to_string)
            .collect();
        words.pop();
        words
    }

    const NASTY: &[&str] = &[
        "plain",
        "",
        "it's",
        "'",
        "''",
        "'leading",
        "trailing'",
        "say \"hi\"",
        "$HOME",
        "${HOME}",
        "$(whoami)",
        "`whoami`",
        "line one\nline two",
        "\n",
        "tab\there",
        "back\\slash",
        "glob *",
        "semi; rm -rf /",
        "a && b || c",
        "-dash",
        "--",
        "émoji 🎉",
        "!history",
        "~tilde",
    ];

    #[test]
    fn simple_words_are_left_bare() {
        assert_eq!(sh_quote("kitchen"), "kitchen");
        assert_eq!(sh_quote("/usr/bin/ssh"), "/usr/bin/ssh");
        assert_eq!(sh_quote("--kitchen-id"), "--kitchen-id");
    }

    #[test]
    fn empty_string_is_an_empty_word() {
        assert_eq!(sh_quote(""), "''");
    }

    #[test]
    fn single_quote_is_escaped_outside_quotes() {
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
    }

    #[test]
    fn specials_are_single_quoted() {
        assert_eq!(sh_quote("$HOME"), "'$HOME'");
        assert_eq!(sh_quote("`id`"), "'`id`'");
        assert_eq!(sh_quote("a\"b"), "'a\"b'");
        assert_eq!(sh_quote("a\nb"), "'a\nb'");
    }

    #[test]
    fn every_nasty_string_round_trips_through_sh_alone() {
        for s in NASTY {
            assert_eq!(sh_words(&sh_quote(s)), vec![s.to_string()], "input {s:?}");
        }
    }

    #[test]
    fn joined_argv_round_trips_through_sh() {
        let argv: Vec<String> = NASTY.iter().map(|s| s.to_string()).collect();
        assert_eq!(sh_words(&sh_join(&argv)), argv);
    }

    #[test]
    fn double_quoting_survives_two_shells() {
        // A quoted line handed to `sh -c` as a quoted word (what nesting does).
        for s in NASTY {
            let inner = format!("printf '%s' {}", sh_quote(s));
            let out = Command::new("/bin/sh")
                .arg("-c")
                .arg(format!("/bin/sh -c {}", sh_quote(&inner)))
                .env_clear()
                .output()
                .unwrap();
            assert_eq!(String::from_utf8(out.stdout).unwrap(), *s, "input {s:?}");
        }
    }
}
