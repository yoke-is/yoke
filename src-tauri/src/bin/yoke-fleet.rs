//! Every Mac's state in one place, for the lead to send work to the Mac with room: each Mac's
//! working, idle and blocked agents, its room for more, its queued tickets and the tasks its
//! agents hold. Read-only, over the connections the app already has to each Mac.
//!
//! Usage: yoke-fleet [--json]

use yoke_lib::bridge::KitchenBridge;
use yoke_lib::fleet;
use yoke_lib::stop::Stop;
use yoke_lib::store::Store;

fn main() {
    let json = match std::env::args().nth(1).as_deref() {
        None => false,
        Some("--json") => true,
        Some(_) => fail("usage: yoke-fleet [--json]"),
    };
    let store = Store::new(Store::app_dir());
    if Stop::load(store.dir()).is_stopped() {
        fail("Everything is stopped: Resume in Yoke before reading the fleet.");
    }
    let bridge = KitchenBridge::open(store);
    let macs = fleet::read(&fleet::Live(&bridge)).unwrap_or_else(|e| fail(&e));
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&macs).expect("fleet as JSON")
        );
    } else {
        print!("{}", fleet::text(&macs));
    }
}

fn fail(why: &str) -> ! {
    eprintln!("yoke-fleet: {why}");
    std::process::exit(2)
}
