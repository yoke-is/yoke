fn main() {
    // Compiled into auth.rs with option_env!, so a new value must rebuild it.
    //
    // Xcode's Rust step gets only the variables the Tauri CLI passes on: a few of the system's,
    // and names starting with TAURI, WRY, CARGO_ or RUST_ (`env_vars` in tauri-cli 2.13.0's
    // src/mobile/mod.rs). So a build through `tauri ios build` takes each value from the same
    // name with TAURI_ in front.
    for name in ["YOKE_CLERK_ISSUER", "YOKE_CLERK_CLIENT_ID"] {
        let passed = format!("TAURI_{name}");
        println!("cargo:rerun-if-env-changed={name}");
        println!("cargo:rerun-if-env-changed={passed}");
        let set = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        if let Some(value) = set(name).or_else(|| set(&passed)) {
            println!("cargo:rustc-env={name}={value}");
        }
    }
    tauri_build::build()
}
