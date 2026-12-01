import AppKit

// Harness Browser: see Host.swift. Started by webkit/bridge.ts, which talks
// to it over stdin and stdout (Wire.swift).

Wire.start()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// Typed text lands as typed: WebKit would otherwise correct and replace it
// as the Mac's text settings say (on 10-07 Safari sent "resham" as "gresham").
UserDefaults.standard.register(defaults: [
  "WebContinuousSpellCheckingEnabled": false, "WebGrammarCheckingEnabled": false,
  "WebAutomaticSpellingCorrectionEnabled": false, "WebAutomaticTextReplacementEnabled": false,
  "WebAutomaticQuoteSubstitutionEnabled": false, "WebAutomaticDashSubstitutionEnabled": false,
  "WebAutomaticLinkDetectionEnabled": false,
])
let host = Host(ephemeral: CommandLine.arguments.dropFirst().contains("--ephemeral"))
Wire.listen { id, method, params in host.handle(id, method, params) }
Wire.event("webkit:ready", ["userAgentApplication": Host.safariName()])
app.run()
