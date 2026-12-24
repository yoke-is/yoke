# Connecting a worker Mac: first contact and its security

Builds on [worker setup](worker-setup.md) and node pairing (`src-tauri/src/machines.rs`).

## Where it stops today

Discovery already works: Settings → Macs → Add a Mac lists the Macs on this network that have Remote Login on, found with `dns-sd` (`src-tauri/src/nearby.rs`). Everything after that runs over Yoke's SSH bridge, which always passes `BatchMode=yes` and `StrictHostKeyChecking=yes` (`ssh_args` in `src-tauri/src/bridge.rs`). Neither can be answered from a window, so a Mac this Mac has never reached fails in one of two ways:

1. **Unknown host key.** ssh has no saved key for that Mac. Yoke says to connect once in Terminal and accept the key (`host_key_unconfirmed`).
2. **No authorized key.** The worker's account doesn't list this Mac's public key in `~/.ssh/authorized_keys`, so ssh can't log in without a password. Yoke shows ssh's `Permission denied` and the person has to run `ssh-copy-id` (and maybe `ssh-keygen`) in Terminal.

Both are one-time steps. They are the only reason a person needs Terminal to add a worker Mac.

## What Yoke does

Both steps happen in the window (`src-tauri/src/first_contact.rs`), run before **Check this Mac**, without making the connection any weaker than the Terminal path it replaces.

### 1. Confirm the Mac's identity (host key)

