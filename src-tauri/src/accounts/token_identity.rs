//! Whose sign-in each account's token is from, kept so a renewal by someone else never passes for
//! it. Claude can't name who a token belongs to, so kitchen takes an account's word for it: the
//! `identity` in its `kitchen.json` entry, any text that changes when the login does. Yoke's is
//! the account's id and the number of the sign-in that made the token, never who that was.
//!
//! The record is written before a new token is, and `kitchen.json` follows it, so whatever moment
//! Yoke is cut off at, a token that may have changed is never under the old identity.

use super::*;
use crate::account_launch::set_kitchen_identity;

/// The sign-in an account's token is from.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct TokenSignIn {
    /// Never used twice, so one lost with this record (an older Yoke drops it when it saves the
    /// accounts) can't come back for another login.
    number: String,
    /// Who signed in, when Claude's own record of that sign-in said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    who: Option<Identity>,
    /// The next sign-in's number, from before its token is saved until Yoke has settled whose it
    /// is. Left here when that was cut off: the token can be either one's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    renewing: Option<String>,
}

impl TokenSignIn {
    /// The sign-in behind the token `acc` has now. Its folder names who that was only when
    /// signing in made the folder (not for one that took a token later) and the token was never
    /// renewed, which older Yokes did without recording who signed in.
    fn first(store: &Store, acc: &Account) -> TokenSignIn {
        let own = acc.keychain && !acc.keeps_folder && !renewed_before(store, &acc.id);
        TokenSignIn {
            number: new_id(),
            who: own.then(|| claude_identity_in(acc, &home())).flatten(),
            renewing: None,
        }
    }

    fn identity(&self, id: &str) -> String {
        match &self.renewing {
            Some(next) => format!("yoke:{id}:{next}:being renewed"),
            None => format!("yoke:{id}:{}", self.number),
        }
    }

    /// The new token is saved, and `got` signed in for it: the same login keeps its number.
    fn settle(&mut self, got: Option<Identity>) {
        let next = self.renewing.take().unwrap_or_else(new_id);
        match (&mut self.who, got) {
            (Some(who), Some(got)) if who.same(&got) => {
                who.account = who.account.take().or(got.account);
                who.org = who.org.take().or(got.org);
            }
            (who, got) => {
                self.number = next;
                *who = got;
            }
        }
    }
}

/// Whether account `id`'s token was ever renewed; yes when the log can't be read.
fn renewed_before(store: &Store, id: &str) -> bool {
    match std::fs::read_to_string(store.dir().join(TOKEN_LOG)) {
        Ok(log) => log
            .lines()
            .any(|l| l.contains(id) && l.contains("renew token")),
        Err(e) => e.kind() != io::ErrorKind::NotFound,
    }
}

/// Record the sign-in behind a token account's token, if `a` has none.
fn record<'a>(store: &Store, a: &'a mut Accounts, acc: &Account) -> &'a mut TokenSignIn {
    a.sign_ins
        .entry(acc.id.clone())
        .or_insert_with(|| TokenSignIn::first(store, acc))
}

/// The `identity` for `acc`'s entry in `kitchen.json` when that runs on its token. A login in a
/// folder needs none: Claude names it itself.
pub fn token_identity(store: &Store, acc: &Account) -> io::Result<String> {
    let _g = store.lock();
    let mut a = load(store)?;
    let recorded = a.sign_ins.contains_key(&acc.id);
    let identity = record(store, &mut a, acc).identity(&acc.id);
    // Not for an account removed meanwhile: who signed in goes with it.
    if !recorded && a.accounts.iter().any(|x| x.id == acc.id) {
        write_json(&store.dir().join(FILE), &a)?;
    }
    Ok(identity)
}

/// Give every entry that runs on a token in `kitchen.json` its identity: one from an older Yoke has
/// none, and a renewal cut off partway may not have reached it.
pub fn identify_tokens(store: &Store, kitchen_root: &Path) {
    for acc in saved(store).unwrap_or_default() {
        if let Err(e) = set_kitchen_identity(store, kitchen_root, &acc) {
            eprintln!("accounts: saying whose token an account holds: {e}");
        }
    }
}

/// Change the record of `acc`'s sign-in, then its `kitchen.json` entry to match.
fn change(
    store: &Store,
    kitchen_root: &Path,
    acc: &Account,
    to: impl FnOnce(&mut TokenSignIn),
) -> io::Result<()> {
    {
        let _g = store.lock();
        let mut a = load(store)?;
        if !a.accounts.iter().any(|x| x.id == acc.id) {
            return Err(io::ErrorKind::NotFound.into()); // removed meanwhile
        }
        to(record(store, &mut a, acc));
        write_json(&store.dir().join(FILE), &a)?;
    }
    set_kitchen_identity(store, kitchen_root, acc).map_err(|e| {
        io::Error::other(format!(
            "Yoke couldn't update {}. Check that it is valid JSON and that you can change it, \
             then try again. ({e})",
            kitchen_root.join("kitchen.json").display()
        ))
    })
}

/// Save account `id`'s new token with `save`, from the sign-in Claude recorded in the folder
/// `signed_in`. `filed` says when the Keychain last took a token for it.
pub(crate) fn file_token(
    store: &Store,
    kitchen_root: &Path,
    id: &str,
    signed_in: &Path,
    save: impl FnOnce() -> io::Result<()>,
    filed: impl Fn() -> Option<Option<i64>>,
) -> io::Result<()> {
    let acc = find(store, id)?;
    let before = filed();
    let mut was = None;
    let mut renewing = change(store, kitchen_root, &acc, |s| {
        was = Some(s.clone());
        s.renewing = Some(new_id());
    });
    // For `renewed_before`, should this be cut off and an older Yoke then drop the record, and
    // for `drop_leftover_tokens`, should the account be gone by then.
    if renewing.is_ok() {
        let action = if acc.keychain {
            "renew token started"
        } else {
            SAVE_STARTED
        };
        renewing = log_unless_removed(store, id, &acc.label, action);
    }
    // The Keychain's own write can outlast a power cut that these, not yet on the disk, don't.
    let ours = [FILE, TOKEN_LOG].map(|f| store.dir().join(f));
    for file in ours.into_iter().chain([kitchen_root.join("kitchen.json")]) {
        if let (Ok(()), Ok(f)) = (&renewing, std::fs::File::open(file)) {
            renewing = f.sync_all();
        }
    }
    let put_back = || {
        if let Some(was) = was {
            if let Err(e) = change(store, kitchen_root, &acc, |s| *s = was) {
                eprintln!("accounts: taking back a renewal that didn't start: {e}");
            }
        }
    };
    if let Err(e) = renewing {
        put_back();
        return Err(e);
    }
    if let Err(e) = save() {
        // The Keychain dates each token it takes: the same date is the old token.
        if matches!(before, Some(Some(_))) && filed() == before {
            put_back();
        }
        return Err(e);
    }
    let folder = Account {
        dir: signed_in.to_string_lossy().into(),
        ..acc.clone()
    };
    let got = claude_identity_in(&folder, &home());
    if let Err(e) = change(store, kitchen_root, &acc, |s| s.settle(got)) {
        // The new token works, but still counts as being renewed, as after a cut-off here.
        eprintln!("accounts: recording whose renewed token an account holds: {e}");
    }
    Ok(())
}

#[cfg(test)]
mod tests;
