# APNs registration

The app requests permission only after the relay accepts the signed-in account in its paired control room. Swift installs the APNs success/failure callbacks on Tao's delegate without replacing existing methods. Registration is asynchronous, single-flight and bounded to 30 seconds. Permission denial, registration errors and missing signing capability leave the relay connection usable; returning to the foreground retries through a new relay hello.

The full hex device token passes to Rust, which sends the authenticated `POST /api/rooms/<room>/devices` with the system device name and APNs environment. Only the returned id and its room/relay are kept in the Keychain. Tokens, room keys and authorization values are never emitted to the page or logged. HTTP redirects are disabled and registry requests time out after five seconds.

Unpair invalidates pending registrations and forgets the local pairing immediately. Deletion of the old device is best effort off the UI thread; 404 is already removed. A POST finishing after Unpair is revoked rather than saved. Registry mutations are serialized; delayed cleanup preserves a renewed same-room registration. Sign-out also invalidates pending work and revokes the saved device before dropping the account.

`Info.ios.plist` explicitly selects `sandbox`. A production signing build must change `YokeAPNsEnvironment` to `production` together with its production `aps-environment` entitlement. This change does not provision Apple credentials or enable live push. Unsigned simulator builds cannot prove APNs delivery; that check remains separate.

The iOS workflow runs Swift permission/callback tests on a simulator, Rust tests against a fake registry, and captures the unsigned app shell. The Swift tests never call APNs or display a permission prompt.
