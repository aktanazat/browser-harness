---
name: Garmin
hosts: garmin.com
---
# Garmin

Sign-in runs on sso.garmin.com for connect.garmin.com and the store.

## Password reset
- Reset without asking when the vault has no working login; never rotate a working password unasked. The reset email contains a temporary password rather than a link: read it from the email inside a script without printing it, sign in with it, then change it with `passwords change`.
- After sign-in, Change Password has no current-password field.
- An email security code follows at "Enter security code". Click Next; Enter puts the code in the address bar.
