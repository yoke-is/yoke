//! Keyboard shortcuts in the native menus. The window reads the same table (src/shortcuts.json),
//! so a key and its menu item always agree; a menu pick reaches the window as a `shortcut` event.

use serde::Deserialize;
use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::{Manager, Runtime};

pub const EVENT: &str = "shortcut";
const PREFIX: &str = "shortcut:";

#[derive(Deserialize)]
pub struct Shortcut {
    pub id: String,
    pub accel: String,
    pub label: String,
    #[serde(default)]
    pub menu: Option<String>,
}

pub fn table() -> Vec<Shortcut> {
    serde_json::from_str(include_str!("../../src/shortcuts.json"))
        .expect("src/shortcuts.json is checked by its tests")
}

/// The keys the table gives `id`, in the menu's syntax.
pub fn accel(id: &str) -> Option<String> {
    table().into_iter().find(|s| s.id == id).map(|s| s.accel)
}

/// The shortcut a menu item stands for, if it is one of ours.
pub fn from_menu_id(id: &str) -> Option<&str> {
    id.strip_prefix(PREFIX)
}

fn items_for<R: Runtime>(app: &impl Manager<R>, menu: &str) -> tauri::Result<Vec<MenuItem<R>>> {
    table()
        .into_iter()
        .filter(|s| s.menu.as_deref() == Some(menu))
        .map(|s| {
            MenuItem::with_id(
                app,
                format!("{PREFIX}{}", s.id),
                &s.label,
                true,
                Some(&s.accel),
            )
        })
        .collect()
}

fn submenu<R: Runtime>(menu: &Menu<R>, title: &str) -> tauri::Result<Option<Submenu<R>>> {
    for item in menu.items()? {
        if let MenuItemKind::Submenu(s) = item {
            if s.text()? == title {
                return Ok(Some(s));
            }
        }
    }
    Ok(None)
}

/// Adds the shortcuts to macOS's default menus: File gets the project actions, a new Go menu
/// (before Window) the navigation, Help the shortcut sheet, and the app menu any item the table
/// places there, at `app_menu_at`.
pub fn add_to_menu<R: Runtime>(
    app: &impl Manager<R>,
    menu: &Menu<R>,
    app_menu_at: usize,
) -> tauri::Result<()> {
    if let Some(MenuItemKind::Submenu(first)) = menu.items()?.into_iter().next() {
        for (i, item) in items_for(app, "App")?.iter().enumerate() {
            first.insert(item, app_menu_at + i)?;
        }
    }
    if let Some(file) = submenu(menu, "File")? {
        let items = items_for(app, "File")?;
        for (i, item) in items.iter().enumerate() {
            file.insert(item, i)?;
        }
        file.insert(&PredefinedMenuItem::separator(app)?, items.len())?;
    }
    let go = Submenu::with_id(app, "go", "Go", true)?;
    for item in items_for(app, "Go")? {
        go.append(&item)?;
    }
    let at = menu.items()?.iter().position(
        |i| matches!(i, MenuItemKind::Submenu(s) if s.text().is_ok_and(|t| t == "Window")),
    );
    match at {
        Some(at) => menu.insert(&go, at)?,
        None => menu.append(&go)?,
    }
    let help = match submenu(menu, "Help")? {
        Some(help) => help,
        None => {
            let help = Submenu::with_id(app, "help", "Help", true)?;
            menu.append(&help)?;
            help
        }
    };
    for item in items_for(app, "Help")? {
        help.append(&item)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use muda::accelerator::{Accelerator, Modifiers};

    #[test]
    fn every_key_parses_and_uses_command_not_control() {
        for s in table().into_iter().filter(|s| s.accel != "Escape") {
            let key: Accelerator = s
                .accel
                .parse()
                .unwrap_or_else(|e| panic!("{}: {e}", s.accel));
            assert!(
                key.modifiers().contains(Modifiers::META),
                "{} lacks ⌘",
                s.accel
            );
            assert!(
                !key.modifiers()
                    .intersects(Modifiers::CONTROL | Modifiers::ALT),
                "{} uses ⌃ or ⌥",
                s.accel
            );
        }
    }

    #[test]
    fn menus_are_ones_this_file_places() {
        for s in table() {
            assert!(
                matches!(
                    s.menu.as_deref(),
                    None | Some("App" | "File" | "Go" | "Help")
                ),
                "{}: {:?}",
                s.id,
                s.menu
            );
        }
    }

    #[test]
    fn the_settings_item_takes_its_key_from_the_table() {
        assert_eq!(accel("settings").as_deref(), Some("Cmd+,"));
        // CmdOrCtrl would bind Control off macOS; the app's keys are Command only.
        assert!(!include_str!("lib.rs").contains("CmdOrCtrl"));
    }

    #[test]
    fn menu_ids_round_trip() {
        assert_eq!(from_menu_id("shortcut:next-project"), Some("next-project"));
        assert_eq!(from_menu_id("settings"), None);
    }
}
