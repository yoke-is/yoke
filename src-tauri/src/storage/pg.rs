//! One connection format, credential and schema for every selected component.
//! SQL identifiers are constants. Project and record keys are always parameters.
use super::*;
use postgres::{
    config::{Host, SslMode},
    Client, Config,
};
use postgres_native_tls::MakeTlsConnector;
use std::time::Duration;

pub(super) fn failure(_: postgres::Error) -> BridgeError {
    refused("Postgres couldn’t complete the request. Check the connection and access to the yoke schema.")
}

pub(super) fn config(url: &str) -> Result<Config> {
    let invalid = || refused("Enter a Postgres URL with a username, password, host and database.");
    if !url.starts_with("postgresql://") && !url.starts_with("postgres://") {
        return Err(invalid());
    }
    let mut cfg = url.parse::<Config>().map_err(|_| invalid())?;
    let [Host::Tcp(host)] = cfg.get_hosts() else {
        return Err(invalid());
    };
    if host.is_empty()
        || cfg.get_user().is_none_or(str::is_empty)
        || cfg.get_password().is_none_or(<[u8]>::is_empty)
        || cfg.get_dbname().is_none_or(str::is_empty)
        || !cfg.get_hostaddrs().is_empty()
        || cfg.get_options().is_some()
    {
        return Err(invalid());
    }
    // A loopback development database may explicitly disable TLS. Never
    // downgrade a remote connection, even for a URL with sslmode=prefer.
    let local = host
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback());
    if cfg.get_ssl_mode() == SslMode::Disable {
        if !local {
            return Err(refused("Use TLS for a remote Postgres database."));
        }
    } else {
        cfg.ssl_mode(SslMode::Require);
    }
    cfg.connect_timeout(Duration::from_secs(6))
        .options("-c statement_timeout=10000 -c lock_timeout=5000 -c search_path=pg_catalog");
    Ok(cfg)
}

pub(super) fn connect(dir: &Path, c: &Credentials) -> Result<Client> {
    running(dir)?;
    let tls = native_tls::TlsConnector::new()
        .map_err(|_| refused("Yoke couldn’t start a secure Postgres connection."))?;
    config(&c.database)?
        .connect(MakeTlsConnector::new(tls))
        .map_err(failure)
}

pub(super) fn prepare(dir: &Path, c: &Credentials, plan: Plan) -> Result<()> {
    let mut db = connect(dir, c)?;
    let mut tx = db.transaction().map_err(failure)?;
    tx.batch_execute("CREATE SCHEMA IF NOT EXISTS yoke")
        .map_err(failure)?;
    if plan.tasks == Tasks::Postgres {
        tx.batch_execute("CREATE TABLE IF NOT EXISTS yoke.tasks (
            project_id text NOT NULL, id text NOT NULL DEFAULT 'pg-' || replace(gen_random_uuid()::text,'-',''),
            task jsonb NOT NULL, comments jsonb NOT NULL DEFAULT '[]', PRIMARY KEY(project_id,id)
        )").map_err(failure)?;
    }
    if plan.memories == Memories::Postgres {
        tx.batch_execute("CREATE TABLE IF NOT EXISTS yoke.memories (
            project_id text NOT NULL, key text NOT NULL, body text NOT NULL, PRIMARY KEY(project_id,key)
        )").map_err(failure)?;
    }
    if plan.chat == Chat::Postgres {
        tx.batch_execute("CREATE TABLE IF NOT EXISTS yoke.chat (
            project_id text NOT NULL, byte_offset bigint NOT NULL, events bytea NOT NULL, PRIMARY KEY(project_id,byte_offset)
        )").map_err(failure)?;
    }
    running(dir)?;
    tx.commit().map_err(failure)
}
