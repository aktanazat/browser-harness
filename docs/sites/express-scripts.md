---
name: Express Scripts
hosts: express-scripts.com
---
# Express Scripts

The pharmacy benefit site. Its password reset has no email-only route.

## Password reset
- www.express-scripts.com/recover/password asks for first name, last name, and date of birth, then a Member ID, SSN, or Rx number. Use the SSN from the vault: `mem-secret run AKTAN_SSN -- browser type REF x --tab N --secret env --env AKTAN_SSN --origin https://www.express-scripts.com` (never printed).
- The page can stop answering right after it opens ("did not answer in 5 s"). A `goto` to the same address and a retry worked.
