fn main() {
    // Compiled into auth.rs with option_env!, so a new value must rebuild it.
    println!("cargo:rerun-if-env-changed=YOKE_CLERK_ISSUER");
    println!("cargo:rerun-if-env-changed=YOKE_CLERK_CLIENT_ID");
    // The same for usage.rs.
    println!("cargo:rerun-if-env-changed=YOKE_POSTHOG_KEY");
    tauri_build::build()
}
