import AppKit
import WebKit

// Real input into one tab: AppKit events handed to its window, which WebKit
// takes as a person's (event.isTrusted), with no pointer moving and no app
// coming in front. Points are the page's viewport in CSS px at zoom 1, as
// clientX and clientY count them. Each action ends with a press of F20, a
// key no Mac keyboard has, which the page counts (daemon/input.ts waits for
// it), as scripts/input's do.

private let modifierKeys: [String: (flag: NSEvent.ModifierFlags, code: UInt16)] = [
  "cmd": (.command, 55), "command": (.command, 55), "meta": (.command, 55),
  "shift": (.shift, 56),
  "option": (.option, 58), "opt": (.option, 58), "alt": (.option, 58),
  "ctrl": (.control, 59), "control": (.control, 59),
]

private func fn(_ k: Int) -> String { String(UnicodeScalar(UInt32(k))!) }

// Key codes and the characters AppKit gives each named key.
private let namedKeys: [String: (code: UInt16, chars: String)] = [
  "enter": (36, "\r"), "return": (36, "\r"), "tab": (48, "\t"), "space": (49, " "), "backspace": (51, "\u{7f}"),
  "escape": (53, "\u{1b}"), "esc": (53, "\u{1b}"), "delete": (117, fn(NSDeleteFunctionKey)),
  "home": (115, fn(NSHomeFunctionKey)), "end": (119, fn(NSEndFunctionKey)),
  "pageup": (116, fn(NSPageUpFunctionKey)), "pagedown": (121, fn(NSPageDownFunctionKey)),
  "arrowleft": (123, fn(NSLeftArrowFunctionKey)), "left": (123, fn(NSLeftArrowFunctionKey)),
  "arrowright": (124, fn(NSRightArrowFunctionKey)), "right": (124, fn(NSRightArrowFunctionKey)),
  "arrowdown": (125, fn(NSDownArrowFunctionKey)), "down": (125, fn(NSDownArrowFunctionKey)),
  "arrowup": (126, fn(NSUpArrowFunctionKey)), "up": (126, fn(NSUpArrowFunctionKey)),
  "f1": (122, fn(NSF1FunctionKey)), "f2": (120, fn(NSF2FunctionKey)), "f3": (99, fn(NSF3FunctionKey)), "f4": (118, fn(NSF4FunctionKey)),
  "f5": (96, fn(NSF5FunctionKey)), "f6": (97, fn(NSF6FunctionKey)), "f7": (98, fn(NSF7FunctionKey)), "f8": (100, fn(NSF8FunctionKey)),
  "f9": (101, fn(NSF9FunctionKey)), "f10": (109, fn(NSF10FunctionKey)), "f11": (103, fn(NSF11FunctionKey)), "f12": (111, fn(NSF12FunctionKey)),
]

// US-layout key codes of the character keys, and what those keys type with Shift.
private let charKeys: [Character: UInt16] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
  "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
  "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38,
  "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50, " ": 49,
]
private let shiftedChars: [Character: Character] = [
  "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
  "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
]

// What Command with a key does when the page lets it: Safari's Edit menu.
private let editCommands: [String: String] = [
  "a": "selectAll:", "c": "copy:", "x": "cut:", "v": "paste:", "z": "undo:", "Z": "redo:",
]

private func keyFor(_ ch: Character) -> (UInt16, NSEvent.ModifierFlags) {
  if let c = charKeys[ch] { return (c, []) }
  if ch.isUppercase, let lower = ch.lowercased().first, let c = charKeys[lower] { return (c, .shift) }
  if let base = shiftedChars[ch], let c = charKeys[base] { return (c, .shift) }
  return (0, [])
}

private let gapMs = 40.0

