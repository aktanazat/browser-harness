import AppKit
import WebKit

// Real input into one tab: AppKit events handed to its window, which WebKit takes as a person's (event.isTrusted), with no.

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
  return (UInt16.max, [])
}

private let gapMs = 40.0

// Where each tab's mouse is, by tab id, and whether its left button is held
// down (press, move, release): a slider moves with the button held across
// calls, so a screenshot can measure the gap before the release.
private var pointers: [String: (at: NSPoint, down: Bool)] = [:]

// The farthest one step of a held move goes, in points; steps go a frame apart, as a hand drags.
private let stepPoints = 10.0
private let stepMs = 16.0

extension Host {
  func input(_ id: Int, _ tab: Tab, _ p: JSON) {
    tab.inputQueue.append((id, p))
    drainInput(tab)
  }

  func cancelInput(_ tab: Tab) {
    if let id = tab.activeInput { Wire.failure(id, "the tab closed") }
    tab.activeInput = nil
    for request in tab.inputQueue { Wire.failure(request.id, "the tab closed") }
    tab.inputQueue.removeAll()
    pointers[tab.id] = nil
  }

  private func drainInput(_ tab: Tab) {
    while tab.activeInput == nil, !tab.inputQueue.isEmpty {
      let (id, params) = tab.inputQueue.removeFirst()
      tab.activeInput = id
      do {
        try runInput(tab, params) { result in
          guard tab.activeInput == id else { return }
          tab.activeInput = nil
          Wire.success(id, result)
          DispatchQueue.main.async { self.drainInput(tab) }
        }
        return
      } catch {
        tab.activeInput = nil
        Wire.failure(id, (error as? CommandError)?.message ?? error.localizedDescription)
      }
    }
  }

  private func runInput(_ tab: Tab, _ p: JSON, done: @escaping (JSON) -> Void) throws {
    let action = try string(p, "action")
    tab.window.makeFirstResponder(tab.web)
    switch action {
    case "click":
      let at = try point(p, "x", "y")
      let count = p["count"] as? Int ?? 1
      guard (1...3).contains(count) else { throw CommandError("count must be 1, 2, or 3") }
      let right = (p["button"] as? String ?? "left") == "right"
      let hold = p["holdMs"] as? Double ?? 10
      guard hold >= 0, hold.isFinite else { throw CommandError("holdMs must be a number of ms, 0 or more") }
      mouse(tab, .mouseMoved, at)
      pointers[tab.id] = (at, false)
      clicks(tab, at, right: right, hold: hold, n: 1, of: count) {
        self.mark(tab)
        done(["x": at.x, "y": at.y])
      }
    case "press":
      let at = try point(p, "x", "y")
      if pointers[tab.id]?.down == true { throw CommandError("the mouse button is already held down in this tab: release it first") }
      mouse(tab, .mouseMoved, at)
      mouse(tab, .leftMouseDown, at)
      pointers[tab.id] = (at, true)
      mark(tab)
      done(["x": at.x, "y": at.y, "down": true])
    case "move":
      let to = try point(p, "x", "y")
      let from = pointers[tab.id] ?? (to, false)
      let steps = max(1, Int((hypot(to.x - from.at.x, to.y - from.at.y) / stepPoints).rounded(.up)))
      move(tab, from.at, to, down: from.down, step: 1, of: steps) {
        pointers[tab.id] = (to, from.down)
        self.mark(tab)
        done(["x": to.x, "y": to.y, "down": from.down])
      }
    case "release":
      guard let held = pointers[tab.id], held.down else { throw CommandError("no mouse button is held down in this tab: press first") }
      mouse(tab, .leftMouseUp, held.at)
      pointers[tab.id] = (held.at, false)
      mark(tab)
      done(["x": held.at.x, "y": held.at.y, "down": false])
    case "key":
      let spec = try string(p, "key")
      try combo(tab, spec) {
        self.mark(tab)
        done(["key": spec])
      }
    case "type":
      let text = try string(p, "text")
      let gap = p["gapMs"] as? Double ?? gapMs
      guard gap >= 0, gap.isFinite else { throw CommandError("gapMs must be a number of ms, 0 or more") }
      type(tab, Array(text), at: 0, gap: gap) {
        self.mark(tab)
        done(["typed": text.count])
      }
    default:
      throw CommandError("unknown input action \(action)")
    }
  }

  private func point(_ p: JSON, _ x: String, _ y: String) throws -> NSPoint {
    guard let px = p[x] as? Double, let py = p[y] as? Double, px.isFinite, py.isFinite else { throw CommandError("\(x) and \(y) must be numbers") }
    return NSPoint(x: px, y: py)
  }

