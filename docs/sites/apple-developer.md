---
name: Apple Developer
hosts: developer.apple.com, icloud.developer.apple.com, appstoreconnect.apple.com, idmsa.apple.com
---
# Apple Developer, App Store Connect, and CloudKit

The user's developer account: identifiers and capabilities, the CloudKit console, and App Store Connect. He wants these done in the browser with his sign-in; do not stop at the sign-in page. Show him any change to production (a schema deploy, a capability) before you save it.

## Signing in
- Signed out, `appstoreconnect.apple.com` goes to `login?...&authResult=FAILED`, and developer.apple.com and the CloudKit console go to `idmsa.apple.com/IDMSWebAuth/signin?...`.
- The sign-in form sits in an embedded frame, `#aid-auth-widget-iFrame`: "Email or Phone Number" (`#account_name_text_field`), `Continue`, and `Sign in with Passkey` (`#swp`). `snapshot` shows the frame's fields with refs.
- With no existing session, use `passwords {do: "fill"}` to fill the email first. `Continue` shows the password field; fill again, then use `#sign-in`. Enter does not submit this form.
- If Apple asks for a code, use `{{code}}` in the verification field. If a passkey prompt comes up, take the password way instead (fill and `#sign-in`); `handoff` only if no password way exists.

## CloudKit console
- `https://icloud.developer.apple.com/dashboard/`. A "What's New" dialog comes up again and again (three times in one session): click `Continue to CloudKit Console` each time.
- Schema lives under `/dashboard/database/teams/<team>/containers/<container>/env...`. The "Add field" control is a span with no role (aria-label "Add field", `data-testid=add-new-field-button`). Snapshots give such a control a ref when it shows a hand cursor; if its line has none, click the selector `[data-testid=add-new-field-button]`. A field's type is a dropdown: `select` with its `option` (for example "Bytes").
- A new record type may not exist yet: a `wait` for its name will miss. Check the list before waiting.
- To publish: `Deploy Schema Changes…` shows the difference from Production; confirm, then read the Production schema back to verify.
- Without the browser, `xcrun cktool import-schema` does the same, but it needs a management token (`xcrun cktool get-teams` says "No management token found" until then). Create it in the console with his session and store it with `mem-secret set`; never print it.

## Identifiers
- `https://developer.apple.com/account/resources/identifiers/list`, then the App ID. Its `App Services` tab holds MusicKit and WeatherKit; tick the box, `Save`, `Confirm`, then reload to verify.
