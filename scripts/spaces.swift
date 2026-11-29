// Cancels what a page left on an agent window that holds all of Safari
// (daemon/sheets.ts), through Accessibility: the daemon has no permission
// for it, and the terminal an agent runs in does. It finds an agent window
// by its size, which no other Safari window has (daemon/spaces.ts).
//   spaces serve              one JSON request per line on stdin, one JSON
//                             answer per line on stdout, until stdin closes
//   spaces OP ['<json>']      one request, for a person at a terminal
// Requests are {"op": OP, ...}; answers {"ok": true, ...} or {"ok": false,
// "error"}. OPs:
//   cancelPrint {width, height}  cancels a print sheet on the one Safari
//                             window of that size, at any level: {cancelled,
//                             why}; any other sheet stays
//   cancelCertificate {windows: [{width, height}]}  cancels the client
//                             certificate prompt on each Safari window of
//                             those sizes, the agents' own: {cancelled:
//                             [its words]}; his windows keep theirs
// Needs Accessibility permission for the app that runs it.
import AppKit
import ApplicationServices

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ el: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

struct Failure: Error {
    let message: String
}

func poll<T>(_ ms: Int, _ get: () -> T?) -> T? {
    let deadline = Date().addingTimeInterval(Double(ms) / 1000)
    repeat {
        if let v = get() { return v }
        usleep(25_000)
    } while Date() < deadline
    return nil
}

// ---------- Accessibility ----------

