// The phone app is built for iOS (src/lib.rs); this binary only lets the crate build on a Mac.
fn main() {
    yoke_ios_lib::run()
}
