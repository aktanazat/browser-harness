---
name: Certn
hosts: certn.co
---
# Certn

## Applicant form
- The invite's sign-up page offers "Continue with Google". Pick the account the invite went to (his records and Gmail say which). A Google consent screen granting Certn access stays his.
- Leave the signature, region-specific acknowledgements, and final submission to the user. The acknowledgements may not appear until the notice has been read to the bottom.
- The address combobox uses Google Places. `real_input` shows its suggestions; choosing one fills the county, city, and ZIP. Add a unit separately if needed.
- The SSN field comes before Review & Submit. Fill it with `mem-secret run AKTAN_SSN -- browser type REF x --tab N --secret env --env AKTAN_SSN --origin https://<the form's origin>` (never printed).