func attr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func text(_ el: AXUIElement, _ name: String) -> String? { attr(el, name) as? String }
func kids(_ el: AXUIElement) -> [AXUIElement] { (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func role(_ el: AXUIElement) -> String { text(el, kAXRoleAttribute) ?? "" }
func perform(_ el: AXUIElement, _ action: String) -> Bool { AXUIElementPerformAction(el, action as CFString) == .success }
func windowId(_ el: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    return _AXUIElementGetWindow(el, &id) == .success ? id : nil
}

// Every element below el that matches, depth first; never enters a page.
func findAll(_ el: AXUIElement, depth: Int, _ match: (AXUIElement) -> Bool) -> [AXUIElement] {
    if match(el) { return [el] }
    if depth == 0 || role(el) == "AXWebArea" { return [] }
    return kids(el).flatMap { findAll($0, depth: depth - 1, match) }
}

// The browser the harness drives: Safari, or Ladybird Harness (daemon/front.ts).
let SAFARI = ProcessInfo.processInfo.environment["BROWSER_HARNESS_BUNDLE"] ?? "com.apple.Safari"
var safariApp: (pid: pid_t, el: AXUIElement)?

func safari() throws -> (pid: pid_t, el: AXUIElement) {
    if let s = safariApp, kill(s.pid, 0) == 0 { return s }
    guard let running = NSRunningApplication.runningApplications(withBundleIdentifier: SAFARI).first else { throw Failure(message: "Safari is not running") }
    let el = AXUIElementCreateApplication(running.processIdentifier)
    AXUIElementSetMessagingTimeout(el, 2)
    safariApp = (running.processIdentifier, el)
    return safariApp!
}

// ---------- the agent's window ----------

func window(_ id: CGWindowID) throws -> AXUIElement {
    guard let w = ((attr(try safari().el, kAXWindowsAttribute) as? [AXUIElement]) ?? []).first(where: { windowId($0) == id }) else { throw Failure(message: "Safari has no window \(id)") }
    return w
}

// The ids of Safari's windows of width x height points, at any level: a
// window a sheet holds is drawn above every app's (layer 8 under a print
// sheet, 11-11).
func windowsOfSize(_ width: Double, _ height: Double) throws -> [CGWindowID] {
    let pid = try safari().pid
    let list = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]) ?? []
    return list.compactMap { info in
        guard (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              let b = info[kCGWindowBounds as String] as? [String: Any],
              let w = (b["Width"] as? NSNumber)?.doubleValue, let h = (b["Height"] as? NSNumber)?.doubleValue,
              abs(w - width) < 1, abs(h - height) < 1 else { return nil }
        return (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value
    }
}

func sheet(_ w: AXUIElement) -> AXUIElement? { kids(w).first { role($0) == "AXSheet" } }
func button(_ s: AXUIElement, _ title: String) -> AXUIElement? { findAll(s, depth: 4) { role($0) == "AXButton" && text($0, kAXTitleAttribute) == title }.first }

// ---------- requests ----------

func handle(_ req: [String: Any]) throws -> [String: Any] {
    guard AXIsProcessTrusted() else { throw Failure(message: "the terminal the agent runs in has no Accessibility permission") }
    switch req["op"] as? String ?? "" {
    case "cancelPrint":
        guard let width = (req["width"] as? NSNumber)?.doubleValue, let height = (req["height"] as? NSNumber)?.doubleValue else { throw Failure(message: "cancelPrint needs width and height") }
        let ids = try windowsOfSize(width, height)
        guard ids.count == 1 else { return ["cancelled": false, "why": "Safari has \(ids.count) windows of \(Int(width)) x \(Int(height)) points"] }
        guard let w = try? window(ids[0]) else { throw Failure(message: "Safari's window of \(Int(width)) x \(Int(height)) points is closed or on another desktop") }
        guard let s = sheet(w) else { return ["cancelled": false, "why": "the window has no sheet"] }
        guard button(s, "Print") != nil, let cancel = button(s, "Cancel") else { return ["cancelled": false, "why": "the window's sheet is no print sheet"] }
        guard perform(cancel, kAXPressAction), poll(2000, { sheet(w) == nil ? true : nil }) != nil else { throw Failure(message: "the print sheet stayed open") }
        return ["cancelled": true]
    case "cancelCertificate":
        var agents = Set<CGWindowID>()
        for size in (req["windows"] as? [[String: Any]]) ?? [] {
            guard let width = (size["width"] as? NSNumber)?.doubleValue, let height = (size["height"] as? NSNumber)?.doubleValue else { continue }
            agents.formUnion(try windowsOfSize(width, height))
        }
        var cancelled: [String] = []
        for w in (attr(try safari().el, kAXWindowsAttribute) as? [AXUIElement]) ?? [] where windowId(w).map(agents.contains) == true {
            guard let prompt = sheet(w), button(prompt, "Show Certificate") != nil, let cancel = button(prompt, "Cancel") else { continue }
            let words = findAll(prompt, depth: 4) { role($0) == "AXStaticText" }.compactMap { text($0, kAXValueAttribute) }.first ?? ""
            guard perform(cancel, kAXPressAction), poll(2000, { sheet(w) == nil ? true : nil }) != nil else { throw Failure(message: "Safari's client certificate prompt stayed open") }
            cancelled.append(words)
        }
        return ["cancelled": cancelled]
    case let op:
        throw Failure(message: "unknown op \(op)")
    }
}

func answer(_ req: [String: Any]) -> [String: Any] {
    do {
        return ["ok": true].merging(try handle(req)) { a, _ in a }
    } catch let f as Failure {
        return ["ok": false, "error": f.message]
    } catch {
        return ["ok": false, "error": String(describing: error)]
    }
}

func write(_ value: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes])) ?? Data(#"{"ok":false,"error":"cannot encode the answer"}"#.utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func parse(_ line: String) -> [String: Any]? { (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] }

let argv = CommandLine.arguments
switch argv.count > 1 ? argv[1] : "" {
case "serve":
    signal(SIGPIPE, SIG_IGN)
    while let line = readLine() {
        write(parse(line).map(answer) ?? ["ok": false, "error": "a request is one JSON object per line"])
    }
case "", "-h", "--help":
    FileHandle.standardError.write(Data("usage: spaces serve | spaces OP ['<json>']\n".utf8))
    exit(2)
default:
    guard var req = argv.count > 2 ? parse(argv[2]) : [:] else {
        FileHandle.standardError.write(Data("the request must be a JSON object\n".utf8))
        exit(2)
    }
    req["op"] = argv[1]
    let out = answer(req)
    write(out)
    exit(out["ok"] as? Bool == true ? 0 : 1)
}