extension Host {
  func input(_ id: Int, _ tab: Tab, _ p: JSON) throws {
    let action = try string(p, "action")
    let done = { (result: JSON) in Wire.success(id, result) }
    tab.window.makeFirstResponder(tab.web)
    switch action {
    case "click":
      let at = try point(p, "x", "y")
      let count = p["count"] as? Int ?? 1
      guard (1...3).contains(count) else { throw CommandError("count must be 1, 2, or 3") }
      let right = (p["button"] as? String ?? "left") == "right"
      let hold = p["holdMs"] as? Double ?? gapMs
      guard hold >= 0, hold <= 10_000 else { throw CommandError("holdMs must be 0 to 10000") }
      mouse(tab, .mouseMoved, at)
      clicks(tab, at, right: right, hold: hold, n: 1, of: count) {
        self.mark(tab)
        done(["x": at.x, "y": at.y])
      }
    case "move":
      let at = try point(p, "x", "y")
      mouse(tab, .mouseMoved, at)
      done(["x": at.x, "y": at.y])
    case "drag":
      let from = try point(p, "x", "y")
      let to = try point(p, "toX", "toY")
      mouse(tab, .mouseMoved, from)
      mouse(tab, .leftMouseDown, from)
      drag(tab, from, to, step: 1) {
        self.mouse(tab, .leftMouseUp, to)
        self.mark(tab)
        done(["from": ["x": from.x, "y": from.y], "to": ["x": to.x, "y": to.y]])
      }
    case "key":
      let spec = try string(p, "key")
      try combo(tab, spec) {
        self.mark(tab)
        done(["key": spec])
      }
    case "type":
      let text = try string(p, "text")
      let gap = p["gapMs"] as? Double ?? gapMs
      guard gap >= 0, gap <= 1000 else { throw CommandError("gapMs must be 0 to 1000") }
      type(tab, Array(text), at: 0, gap: gap) {
        self.mark(tab)
        done(["typed": text.count])
      }
    case "paste":
      let text = try string(p, "text")
      // The clipboard is the user's and one for the whole Mac: a paste
      // still waiting gives it back before another takes it.
      restorePaste()
      let board = NSPasteboard.general
      let saved = (board.pasteboardItems ?? []).map { item in
        item.types.reduce(into: [NSPasteboard.PasteboardType: Data]()) { $0[$1] = item.data(forType: $1) }
      }
      board.clearContents()
      let item = NSPasteboardItem()
      item.setString(text, forType: .string)
      if let html = p["html"] as? String { item.setString(html, forType: .html) }
      if let tsv = p["tsv"] as? String { item.setString(tsv, forType: NSPasteboard.PasteboardType("public.utf8-tab-separated-values-text")) }
      board.writeObjects([item])
      let written = board.changeCount
      pasteSerial += 1
      let serial = pasteSerial
      pendingPaste = (tab.id, serial, { () -> Bool in
        guard board.changeCount == written else { return false }
        board.clearContents()
        let items = saved.map { types -> NSPasteboardItem in
          let i = NSPasteboardItem()
          for (type, data) in types { i.setData(data, forType: type) }
          return i
        }
        return items.isEmpty || board.writeObjects(items)
      })
      // As scripts/input's paste: the clipboard comes back within 7 s
      // whether or not pasteDone ever arrives.
      later(7000) { if self.pendingPaste?.serial == serial { self.restorePaste() } }
      try combo(tab, "cmd+v") {
        self.mark(tab)
        done(["awaitingCompletion": true])
      }
    case "pasteDone":
      guard pendingPaste?.tab == tab.id else { throw CommandError("no paste is waiting in this tab; the clipboard was given back already") }
      done(["pasted": true, "clipboardRestored": restorePaste()])
    default:
      throw CommandError("unknown input action \(action)")
    }
  }

  private func point(_ p: JSON, _ x: String, _ y: String) throws -> NSPoint {
    guard let px = p[x] as? Double, let py = p[y] as? Double, px.isFinite, py.isFinite else { throw CommandError("\(x) and \(y) must be numbers") }
    return NSPoint(x: px, y: py)
  }

