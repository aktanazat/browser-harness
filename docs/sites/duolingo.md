---
name: Duolingo
hosts: duolingo.com
---
# Duolingo

Password resets go by email; the web settings have no phone or authenticator two-factor.

## Password reset
- Ask the user before requesting a reset email or committing a new password.
- The FORGOT? link opens /forgot_password, which can bounce back to the home page within seconds; then refs go stale. Snapshot again before typing the email.
- The reset link arrives in Gmail within a minute and opens /reset_password.
- The reset form's two fields have no autocomplete marks. If the vault cannot identify them, hand off instead of rewriting the form. The confirmation is "Password Changed!".
