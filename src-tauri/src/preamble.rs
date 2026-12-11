//! The versioned block Yoke puts in front of every message to a sous. It tells
//! the sous where to write its reply file (see `bridge::poll_replies`).

pub const VERSION: u32 = 1;
const TEMPLATE: &str = include_str!("../preamble/v1.md");

/// The full ticket text for message `id` from `user`.
pub fn render(id: &str, user: &str, text: &str) -> String {
    let user = if user.trim().is_empty() { "the user" } else { user.trim() };
    // Substitute the message last so its text can't be re-expanded.
    TEMPLATE
        .replace("{{id}}", id)
        .replace("{{user}}", user)
        .replace("{{text}}", text.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_reply_file_and_version() {
        let t = render("01JTEST", "Pat", "hello");
        assert!(t.starts_with("[Yoke preamble v1 · message 01JTEST]"));
        assert!(t.contains("~/.yoke/replies/01JTEST.md"));
        assert!(t.contains("01JTEST.md.tmp"));
        assert!(t.contains("from Pat"));
        assert!(t.ends_with("hello\n"));
    }

    #[test]
    fn message_text_is_not_template_expanded() {
        let t = render("01J", "Pat", "literal {{id}} and {{user}}");
        assert!(t.ends_with("literal {{id}} and {{user}}\n"));
    }

    #[test]
    fn blank_user_falls_back() {
        assert!(render("01J", " ", "x").contains("from the user,"));
    }

    #[test]
    fn version_matches_template_header() {
        assert!(TEMPLATE.contains(&format!("Yoke preamble v{VERSION} ")));
    }
}
