fn main() {
    // Compiled into auth.rs and usage.rs with option_env!, so a new value must rebuild them.
    settings();
    tauri_build::build()
}

/// The settings src/auth.rs and src/usage.rs compile in. The Tauri CLI runs Xcode's build without them (it passes
/// on only variables named TAURI…, CARGO_… and the like), so there they come from the file
/// scripts/ios-project.sh leaves; the environment wins where it has one.
fn settings() {
    const FILE: &str = "gen/apple/sign-in.env";
    // An empty file is watched too: it may be filled next time. Naming a file that isn't there
    // would rebuild the app every time.
    let read = std::fs::read_to_string(FILE);
    let saved = read.as_deref().unwrap_or_default();
    if read.is_ok() {
        println!("cargo:rerun-if-changed={FILE}");
    }
    for name in [
        "YOKE_CLERK_ISSUER",
        "YOKE_CLERK_CLIENT_ID",
        "YOKE_IOS_HTTPS_CALLBACK",
        "YOKE_IOS_EVENTS_URL",
    ] {
        println!("cargo:rerun-if-env-changed={name}");
        let kept = saved
            .lines()
            .find_map(|l| l.strip_prefix(name)?.strip_prefix('='));
        if let Some(value) = std::env::var(name).ok().or(kept.map(String::from)) {
            // Only an encrypted address may be compiled in.
            assert!(
                name != "YOKE_IOS_EVENTS_URL"
                    || value.trim().is_empty()
                    || value.trim().starts_with("https://"),
                "YOKE_IOS_EVENTS_URL isn't an https:// address"
            );
            println!("cargo:rustc-env={name}={value}");
        }
    }
}