  private func later(_ tab: Tab, _ ms: Double, _ next: @escaping () -> Void) {
    DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000) { [weak self, weak tab] in
      guard let tab, self?.tabs[tab.id] === tab else { return }
      next()
    }
  }

  // A viewport point (top-left origin) as the window's own, where AppKit
  // events carry it.
  private func mouse(_ tab: Tab, _ type: NSEvent.EventType, _ at: NSPoint, clicks: Int = 1) {
    let web = tab.web
    let location = web.convert(web.isFlipped ? at : NSPoint(x: at.x, y: web.bounds.height - at.y), to: nil)
    guard let e = NSEvent.mouseEvent(with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                     windowNumber: tab.window.windowNumber, context: nil, eventNumber: 0, clickCount: clicks,
                                     pressure: type == .leftMouseUp || type == .rightMouseUp || type == .mouseMoved ? 0 : 1) else { return }
    tab.window.sendEvent(e)
  }

  private func clicks(_ tab: Tab, _ at: NSPoint, right: Bool, hold: Double, n: Int, of count: Int, _ next: @escaping () -> Void) {
    mouse(tab, right ? .rightMouseDown : .leftMouseDown, at, clicks: n)
    later(tab, hold) {
      self.mouse(tab, right ? .rightMouseUp : .leftMouseUp, at, clicks: n)
      guard n < count else { return next() }
      self.later(tab, gapMs) { self.clicks(tab, at, right: right, hold: hold, n: n + 1, of: count, next) }
    }
  }

  // From one point to the other in steps a frame apart: dragged with the
  // button held, as sliders and drag handles expect, else a plain move.
  private func move(_ tab: Tab, _ from: NSPoint, _ to: NSPoint, down: Bool, step: Int, of steps: Int, _ next: @escaping () -> Void) {
    let f = CGFloat(step) / CGFloat(steps)
    mouse(tab, down ? .leftMouseDragged : .mouseMoved, NSPoint(x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f))
    guard step < steps else { return next() }
    later(tab, stepMs) { self.move(tab, from, to, down: down, step: step + 1, of: steps, next) }
  }

  private func key(_ tab: Tab, _ type: NSEvent.EventType, code: UInt16, flags: NSEvent.ModifierFlags, chars: String, plain: String? = nil) {
    guard let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                                   windowNumber: tab.window.windowNumber, context: nil, characters: chars,
                                   charactersIgnoringModifiers: plain ?? chars, isARepeat: false, keyCode: code) else { return }
    if type == .keyDown && flags.contains(.command) { _ = tab.web.performKeyEquivalent(with: e) } else { tab.window.sendEvent(e) }
  }

  // A key pressed and released with modifiers held.
  private func press(_ tab: Tab, code: UInt16, mods: [(flag: NSEvent.ModifierFlags, code: UInt16)], chars: String, plain: String? = nil,
                     _ next: @escaping () -> Void) {
    var flags: NSEvent.ModifierFlags = []
    for m in mods {
      flags.insert(m.flag)
      key(tab, .flagsChanged, code: m.code, flags: flags, chars: "")
    }
    let command = flags.intersection([.command, .option, .control]) == [.command] ? editCommands[flags.contains(.shift) ? (plain ?? chars).uppercased() : (plain ?? chars).lowercased()] : nil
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
    let wait = KeyWait(key: chars.lowercased()) { prevented in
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
    later(tab, 1000) {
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

  // "Enter", "/", "A", "cmd+shift+z", "Cmd+K": inside a combo a letter names its key in either case; alone, "A" types a capital.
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
    let base = shiftedChars[ch] ?? ch.lowercased().first ?? ch
    var code = UInt16.max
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
    let shift = mods.contains { $0.flag == .shift }
    let chars = shift ? (shiftedChars.first { $0.value == base }.map { String($0.key) } ?? String(base).uppercased()) : (alone ? String(ch) : String(base))
    if tab.shownOver == nil, mods.contains(where: { $0.flag == .command }), !mods.contains(where: { [.shift, .option, .control].contains($0.flag) }), ["c", "x", "v"].contains(base) {
      throw CommandError("the system clipboard is available only during a handoff")
    }
    press(tab, code: code, mods: mods, chars: chars, plain: String(base), next)
  }

  // One character at a time, each as the character itself; line breaks
  // press Return and tabs press Tab.
  private func type(_ tab: Tab, _ text: [Character], at i: Int, gap: Double, _ next: @escaping () -> Void) {
    guard i < text.count else { return next() }
    let ch = text[i]
    let go: () -> Void = i + 1 < text.count ? { self.later(tab, gap) { self.type(tab, text, at: i + 1, gap: gap, next) } } : next
    switch ch {
    case "\n", "\r", "\r\n": press(tab, code: 36, mods: [], chars: "\r", go)
    case "\t": press(tab, code: 48, mods: [], chars: "\t", go)
    default:
      let (code, flags) = keyFor(ch)
      let mods = flags.contains(.shift) ? [modifierKeys["shift"]!] : []
      let plain = flags.contains(.shift) ? shiftedChars[ch].map(String.init) ?? ch.lowercased() : String(ch)
      press(tab, code: code, mods: mods, chars: String(ch), plain: plain, go)
    }
  }
}
