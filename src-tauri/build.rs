fn main() {
    // Compiled into auth.rs with option_env!, so a new value must rebuild it.
    println!("cargo:rerun-if-env-changed=YOKE_CLERK_ISSUER");
    println!("cargo:rerun-if-env-changed=YOKE_CLERK_CLIENT_ID");
    // The same for usage.rs. Only an encrypted address may be compiled in.
    println!("cargo:rerun-if-env-changed=YOKE_EVENTS_URL");
    let url = std::env::var("YOKE_EVENTS_URL").unwrap_or_default();
    assert!(
        url.trim().is_empty() || url.trim().starts_with("https://"),
        "YOKE_EVENTS_URL isn't an https:// address"
    );
    tauri_build::build()
}
