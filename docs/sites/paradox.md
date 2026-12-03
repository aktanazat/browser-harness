---
name: Paradox
hosts: paradoxplaza.com, paradoxinteractive.com
---
# Paradox

Paradox Interactive accounts sign in on login.paradoxplaza.com; the login is saved under that host.

## Password reset
- Reset without asking when the vault has no working login; never rotate a working password unasked.
- accounts.paradoxplaza.com/reset-password emails a link to beta-accounts.paradoxinteractive.com/reset.
- The reset form's password field has no autocomplete mark, and the reset is on a different domain from the saved login. Set `autocomplete="new-password"` on it with `eval`, then call `passwords change` with `site` login.paradoxplaza.com. Do not change a different vault entry.

## Deleting the account
- Only by a support.paradoxplaza.com ticket, "GDPR - Account Deletion", sent while signed in.
