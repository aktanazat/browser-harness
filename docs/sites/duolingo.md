---
name: Duolingo
hosts: duolingo.com
---
# Duolingo

Password resets go by email; the web settings have no phone or authenticator two-factor.

## Password reset
- Reset without asking when the vault has no working login; never rotate a working password unasked.
- The FORGOT? link opens /forgot_password, which can bounce back to the home page within seconds; then refs go stale. Snapshot again before typing the email.
- The reset link arrives in Gmail within a minute and opens /reset_password.
- The reset form's two fields have no autocomplete marks. Set `autocomplete="new-password"` on both with `eval`, then `passwords change`. The confirmation is "Password Changed!".
