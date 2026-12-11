// Offline WebKit bench for the extension's page scripts (bench/*.test.ts).
// A web view that no window shows opens a page with extension/dialogs.js in
// the page's own world and extension/start.js in a world of its own, as
// Safari's manifest puts them there, puts extension/content.js in each
// frame start.js reports in from, as background.js does in a tab agents
// work in, and sends content.js the requests background.js sends. The web
// view is Safari's own WebKit, so the page's DOM, styles, and layout are
// the ones Safari computes.
//   bench EXTENSION_DIR [--rows]
//     Without --rows, reads one JSON request per line. With --rows, each
//     input line is an array of JSON request strings, run in a fresh view
//     and data store. Both modes print one JSON line per request, in order:
//       {"load": URL, "frames": N, "untouched": true, "timeout": MS}
//           opens URL, and answers once the page has loaded and content.js
//           has reported in from it and from N embedded frames (default 0):
//           {"url", "frames": [{"url", "token"}]}, token being the frame's
//           window.__safariHarnessFrame. untouched: a tab no agent works
//           in, whose frames get no content.js until an adopt; the load
//           answers once start.js has reported in from the page and N
//           embedded frames, with {"url", "frames": [{"url"}]}
//       {"op": NAME, "args": [...], "frame": URL, "kept": true, "timeout": MS}
//           hands content.js {__safariHarness: 1, id, op: NAME, args} as
//           tabs.sendMessage does, in the page or in the embedded frame at
//           URL, and prints its answer as it gave it: {"id", "value"} or
//           {"id", "error"}. With kept, the message also holds what
//           background.js sends an action with again after a stale ref:
//           kept: {url, last, fingerprints: {REF: ...}}, as the latest
//           snapshot answered in that frame, loads since included, for the
//           ref args[0] names.
//       {"takeover": true, "timeout": MS}
//           reloads the extension and puts a fresh copy of content.js in
//           the page, as background.js's takeover does: the claim set to
//           null, then content.js run again in the same world. A copy
//           already there keeps the old load's API, which reaches no one;
//           ops go to the fresh copy. Answers {"value": {"url"}} once the
//           fresh copy has reported in.
//       {"adopt": true, "timeout": MS}
//           an agent comes to an untouched tab: content.js goes into each
//           frame start.js reported in from, as background.js's drive puts
//           it there, and the tab is one agents work in from then on.
//           Answers {"value": {"url", "frames": [{"url", "token"}]}} once
//           each copy has reported in.
//       {"sent": true}
//           what the page's scripts sent the extension since the page
//           loaded or since the last sent: {"value": [{"load", "message"}]},
//           load counting the extension's loads from 1. An answer a copy
//           gave after its load ended, which reaches no one in Safari, is
//           there as {"load", "answer"}.
//     MS bounds the request (default 10000 for load, 5000 for op, takeover,
//     and adopt). What the bench itself cannot do prints {"error": "bench: ..."}.
// Nothing shows, nothing takes focus, and the pages keep no data on disk.
import AppKit
import WebKit

func fail(_ message: String, _ code: Int32 = 1) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(code)
}

func line(_ value: [String: Any]) -> Data {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes]) else { fail("cannot encode result") }
    return data
}

func problem(_ message: String) -> Data {
    line(["error": "bench: " + message])
}

// Safari runs no extension script in about:blank and srcdoc frames (see
// inlineDoc in content.js); WebKit would. A script that throws while it
// starts says so, instead of leaving a page that never reports in. Both
// wrappers keep the script's own line numbers.
func extensionScript(_ name: String, _ source: String) -> String {
    "if (!location.href.startsWith(\"about:\")) { try {" + source
        + "\n} catch (e) { window.webkit.messageHandlers.bench.postMessage({ threw: \"\(name): \" + ((e && e.stack) || e), url: location.href }); } }"
}

