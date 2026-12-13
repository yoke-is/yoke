fn main() {
    // Compiled into auth.rs with option_env!, so a new value must rebuild it.
    println!("cargo:rerun-if-env-changed=YOKE_CLERK_ISSUER");
    println!("cargo:rerun-if-env-changed=YOKE_CLERK_CLIENT_ID");
    tauri_build::build()
}
