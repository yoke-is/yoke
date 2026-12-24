fn main() {
    // Compiled into auth.rs with option_env!, so a new value must rebuild it.
    println!("cargo:rerun-if-env-changed=YOKE_CLERK_ISSUER");
    println!("cargo:rerun-if-env-changed=YOKE_CLERK_CLIENT_ID");
    // The same for usage.rs.
    println!("cargo:rerun-if-env-changed=YOKE_POSTHOG_KEY");
    // Only PostHog's public project key may be compiled in, never a personal one (phx_).
    let key = std::env::var("YOKE_POSTHOG_KEY").unwrap_or_default();
    assert!(
        key.trim().is_empty() || key.trim().starts_with("phc_"),
        "YOKE_POSTHOG_KEY isn't a PostHog project key (they start with phc_)"
    );
    tauri_build::build()
}