// The part of the extension API start.js and content.js use, in their
// world, as one load of the extension gives it; a takeover makes the next
// load. start.js's report gets background.js's answer from the bench
// (benchStart). The ready message gets background.js's answer for a tab
// the harness opened, the tabs agents work in: dialogs answered by the
// default policy, and the page's requests logged.
let runtimeShim = #"""
(() => {
  const sent = [];
  let current = 0;
  const event = (list) => ({ addListener: (fn) => { list.push(fn); } });
  window.__benchSent = () => sent.splice(0);
  window.__benchReload = () => {
    const load = ++current;
    const ended = () => load !== current;
    const listeners = [];
    window.browser = {
      runtime: {
        getURL: (path) => "safari-web-extension://bench/" + path,
        onMessage: event(listeners),
        sendMessage: (msg) => {
          sent.push({ load, message: msg });
          if (ended()) return Promise.reject(new Error("the extension reloaded"));
          if (msg && msg.__safariHarnessStart === 1) return window.webkit.messageHandlers.benchStart.postMessage({ url: location.href });
          if (msg?.__safariHarnessObservation === 1) return window.webkit.messageHandlers.benchObserve.postMessage(msg);
          if (msg?.__safariHarnessOffset === 1) return window.webkit.messageHandlers.benchOffset.postMessage(msg);
          if (!msg || msg.__safariHarnessReady !== 1) return Promise.resolve(undefined);
          window.webkit.messageHandlers.bench.postMessage({ ready: String(window.__safariHarnessFrame), url: location.href });
          const dialogs = location.hash === "#bench-borrowed" ? null : { accept: false, text: null };
          return Promise.resolve({ dialogs, tab: 1, window: 1, net: true });
        },
        connect: (info) => ({ name: (info && info.name) || "", onMessage: event([]), onDisconnect: event([]), postMessage() {}, disconnect() {} }),
      },
    };
    // As tabs.sendMessage: the first listener that returns a promise answers.
    window.__benchSend = async (json) => {
      const msg = JSON.parse(json);
      for (const fn of listeners) {
        const out = fn(msg, {}, () => {});
        if (out === undefined) continue;
        const answer = await out;
        if (ended()) sent.push({ load, answer });
        return JSON.stringify(answer);
      }
      return null;
    };
  };
  window.__benchReload();
})();
"""#

final class Bench: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    let world = WKContentWorld.world(name: "Safari Harness")
    let start: String
    let content: String
    let dialogs: String
    let web: WKWebView
    let window: NSWindow
    var waiting: [String] = []
    var busy = false
    var inputEnded: (() -> Void)?
    var deadline: Timer?
    var nextId = 0
    // The request being answered: what ends it early, and a load's progress.
    var abort: ((String) -> Void)?
    var progress: (() -> Void)?
    // The document in the web view, as its scripts reported in.
    var navigation: WKNavigation?
    var loaded = false
    var mainURL: String?
    var threw: String?
    var frames: [(url: String, token: String, info: WKFrameInfo)] = []
    // A tab no agent works in yet, and the frames start.js reported in from.
    var untouched = false
    var started: [(url: String, info: WKFrameInfo)] = []
    // What the latest snapshot in each frame (the page's own under "")
    // answered for background.js to keep, which keeps it across a load.
    var kept: [String: [String: Any]] = [:]

    init(start: String, content: String, dialogs: String) {
        self.start = start
        self.content = content
        self.dialogs = dialogs
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        // The bench stays inactive; keep page timers from being throttled.
        config.preferences.inactiveSchedulingPolicy = .none
        let scripts = config.userContentController
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: config)
        // WebKit needs a window for media selection and an ordered host for rendering.
        let host = NSPanel(contentRect: web.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        host.isFloatingPanel = false
        host.becomesKeyOnlyIfNeeded = true
        host.hidesOnDeactivate = false
        window = host
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.hasShadow = false
        window.ignoresMouseEvents = true
        window.contentView = web
        window.orderBack(nil)
        super.init()
        scripts.add(self, contentWorld: world, name: "bench")
        scripts.addScriptMessageHandler(self, contentWorld: world, name: "benchStart")
        scripts.addScriptMessageHandler(self, contentWorld: world, name: "benchObserve")
        scripts.addScriptMessageHandler(self, contentWorld: world, name: "benchOffset")
        scripts.add(self, contentWorld: .page, name: "bench")
        web.navigationDelegate = self
        web.uiDelegate = self
        configureScripts()
    }

    func configureScripts() {
        let scripts = web.configuration.userContentController
        scripts.removeAllUserScripts()
        func add(_ name: String, _ source: String, _ time: WKUserScriptInjectionTime, _ target: WKContentWorld) {
            scripts.addUserScript(WKUserScript(source: extensionScript(name, source), injectionTime: time, forMainFrameOnly: false, in: target))
        }
        add("dialogs.js", dialogs, .atDocumentStart, .page)
        add("bench shim", runtimeShim, .atDocumentStart, world)
        add("start.js", start, .atDocumentEnd, world)
    }

    func take(_ request: String) {
        if request.allSatisfy(\.isWhitespace) { return }
        waiting.append(request)
        next()
    }

    func endInput(_ finished: @escaping () -> Void = { exit(0) }) {
        inputEnded = finished
        next()
    }

    // Requests run one at a time, and each is answered once: an answer that
    // comes after its request timed out is dropped.
    func next() {
        guard !busy else { return }
        guard !waiting.isEmpty else {
            if let finished = inputEnded {
                inputEnded = nil
                web.stopLoading()
                web.navigationDelegate = nil
                let scripts = web.configuration.userContentController
                scripts.removeScriptMessageHandler(forName: "bench", contentWorld: world)
                scripts.removeScriptMessageHandler(forName: "benchStart", contentWorld: world)
                scripts.removeScriptMessageHandler(forName: "benchObserve", contentWorld: world)
                scripts.removeScriptMessageHandler(forName: "benchOffset", contentWorld: world)
                scripts.removeScriptMessageHandler(forName: "bench", contentWorld: .page)
                window.contentView = nil
                window.close()
                finished()
            }
            return
        }
        busy = true
        let text = waiting.removeFirst()
        var answered = false
        let reply = { [weak self] (data: Data) in
            guard let self, !answered else { return }
            answered = true
            abort = nil
            progress = nil
            deadline?.invalidate()
            deadline = nil
            FileHandle.standardOutput.write(data)
            FileHandle.standardOutput.write("\n".data(using: .utf8)!)
            busy = false
            next()
        }
        abort = { reply(problem($0)) }
        guard let request = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else {
            return reply(problem("not a JSON object: \(text)"))
        }
        let ms = (request["timeout"] as? NSNumber)?.intValue
        if let target = request["load"] as? String {
            let want = (request["frames"] as? NSNumber)?.intValue ?? 0
            let limit = ms ?? 10000
            after(limit) { [self] in reply(problem("\(target) did not load within \(limit) ms: \(loadState(want))")) }
            configureScripts()
            untouched = request["untouched"] as? Bool == true
            load(target, frames: want, reply: reply)
        } else if let op = request["op"] as? String {
            let limit = ms ?? 5000
            after(limit) { reply(problem("\(op) did not answer within \(limit) ms")) }
            send(op, request, reply: reply)
        } else if let source = request["pageEval"] as? String {
            let limit = ms ?? 15000
            after(limit) { reply(problem("the page's script did not answer within \(limit) ms")) }
            pageEval(source, reply: reply)
        } else if request["takeover"] as? Bool == true {
            let limit = ms ?? 5000
            after(limit) { reply(problem("the fresh copy of content.js did not report in within \(limit) ms")) }
            takeover(reply: reply)
        } else if request["adopt"] as? Bool == true {
            let limit = ms ?? 5000
            after(limit) { reply(problem("content.js did not report in from every frame within \(limit) ms")) }
            adopt(reply: reply)
        } else if request["sent"] as? Bool == true {
            let limit = ms ?? 5000
            after(limit) { reply(problem("the page's messages did not answer within \(limit) ms")) }
            web.callAsyncJavaScript("return JSON.stringify({ value: __benchSent() })", arguments: [:], in: nil, in: world) { result in
                switch result {
                case .success(let answer as String): reply(Data(answer.utf8))
                case .success: reply(problem("the page has no record of what its scripts sent"))
                case .failure(let error): reply(problem("cannot read what the page's scripts sent: \(error.localizedDescription)"))
                }
            }
        } else {
            reply(problem("a request has load, op, takeover, adopt, or sent: \(text)"))
        }
    }

    func pageEval(_ source: String, reply: @escaping (Data) -> Void) {
        let script = """
        const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
        let run;
        try { run = new AsyncFunction("return (" + source + "\\n)"); }
        catch { run = new AsyncFunction(source); }
        const value = await run();
        return JSON.stringify({ value: value ?? null });
        """
        web.callAsyncJavaScript(script, arguments: ["source": source], in: nil, in: .page) { result in
            switch result {
            case .success(let answer as String): reply(Data(answer.utf8))
            case .success: reply(problem("the page's script returned no answer"))
            case .failure(let error): reply(problem("the page's script failed: \(error.localizedDescription)"))
            }
        }
    }

    func after(_ ms: Int, _ run: @escaping () -> Void) {
        let timer = Timer(timeInterval: Double(ms) / 1000, repeats: false) { _ in run() }
        deadline = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    // ---------- load ----------

    func load(_ target: String, frames want: Int, reply: @escaping (Data) -> Void) {
        guard let url = URL(string: target), url.scheme != nil else { return reply(problem("not a URL: \(target)")) }
        loaded = false
        progress = { [self] in
            if let threw { return reply(problem(threw)) }
            if untouched {
                let embedded = started.filter { !$0.info.isMainFrame }
                guard loaded, let top = started.first(where: { $0.info.isMainFrame }), embedded.count >= want else { return }
                return reply(line(["url": top.url, "frames": embedded.map { ["url": $0.url] }]))
            }
            guard loaded, let mainURL, frames.count >= want else { return }
            reply(line(["url": mainURL, "frames": frames.map { ["url": $0.url, "token": $0.token] }]))
        }
        navigation = url.isFileURL
            ? web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
            : web.load(URLRequest(url: url))
    }

    func loadState(_ want: Int) -> String {
        if !loaded { return "the page is still loading" }
        let script = untouched ? "start.js" : "content.js"
        let reported = untouched ? started.filter { !$0.info.isMainFrame }.count : frames.count
        if untouched ? !started.contains(where: { $0.info.isMainFrame }) : mainURL == nil { return "\(script) did not report in from the page" }
        return "\(script) reported in from \(reported) of \(want) embedded frames"
    }

    // A new document, whose scripts report in afresh.
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        mainURL = nil
        threw = nil
        frames = []
        started = []
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard navigation === self.navigation else { return }
        loaded = true
        progress?()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard navigation === self.navigation else { return }
        abort?("the page failed to load: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard navigation === self.navigation else { return }
        abort?("the page failed to load: \(error.localizedDescription)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        abort?("WebKit's page process quit")
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) { completionHandler() }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) { completionHandler(false) }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) { completionHandler(nil) }

    struct FrameIdentity {
        let info: WKFrameInfo?
        let token: String
        let path: [Int]
    }

    func frameValue(_ script: String, arguments: [String: Any] = [:], in frame: WKFrameInfo?) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in
            web.callAsyncJavaScript(script, arguments: arguments, in: frame, in: world) { continuation.resume(with: $0) }
        }
    }

    func topology() async throws -> [FrameIdentity] {
        var found: [[Int]: FrameIdentity] = [:]
        let candidates: [WKFrameInfo?] = [nil] + frames.map { Optional($0.info) }
        for frame in candidates {
            let result = try await frameValue("return window.__safariHarnessFrameInfo?.()", in: frame)
            guard let value = result as? [String: Any], let token = value["token"] as? String, let path = value["path"] as? [Int] else { continue }
            found[path] = FrameIdentity(info: frame, token: token, path: path)
        }
        return Array(found.values)
    }

    func bindFrames(_ identities: [FrameIdentity]) async throws {
        for parent in identities {
            let children: [[String: Any]] = identities.filter { $0.path.count == parent.path.count + 1 && Array($0.path.dropLast()) == parent.path }
                .map { ["index": $0.path.last!, "token": $0.token] }
            let result = try await frameValue("return await window.__safariHarnessRun({ op: 'frameChildren', args: [children, ownToken] })",
                arguments: ["children": children, "ownToken": parent.token], in: parent.info)
            guard let reply = result as? [String: Any], reply["value"] as? Bool == true else {
                throw CocoaError(.coderInvalidValue)
            }
        }
    }

    func offset(_ message: WKScriptMessage) async throws -> [String: Any]? {
        guard let body = message.body as? [String: Any], let token = body["token"] as? String,
              let box = body["box"] as? [String: Any] else { return nil }
        let identities = try await topology()
        guard let child = identities.first(where: { $0.token == token }) else { return nil }
        let current = try await frameValue("return window.__safariHarnessFrame", in: message.frameInfo)
        guard current as? String == token else { return nil }
        try await bindFrames(identities)
        var path = child.path
        var lineage = [child]
        var x = 0.0, y = 0.0
        var viewport: [String: Any]?
        while let index = path.last {
            path.removeLast()
            guard let parent = identities.first(where: { $0.path == path }) else { return nil }
            var moved = box
            guard let left = box["x"] as? Double, let top = box["y"] as? Double else { return nil }
            moved["x"] = left + x
            moved["y"] = top + y
            let result = try await frameValue("return (await window.__safariHarnessRun({ op: 'frameBox', args: [index, box, token] })).value",
                arguments: ["index": index, "box": moved, "token": parent.token], in: parent.info)
            guard let value = result as? [String: Any], let dx = value["x"] as? Double, let dy = value["y"] as? Double,
                  dx.isFinite, dy.isFinite else { return nil }
            x += dx
            y += dy
            viewport = value
            lineage.append(parent)
        }
        let fresh = try await topology()
        guard lineage.allSatisfy({ was in fresh.contains { $0.token == was.token && $0.path == was.path } }), let viewport else { return nil }
        return ["x": x, "y": y, "innerWidth": viewport["innerWidth"] ?? NSNull(), "innerHeight": viewport["innerHeight"] ?? NSNull()]
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        let url = body["url"] as? String ?? ""
        if let error = body["threw"] as? String {
            threw = "\(error) (in \(url))"
        } else if message.world == world, let token = body["ready"] as? String {
            if message.frameInfo.isMainFrame { mainURL = url }
            else { frames.append((url, token, message.frameInfo)) }
        }
        progress?()
    }

    // background.js's answer to start.js's report: in a tab agents work in,
    // one the harness opened, the default dialog policy, and then
    // content.js goes into the frame (putContent).
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        if message.name == "benchObserve" {
            let key = (message.body as? [String: Any])?["key"] ?? NSNull()
            web.callAsyncJavaScript("const observe = Object.getOwnPropertyDescriptor(window.fetch, '__safariHarnessObserve')?.value; return typeof observe === 'function' ? observe('body', 'read', key) : { error: 'No retained response bodies' };",
                arguments: ["key": key], in: message.frameInfo, in: .page) { result in
                switch result {
                case .success(let value): replyHandler(value, nil)
                case .failure(let error): replyHandler(nil, error.localizedDescription)
                }
            }
            return
        }
        if message.name == "benchOffset" {
            Task { @MainActor in
                do {
                    if let placed = try await offset(message) { replyHandler(placed, nil) }
                    else { replyHandler(NSNull(), nil) }
                } catch { replyHandler(nil, error.localizedDescription) }
            }
            return
        }
        let url = (message.body as? [String: Any])?["url"] as? String ?? ""
        if untouched {
            web.callAsyncJavaScript("return Object.getOwnPropertyDescriptor(window.fetch, '__safariHarnessObserve')?.value?.('net', 'stop')",
                arguments: [:], in: message.frameInfo, in: .page) { _ in }
        }
        started.append((url, message.frameInfo))
        guard !untouched else {
            replyHandler(["content": false, "tab": 1, "window": 1], nil)
            progress?()
            return
        }
        replyHandler(["content": true, "dialogs": ["accept": false, "text": NSNull()], "tab": 1, "window": 1], nil)
        putContent(message.frameInfo)
    }

    func putContent(_ frame: WKFrameInfo) {
        web.evaluateJavaScript(extensionScript("content.js", content) + "\ntrue", in: frame, in: world) { [weak self] result in
            if case .failure(let error) = result { self?.abort?("content.js did not go in: \(error.localizedDescription)") }
        }
    }

    // ---------- adopt ----------

    func adopt(reply: @escaping (Data) -> Void) {
        guard untouched else { return reply(problem("the tab is already one agents work in")) }
        untouched = false
        let want = started.filter { !$0.info.isMainFrame }.count
        progress = { [self] in
            if let threw { return reply(problem(threw)) }
            guard let mainURL, frames.count >= want else { return }
            reply(line(["value": ["url": mainURL, "frames": frames.map { ["url": $0.url, "token": $0.token] }]]))
        }
        for frame in started { putContent(frame.info) }
    }

    // ---------- ops ----------

    func send(_ op: String, _ request: [String: Any], reply: @escaping (Data) -> Void) {
        Task { @MainActor in
            do {
                if op == "snapshot" || op == "extract" || op == "assertFrameClickable" {
                    let identities = try await topology()
                    try await bindFrames(identities)
                }
                sendBound(op, request, reply: reply)
            } catch { reply(problem("frame discovery failed: \(error.localizedDescription)")) }
        }
    }

    func sendBound(_ op: String, _ request: [String: Any], reply: @escaping (Data) -> Void) {
        var frame: WKFrameInfo?
        let at = request["frame"] as? String ?? ""
        if let url = request["frame"] as? String {
            let found = frames.filter { $0.url == url }
            guard found.count == 1 else { return reply(problem("\(found.count) embedded frames at \(url) reported in; an op goes to one")) }
            frame = found[0].info
        } else if mainURL == nil {
            return reply(problem("content.js has not reported in from the page since it last changed"))
        }
        nextId += 1
        let args = request["args"] as? [Any] ?? []
        var message: [String: Any] = ["__safariHarness": 1, "id": nextId, "op": op, "args": args]
        if request["kept"] as? Bool == true {
            guard let snap = kept[at], let ref = args.first as? String, let fingerprint = (snap["fingerprints"] as? [String: Any])?[ref] else {
                return reply(problem("no snapshot in this frame answered a fingerprint for \(args.first ?? "no ref")"))
            }
            message["kept"] = ["url": snap["url"] ?? NSNull(), "last": snap["last"] ?? NSNull(), "fingerprints": [ref: fingerprint]]
        }
        guard let json = String(data: line(message), encoding: .utf8) else { return reply(problem("cannot encode \(op)")) }
        web.callAsyncJavaScript("return await __benchSend(message)", arguments: ["message": json], in: frame, in: world) { [weak self] result in
            switch result {
            case .success(let answer as String):
                if op == "snapshot" { self?.keep(answer, at) }
                reply(Data(answer.utf8))
            case .success: reply(problem("no copy of content.js answered \(op)"))
            case .failure(let error):
                let js = (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String
                reply(problem("\(op) failed: \(js ?? error.localizedDescription)"))
            }
        }
    }

    // A snapshot's answer holds the fingerprints of the refs it printed, its
    // address, and the last ref its page gave, for background.js to keep.
    func keep(_ answer: String, _ frame: String) {
        guard let parsed = (try? JSONSerialization.jsonObject(with: Data(answer.utf8))) as? [String: Any],
              let value = parsed["value"] as? [String: Any], value["fingerprints"] != nil else { return }
        kept[frame] = value
    }

    // ---------- takeover ----------

    // The claim is cleared on the script's first line, so the script keeps
    // content.js's line numbers.
    func takeover(reply: @escaping (Data) -> Void) {
        guard mainURL != nil else { return reply(problem("content.js has not reported in from the page since it last changed")) }
        mainURL = nil
        progress = { [self] in
            if let threw { return reply(problem(threw)) }
            guard let mainURL else { return }
            reply(line(["value": ["url": mainURL]]))
        }
        let script = "__benchReload(); window.__safariHarnessInjected = null; " + extensionScript("content.js", content) + "\ntrue"
        web.evaluateJavaScript(script, in: nil, in: world) { [weak self] result in
            if case .failure(let error) = result { self?.abort?("content.js did not run again: \(error.localizedDescription)") }
        }
    }
}

let argv = Array(CommandLine.arguments.dropFirst())
guard argv.count == 1 || (argv.count == 2 && argv[1] == "--rows") else {
    fail("usage: bench EXTENSION_DIR [--rows], then JSON lines on stdin", 2)
}
let dir = URL(fileURLWithPath: argv[0])
func source(_ name: String) -> String {
    guard let text = try? String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8) else { fail("cannot read \(name) in \(dir.path)") }
    return text
}
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let start = source("start.js"), content = source("content.js"), dialogs = source("dialogs.js")
func fixture() -> Bench { Bench(start: start, content: content, dialogs: dialogs) }
if argv.count == 2 {
    Thread.detachNewThread {
        while let row = readLine() {
            guard let requests = (try? JSONSerialization.jsonObject(with: Data(row.utf8))) as? [String], !requests.isEmpty else {
                fail("a benchmark row needs an array of requests", 2)
            }
            let ended = DispatchSemaphore(value: 0)
            DispatchQueue.main.async {
                let bench = fixture()
                for request in requests { bench.take(request) }
                bench.endInput { ended.signal() }
            }
            ended.wait()
        }
        DispatchQueue.main.async { exit(0) }
    }
    app.run()
} else {
    let bench = fixture()
    Thread.detachNewThread {
        while let request = readLine() {
            DispatchQueue.main.async { bench.take(request) }
        }
        DispatchQueue.main.async { bench.endInput() }
    }
    withExtendedLifetime(bench) { app.run() }
}