  private func later(_ ms: Double, _ next: @escaping () -> Void) {
    DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000, execute: next)
  }

  // A viewport point (top-left origin) as the window's own, where AppKit
  // events carry it.
  private func mouse(_ tab: Tab, _ type: NSEvent.EventType, _ at: NSPoint, clicks: Int = 1) {
    let web = tab.web
    let location = web.convert(web.isFlipped ? at : NSPoint(x: at.x, y: web.bounds.height - at.y), to: nil)
    guard let e = NSEvent.mouseEvent(with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                     windowNumber: tab.window.windowNumber, context: nil, eventNumber: 0, clickCount: clicks,
                                     pressure: type == .leftMouseUp || type == .rightMouseUp || type == .mouseMoved ? 0 : 1) else { return }
    if type == .mouseMoved { web.mouseMoved(with: e) } else { tab.window.sendEvent(e) }
  }

  private func clicks(_ tab: Tab, _ at: NSPoint, right: Bool, hold: Double, n: Int, of count: Int, _ next: @escaping () -> Void) {
    mouse(tab, right ? .rightMouseDown : .leftMouseDown, at, clicks: n)
    later(hold) {
      self.mouse(tab, right ? .rightMouseUp : .leftMouseUp, at, clicks: n)
      guard n < count else { return next() }
      self.later(gapMs) { self.clicks(tab, at, right: right, hold: hold, n: n + 1, of: count, next) }
    }
  }

  // Twenty steps from one point to the other with the button held, as
  // sliders and drag handles expect.
  private func drag(_ tab: Tab, _ from: NSPoint, _ to: NSPoint, step: Int, _ next: @escaping () -> Void) {
    guard step <= 20 else { return next() }
    let f = CGFloat(step) / 20
    later(16) {
      self.mouse(tab, .leftMouseDragged, NSPoint(x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f))
      self.drag(tab, from, to, step: step + 1, next)
    }
  }

  private func key(_ tab: Tab, _ type: NSEvent.EventType, code: UInt16, flags: NSEvent.ModifierFlags, chars: String, plain: String? = nil) {
    guard let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                                   windowNumber: tab.window.windowNumber, context: nil, characters: chars,
                                   charactersIgnoringModifiers: plain ?? chars, isARepeat: false, keyCode: code) else { return }
    if type == .keyDown && flags.contains(.command) { _ = tab.web.performKeyEquivalent(with: e) } else { tab.window.sendEvent(e) }
  }

  // A key pressed and released with modifiers held: the modifiers go down
  // first and come up last, as on a keyboard, for pages that watch them.
  // A Command shortcut the page lets through does what Safari's Edit menu
  // does with it.
  private func press(_ tab: Tab, code: UInt16, mods: [(flag: NSEvent.ModifierFlags, code: UInt16)], chars: String, plain: String? = nil,
                     _ next: @escaping () -> Void) {
    var flags: NSEvent.ModifierFlags = []
    for m in mods {
      flags.insert(m.flag)
      key(tab, .flagsChanged, code: m.code, flags: flags, chars: "")
    }
    let command = flags.contains(.command) ? editCommands[flags.contains(.shift) ? (plain ?? chars).uppercased() : (plain ?? chars).lowercased()] : nil
    let finish = {
      self.key(tab, .keyUp, code: code, flags: flags, chars: chars, plain: plain)
      for m in mods.reversed() {
        flags.remove(m.flag)
        self.key(tab, .flagsChanged, code: m.code, flags: flags, chars: "")
      }
      next()
    }
    guard let command else {
      key(tab, .keyDown, code: code, flags: flags, chars: chars, plain: plain)
      return finish()
    }
    let wait = KeyWait { prevented in
      if !prevented {
        switch command {
        case "undo:": tab.web.undoManager?.undo()
        case "redo:": tab.web.undoManager?.redo()
        default: NSApp.sendAction(NSSelectorFromString(command), to: tab.web, from: nil)
        }
      }
      finish()
    }
    keyResults[tab.id] = wait
    // A document this app's script never ran in (a tab's first blank page)
    // reports nothing: its page had no handler to take the key either.
    later(1000) {
      guard self.keyResults[tab.id] === wait else { return }
      self.keyResults[tab.id] = nil
      wait.run(false)
    }
    key(tab, .keyDown, code: code, flags: flags, chars: chars, plain: plain)
  }

  func mark(_ tab: Tab) {
    let f20 = fn(NSF20FunctionKey)
    key(tab, .keyDown, code: 90, flags: [], chars: f20)
    key(tab, .keyUp, code: 90, flags: [], chars: f20)
  }

  // "Enter", "/", "A", "cmd+shift+z", "Cmd+K": inside a combo a letter names
  // its key in either case; alone, "A" types a capital. A trailing "+" is
  // the plus key.
  private func combo(_ tab: Tab, _ spec: String, _ next: @escaping () -> Void) throws {
    guard !spec.isEmpty else { throw CommandError("key needs a key") }
    let plus = spec.hasSuffix("+")
    var parts = (plus ? String(spec.dropLast()) : spec).split(separator: "+").map(String.init)
    let name = plus ? "+" : (parts.popLast() ?? "")
    var mods: [(flag: NSEvent.ModifierFlags, code: UInt16)] = []
    for part in parts {
      guard let m = modifierKeys[part.lowercased()] else { throw CommandError("unknown modifier \(part): use cmd, shift, option, or ctrl") }
      if !mods.contains(where: { $0.code == m.code }) { mods.append(m) }
    }
    if modifierKeys[name.lowercased()] != nil {
      throw CommandError("\(name) is a modifier, which presses nothing alone: name it with its key, like \(name.lowercased())+A")
    }
    if let named = namedKeys[name.lowercased()] {
      return press(tab, code: named.code, mods: mods, chars: named.chars, next)
    }
    guard name.count == 1, let ch = name.first else { throw CommandError("unknown key \(name)") }
    let alone = mods.isEmpty
    var code: UInt16 = 0
    if let c = charKeys[ch] {
      code = c
    } else if ch.isUppercase, let lower = ch.lowercased().first, let c = charKeys[lower] {
      code = c
      if alone { mods = [modifierKeys["shift"]!] }
    } else if let base = shiftedChars[ch], let c = charKeys[base] {
      code = c
      if !mods.contains(where: { $0.code == 56 }) { mods.insert(modifierKeys["shift"]!, at: 0) }
    } else if !alone {
      throw CommandError("unknown key \(name) in a combo")
    }
    let plain = String(ch).lowercased()
    press(tab, code: code, mods: mods, chars: alone ? String(ch) : plain, plain: plain, next)
  }

  // One character at a time, each as the character itself; line breaks
  // press Return and tabs press Tab.
  private func type(_ tab: Tab, _ text: [Character], at i: Int, gap: Double, _ next: @escaping () -> Void) {
    guard i < text.count else { return next() }
    let ch = text[i]
    let go = { self.later(gap) { self.type(tab, text, at: i + 1, gap: gap, next) } }
    switch ch {
    case "\n", "\r", "\r\n": press(tab, code: 36, mods: [], chars: "\r", go)
    case "\t": press(tab, code: 48, mods: [], chars: "\t", go)
    default:
      let (code, flags) = keyFor(ch)
      let mods = flags.contains(.shift) ? [modifierKeys["shift"]!] : []
      press(tab, code: code, mods: mods, chars: String(ch), go)
    }
  }
}