- Yoke reads the key the Mac offers with `ssh-keyscan` (ed25519 first), at the host name and port ssh's own config gives for the address `dns-sd` resolved or the one typed (`ssh -G`), and saves it under the name ssh checks (`[name]:port` off port 22, or the config's `HostKeyAlias`). A Mac the config reaches through `ProxyJump` or `ProxyCommand` gets no Trust button, since keyscan would read some other machine's key: the window shows one copyable command (`ssh <address> true`) so ssh itself shows the key and asks, then Check again. (Yoke reads `ssh -G` without the bridge's own `-o` options, which don't choose a proxy; a `Match exec` block that does is the limit.) Nothing is logged in to.
- The window shows the Mac's name, its address and the key's SHA256 fingerprint. It says plainly that this is the step that proves the Mac answering is the person's own, and how to check the fingerprint on that Mac.
- The window also shows the read-only command that prints the same fingerprint on that Mac (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`), with a copy button.
- Only when the person presses **Trust this Mac**, and only if the Mac still offers a key with the fingerprint they were shown, does Yoke add one plain line for that name to the first known_hosts file ssh's config names (`UserKnownHostsFile`, `~/.ssh/known_hosts` by default). It doesn't change ssh's settings, and a config that sets that to `none` gets no Trust.
- When the key a Mac offers is already trusted here under another name (saved for its Tailscale address, say, while Yoke now reaches it by its `.local` name), the window says so and names where it is saved: a host name when one holds it, else the pattern that does ("for addresses matching `*.lan`"), else "a name ssh keeps hashed". A line whose names are all negated (`!old-mini`) trusts no host, so it doesn't count, and neither does a pattern in a list that leaves this Mac out (`*.local,!mini.local`). It still shows the fingerprint and the command to check it on that Mac. It counts only when the offered key's type and whole key equal a line, under any name, in a file ssh reads; a `@revoked` line for that key means it is trusted nowhere, a known_hosts file that exists but can't be read means Yoke can't rule one out, so it counts as not trusted, and a `@cert-authority` line doesn't count. A different key under the other name changes nothing. Trust still waits for the press and adds the one line for the new name, and Undo takes back only that line. What a matching key proves, and what it doesn't: ssh authenticates a host by its key alone, so the machine answering holds the private key of the host this Mac already trusts under that name, as strong as the earlier confirmation of that host. It doesn't prove that host is the Mac the person picked (another trusted machine could answer Bonjour for it), so the window names the other name and leaves that judgement, and the press, to the person.
- A Mac that offers a key marked `@revoked` in a file ssh reads, under any name (its own included, where it would otherwise read as a changed key), gets no Trust, even when another of those files can't be read: the window says the key is revoked on this Mac and to find out why first, and Trust refuses it too, so a window drawn before the revocation can't save it. A key on the ssh config's own list of revoked keys (`RevokedHostKeys`) counts the same, and so does one ssh itself reports as revoked when Yoke can't read the Mac's keys. The password step makes the same check (step 2). ssh applies a revocation only to the names it lists; Yoke is stricter, since a revoked key is the sign that someone took it out of trust.
- A Mac whose key *changed* is still refused, wherever ssh keeps the old key: Yoke looks for one under that name in every file `ssh -G` lists (`UserKnownHostsFile` and `GlobalKnownHostsFile`, where a managed Mac may keep them), with the existing help (`remoteAccessHelp.ts`). Yoke never replaces or removes a saved key, so `StrictHostKeyChecking=yes` keeps holding for every later call.
- Undo removes the line Yoke added, and only that line, from the file it went in (`ssh-keygen -R` is not used, since it would also remove lines the person added). Once that line is gone (removed by hand, or hashed by `ssh-keygen -H`), Undo isn't offered and changes nothing. The add and the undo are lines in the worker setup log. Undo rewrites the file, so a line another ssh adds in the same instant can be lost; that is the known limit.

This is the trust-on-first-use step ssh asks for in Terminal ("Are you sure you want to continue connecting?"), shown with the same fingerprint. Someone else on the network who answers Bonjour with the person's Mac's name could still offer their own key. The fingerprint check is the defence, and the window asks for it, exactly as ssh does. Bonjour names aren't authenticated, so the window always shows the address next to the name.

### 2. Let this Mac log in (authorized key)

- If this Mac's account has no SSH key, Yoke makes one with `ssh-keygen -t ed25519` at ssh's default path, with no passphrase, as `ssh-keygen` itself suggests. It never overwrites an existing key. The window says so before the password is typed. The new key stays when the steps are undone: it is this Mac's ordinary SSH key, which other tools may come to use, so the log records that it was made and the person deletes it if they want.
- Yoke asks for the password of the account on the worker Mac in a password field in the window. The password goes only to the local `ssh` process: its `SSH_ASKPASS` helper, made in a private temporary folder for this one login, reads it from a named pipe that Yoke writes it to, so it is never in a file, an argument, an environment variable, a log or a reply to the window. The folder is deleted when the login ends, and Yoke's own copies of the password are wiped from memory (`zeroize`) when the step ends; the copies the window's JavaScript and Tauri's message decoding make on the way in are beyond Yoke's reach to wipe. The password field is cleared once sent.
- That login reads no ssh config (`-F /dev/null`). It takes only the account, host name, port and personal known_hosts files that `ssh -G` reports for the Mac, what this Mac has marked revoked, and the host key alias Yoke reached it by (else the one `ssh -G` reports). It checks the host key strictly against those files, and ignores this Mac's shared list (`GlobalKnownHostsFile=/dev/null`), except for the keys it revokes. Any other option in the config, such as a `ProxyCommand`, doesn't apply to it. A Mac that offers a key revoked here, under any name, gets no password step, and Yoke refuses the password for it. The login checks again for itself, since a machine can offer one key when asked and another at the login: Yoke gives ssh every key a known_hosts file here marks `@revoked`, for every name, and the config's `RevokedHostKeys` list, so ssh ends that login before any password. Yoke asks `ssh -G` with the arguments its own connection uses, and also for the Mac's other names (the one typed, its short and `.local` names, and the one its key is saved under): a revocation the config sets for any of them counts. While a known_hosts file that exists can't be read, Yoke can't rule a revocation out, so it asks for no password, names the file, and points to **I'll set up the key myself**. A Mac that already lets this Mac's key in needs no password and isn't checked again; ssh's own rules apply to it. Before using the password, Yoke refuses a Mac the config reaches through another machine, and one whose key isn't in those personal files; both are pointed to **I'll set up the key myself**.
- Over that connection Yoke appends this Mac's public key to the worker's `~/.ssh/authorized_keys`, creating the file with mode 600 when needed and starting a new line when the file lacks a final newline, with `yoke-worker-setup` as the line's comment. It removes nothing.
- Before it changes anything there, Yoke checks it can write its log. If the login drops after the script may have run, Yoke asks over the key login whether the line is there: a key that now logs in wasn't working before, so it records the add as its own. A Mac that doesn't take passwords over SSH gets **I'll set up the key myself**, which goes on to setup's own check.
- Yoke records the add only when its script there says it appended the line; a line already there (from an earlier setup, or the person) is never claimed, so no undo removes it. When ssh here still can't log in afterwards (ssh offers another key, or that Mac refuses keys over its folders' permissions or asks for more than a key), Yoke says so instead of asking for the password again.
- **Remove this Mac's key there** removes that line over SSH, writing through the file so a symlinked `authorized_keys`, its owner and mode stay, and leaving it untouched when it can't be read in full (neither undo is offered while the last check found that Mac's workers running, since they need both); Yoke checks the logged line is still exactly what it writes before putting it in a script there, and **Forget this Mac's key** removes the known_hosts line; only the newest step's undo shows, since removing the key there needs the trusted host key, so Forget comes once the key there is gone. A worker that can no longer be reached keeps its known_hosts line until the person removes it, since Yoke would need that key to take its own line back there. The add, and its undo, are lines in the worker setup log, with the Mac and the key's fingerprint, never the password.
- From then on every call is the existing `BatchMode=yes` bridge with no password.

A person who prefers their own key setup can skip this and type `name@address`, as today.

### 3. After that

Node pairing (`machines.rs`) and worker setup run unchanged. The node pins its own key on first answer, so a later impersonation of the Mac needs both its SSH host key and its node key.

## What this changes in "What leaves the Mac"

Nothing leaves the person's Macs. The password stays between the window and the local ssh process, and the public key goes only to the worker Mac over SSH. AGENTS.md's Worker setup line says so.

## Stop and global rules

- Both steps refuse while everything is stopped (global Stop).
- Both are host-only commands (`HOST_ONLY`), since a guest has no SSH bridge.
- Neither starts or nudges an agent.

## Not in this change

- **Tailscale peers.** `tailscale status --json` could list the person's other Macs off this network. That is a new discovery source with its own trust questions: Tailscale names are authenticated by the tailnet, so the host-key check could lean on it. It is filed as its own task. Typing the Tailscale name works today.
- **Wording when a connection fails, and Remote Login help**: yoke-e26bf.5.
- **The dotted "+ Add a worker Mac" box**: yoke-e26bf.1. This flow opens from it once that lands.
