---
name: Garmin
hosts: garmin.com
---
# Garmin

Sign-in runs on sso.garmin.com for connect.garmin.com and the store.

## Password reset
- Ask the user before requesting a reset or committing a new password. The reset email contains a temporary password rather than a link; leave it to the user instead of extracting it with a script.
- After sign-in, Change Password has no current-password field.
- An email security code follows at "Enter security code". Click Next; Enter puts the code in the address bar.
