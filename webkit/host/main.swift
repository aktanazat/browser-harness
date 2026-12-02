import AppKit

// Harness Browser: see Host.swift. Started by webkit/bridge.ts, which talks
// to it over stdin and stdout (Wire.swift).

Wire.start()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let menu = NSMenu()
let application = NSMenu(title: "Harness Browser")
application.addItem(withTitle: "Hide Harness Browser", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
menu.addItem(withTitle: "Harness Browser", action: nil, keyEquivalent: "").submenu = application
let edit = NSMenu(title: "Edit")
for (title, action, key) in [
  ("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
  ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a"),
] {
  edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
}
menu.addItem(withTitle: "Edit", action: nil, keyEquivalent: "").submenu = edit
let window = NSMenu(title: "Window")
window.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
menu.addItem(withTitle: "Window", action: nil, keyEquivalent: "").submenu = window
app.mainMenu = menu
app.windowsMenu = window
// Typed text lands as typed: WebKit would otherwise correct and replace it
// as the Mac's text settings say (on 10-07 Safari sent "resham" as "gresham").
UserDefaults.standard.register(defaults: [
  "WebContinuousSpellCheckingEnabled": false, "WebGrammarCheckingEnabled": false,
  "WebAutomaticSpellingCorrectionEnabled": false, "WebAutomaticTextReplacementEnabled": false,
  "WebAutomaticQuoteSubstitutionEnabled": false, "WebAutomaticDashSubstitutionEnabled": false,
  "WebAutomaticLinkDetectionEnabled": false,
])
let host = Host(ephemeral: CommandLine.arguments.dropFirst().contains("--ephemeral"))
Wire.listen(onClose: { host.cleanup() }) { id, method, params in host.handle(id, method, params) }
Wire.event("webkit:ready", ["userAgentApplication": Host.safariName()])
app.run()
