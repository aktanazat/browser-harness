import AppKit
import WebKit

// The agents' own browser: Safari's engine with no window anyone sees. Each
// tab is a WKWebView in a borderless window of its own, placed where no
// display reaches, so nothing it does can show on the user's screens or take
// his front; WebKit is told the window is shown and in front, so pages draw,
// run their timers and get keyboard focus as in Safari's front window. Only
// a handoff (show) puts a tab on his screen, for him to act on.

// A tab's window answers as the key window, so its page has focus. It may
// take the key only while shown for a handoff: AppKit swallows a click on a
// window that may become key and is not, so one off screen never may.
final class TabWindow: NSWindow {
  var shown = false
  override var canBecomeKey: Bool { shown }
  override var canBecomeMain: Bool { shown }
  override var isKeyWindow: Bool { true }
}

struct NavigationReply {
  let id: Int
  let navigation: WKNavigation?
  let url: URL
  let sameDocument: Bool
}

final class Tab {
  let id: String
  let web: WKWebView
  let window: TabWindow
  var clientWindow: String
  let opener: String?
  var navigation: WKNavigation?
  var navigationReply: NavigationReply?
  var frameGeneration = 0
  // While shown for a handoff: the app the user had in front.
  var shownOver: NSRunningApplication??
  var presentation: String?

  init(id: String, web: WKWebView, window: TabWindow, clientWindow: String, opener: String?) {
    self.id = id
    self.web = web
    self.window = window
    self.clientWindow = clientWindow
    self.opener = opener
  }
}

struct Preload {
  let source: String
  let world: WKContentWorld
}

// A Command shortcut waiting for the page's word on whether it took the key
// (Input.swift press), by identity, so a late report finds no other's.
final class KeyWait {
  let run: (Bool) -> Void
  init(_ run: @escaping (Bool) -> Void) { self.run = run }
}

final class Host: NSObject {
  // Far from every display: macOS lets a borderless window sit anywhere.
  static let away = NSPoint(x: -32000, y: -32000)
  static let defaultSize = NSSize(width: 1440, height: 900)
  // The world this app's own scripts run in, which pages cannot see.
  static let hostWorld = WKContentWorld.world(name: "webkit-host")

  let configuration: WKWebViewConfiguration
  var tabs: [String: Tab] = [:]
  var order: [String] = []
  var byView: [ObjectIdentifier: String] = [:]
  // Subframe contexts ("f<frame id>"): their tab and parent context.
  var frames: [String: (tab: String, parent: String)] = [:]
  var active: [String: String] = [:]
  var sizes: [String: NSSize] = [:]
  var lastWindow: String?
  var preloads: [Preload] = []
  var registeredScripts: [String: String] = [:]
  var channels: Set<String> = []
  var keyResults: [String: KeyWait] = [:]
  private var nextTab = 1
  private var nextWindow = 1
  private var observations: [ObjectIdentifier: NSKeyValueObservation] = [:]

  init(ephemeral: Bool) {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = ephemeral ? .nonPersistent() : .default()
    configuration.applicationNameForUserAgent = Host.safariName()
    Private.offScreen(configuration.preferences)
    self.configuration = configuration
    super.init()
    let controller = configuration.userContentController
    controller.add(self, contentWorld: Host.hostWorld, name: "webkitHostFrame")
    controller.add(self, contentWorld: Host.hostWorld, name: "webkitHostKey")
    installScripts()
    NotificationCenter.default.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { [weak self] note in
      // A <select>'s or a page's menu tracks modally, which would hold this
      // app until someone answers it; no one can while no tab is shown.
      guard let self, !self.tabs.values.contains(where: { $0.shownOver != nil }) else { return }
      (note.object as? NSMenu)?.cancelTracking()
    }
  }

  // Safari's name and version, which pages read in the user agent as
  // Safari's own, so sites serve this browser what they serve Safari.
  static func safariName() -> String {
    let info = NSDictionary(contentsOfFile: "/Applications/Safari.app/Contents/Info.plist")
    let version = (info?["CFBundleShortVersionString"] as? String) ?? "27.0"
    return "Version/\(version) Safari/605.1.15"
  }

  // The frame and key reports this app's own world makes in every frame,
  // then the bridge's preloads, in the order they were added.
  func installScripts() {
    let controller = configuration.userContentController
    controller.removeAllUserScripts()
    let hostScript = """
      (() => {
        const h = window.webkit.messageHandlers;
        h.webkitHostFrame.postMessage(String(location.href));
        addEventListener("keydown", (e) => {
          if (!e.metaKey) return;
          setTimeout(() => h.webkitHostKey.postMessage(JSON.stringify({ key: e.key, prevented: e.defaultPrevented })), 0);
        }, true);
      })();
      """
    controller.addUserScript(WKUserScript(source: hostScript, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: Host.hostWorld))
    for p in preloads {
      controller.addUserScript(WKUserScript(source: p.source, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: p.world))
    }
  }

  func world(_ sandbox: String?) -> WKContentWorld {
    guard let sandbox else { return .page }
    return .world(name: sandbox)
  }

  // A channel argument becomes a function that sends its message to the
  // bridge as a script.message event.
  func channelHandler(_ channel: String, _ world: WKContentWorld, worldKey: String) -> String {
    let name = "bidi_\(channel)"
    if channels.insert("\(worldKey)/\(name)").inserted {
      configuration.userContentController.add(self, contentWorld: world, name: name)
    }
    return name
  }

  func tab(_ context: String) throws -> Tab {
    if let t = tabs[context] { return t }
    if let f = frames[context], let t = tabs[f.tab] { return t }
    throw CommandError("no such frame: \(context)")
  }

  func context(of info: WKFrameInfo, in tab: Tab) -> String {
    if info.isMainFrame { return tab.id }
    guard let id = Private.frameID(info) else { return tab.id }
    let context = "f\(id)"
    if frames[context] == nil { adoptFrame(info, id: id, in: tab) }
    return context
  }

  private func adoptFrame(_ info: WKFrameInfo, id: UInt64, in tab: Tab) {
    let parent = Private.parentFrameID(info).map { "f\($0)" }
    let parentContext = parent.flatMap { frames[$0] != nil ? $0 : nil } ?? tab.id
    frames["f\(id)"] = (tab.id, parentContext)
    Wire.event("browsingContext.contextCreated", ["context": "f\(id)", "parent": parentContext, "url": info.request.url?.absoluteString ?? "about:blank", "children": NSNull()])
  }

  // The subframes of tab, children before their parents, so each goes
  // before the frame holding it.
  func dropFrames(of tab: Tab) {
    tab.frameGeneration += 1
    discardFrames(frames.filter { $0.value.tab == tab.id }.keys)
  }

  func liveFrames(_ tab: Tab, done: @escaping ([(info: WKFrameInfo, id: UInt64)]) -> Void) {
    let candidates = frames.filter { $0.value.tab == tab.id }.keys
    let generation = tab.frameGeneration
    Private.frames(tab.web) { list, complete in
      guard self.tabs[tab.id] === tab, tab.frameGeneration == generation else { return done([]) }
      if complete {
        let live = Set(list.map { "f\($0.id)" })
        self.discardFrames(candidates.filter { !live.contains($0) })
      }
      done(list)
    }
  }

  private func discardFrames(_ contexts: some Sequence<String>) {
    for context in contexts.sorted(by: { depth($0) > depth($1) }) {
      guard let frame = frames.removeValue(forKey: context) else { continue }
      Wire.event("browsingContext.contextDestroyed", ["context": context, "parent": frame.parent])
    }
  }

  private func depth(_ context: String) -> Int {
    var n = 0
    var at = frames[context]?.parent
    while let p = at, let up = frames[p] { n += 1; at = up.parent }
    return n
  }

  // MARK: tabs

  @discardableResult
  func makeTab(clientWindow: String, opener: String?, configuration given: WKWebViewConfiguration? = nil) -> Tab {
    let size = sizes[clientWindow] ?? Host.defaultSize
    let window = TabWindow(contentRect: NSRect(origin: Host.away, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.collectionBehavior = [.transient, .ignoresCycle, .stationary]
    window.sharingType = .none
    window.acceptsMouseMovedEvents = true
    let web = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: given ?? configuration)
    Private.keepDrawing(web)
    web.navigationDelegate = self
    web.uiDelegate = self
    window.contentView = web
    window.delegate = self
    window.setFrameOrigin(Host.away)
    window.orderFrontRegardless()
    window.makeFirstResponder(web)
    let id = "t\(nextTab)"
    nextTab += 1
    let tab = Tab(id: id, web: web, window: window, clientWindow: clientWindow, opener: opener)
    tabs[id] = tab
    order.append(id)
    byView[ObjectIdentifier(web)] = id
    if active[clientWindow] == nil { active[clientWindow] = id }
    observations[ObjectIdentifier(web)] = web.observe(\.url, options: [.new]) { [weak self] web, _ in
      guard let self, let id = self.byView[ObjectIdentifier(web)], let url = web.url?.absoluteString else { return }
      Wire.event("browsingContext.historyUpdated", ["context": id, "url": url])
      if let tab = self.tabs[id], let reply = tab.navigationReply,
         reply.sameDocument, self.navigationURL(web.url) == self.navigationURL(reply.url) {
        self.answerNavigation(tab, reply, url: url)
      }
    }
    var created: JSON = ["context": id, "url": "about:blank", "parent": NSNull(), "children": NSNull(), "clientWindow": clientWindow]
    if let opener { created["originalOpener"] = opener }
    Wire.event("browsingContext.contextCreated", created)
    return tab
  }

  func newWindow() -> String {
    let name = "window-\(nextWindow)"
    nextWindow += 1
    return name
  }

  func close(_ tab: Tab) {
    cancelNavigation(tab, "the tab closed")
    dropFrames(of: tab)
    tabs[tab.id] = nil
    order.removeAll { $0 == tab.id }
    byView[ObjectIdentifier(tab.web)] = nil
    observations[ObjectIdentifier(tab.web)] = nil
    keyResults[tab.id] = nil
    if active[tab.clientWindow] == tab.id {
      active[tab.clientWindow] = order.last { tabs[$0]?.clientWindow == tab.clientWindow }
    }
    retireWindowIfEmpty(tab.clientWindow)
    tab.web.navigationDelegate = nil
    tab.web.uiDelegate = nil
    tab.window.delegate = nil
    hide(tab, ended: "closed")
    tab.window.contentView = nil
    tab.window.close()
    Wire.event("browsingContext.contextDestroyed", ["context": tab.id])
  }

  func retireWindowIfEmpty(_ name: String) {
    guard active[name] == nil else { return }
    sizes[name] = nil
    if lastWindow == name { lastWindow = order.last.flatMap { tabs[$0]?.clientWindow } }
  }

  func windowRect(_ clientWindow: String) -> JSON {
    let size = sizes[clientWindow] ?? Host.defaultSize
    return ["x": 0, "y": 0, "width": size.width, "height": size.height]
  }

  func resize(_ clientWindow: String, width: Double?, height: Double?) -> JSON {
    let was = sizes[clientWindow] ?? Host.defaultSize
    let size = NSSize(width: width ?? was.width, height: height ?? was.height)
    guard size.width >= 100, size.height >= 100 else { return windowRect(clientWindow) }
    sizes[clientWindow] = size
    for t in tabs.values where t.clientWindow == clientWindow && t.shownOver == nil {
      t.window.setContentSize(size)
      t.window.setFrameOrigin(Host.away)
    }
    return windowRect(clientWindow)
  }

  // MARK: handoff

  // Puts tab on the user's main display, in front, for him to act on. With
  // another tab shown already, this app is in front: the app to give back
  // is the one that tab will give back.
  func show(_ tab: Tab, presentation: String, takeOver: Bool) {
    if let previous = tab.presentation {
      guard takeOver else { return }
      tab.presentation = presentation
      NSApp.activate(ignoringOtherApps: true)
      tab.window.makeKeyAndOrderFront(nil)
      Wire.event("webkit.presentationEnded", ["context": tab.id, "presentation": previous, "kind": "takenOver"])
      return
    }
    tab.presentation = presentation
    let front = NSWorkspace.shared.frontmostApplication
    let mine = front?.processIdentifier == ProcessInfo.processInfo.processIdentifier
    tab.shownOver = .some(mine ? tabs.values.lazy.compactMap { $0.shownOver }.first ?? nil : front)
    let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let size = tab.window.contentRect(forFrameRect: tab.window.frame).size
    tab.window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
    tab.window.title = "An agent needs you: \(tab.web.title ?? tab.web.url?.host ?? "page")"
    let frame = tab.window.frameRect(forContentRect: NSRect(origin: .zero, size: NSSize(width: min(size.width, screen.width), height: min(size.height, screen.height))))
    tab.window.setFrame(NSRect(x: screen.midX - frame.width / 2, y: screen.midY - frame.height / 2, width: frame.width, height: frame.height), display: true)
    tab.window.shown = true
    NSApp.activate(ignoringOtherApps: true)
    tab.window.makeKeyAndOrderFront(nil)
  }

  // Takes tab off his screen again, and gives him back the app he had in
  // front, unless he went to another meanwhile.
  func hide(_ tab: Tab, ended: String? = nil) {
    guard let over = tab.shownOver else { return }
    let presentation = tab.presentation
    tab.shownOver = nil
    tab.presentation = nil
    tab.window.shown = false
    tab.window.styleMask = [.borderless]
    tab.window.setContentSize(sizes[tab.clientWindow] ?? Host.defaultSize)
    tab.window.setFrameOrigin(Host.away)
    tab.window.orderFrontRegardless()
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier,
       !tabs.values.contains(where: { $0.shownOver != nil }) {
      if let previous = over, previous.processIdentifier != ProcessInfo.processInfo.processIdentifier { previous.activate() } else { NSApp.deactivate() }
    }
    if let ended, let presentation {
      Wire.event("webkit.presentationEnded", ["context": tab.id, "presentation": presentation, "kind": ended])
    }
  }
}

extension Host: NSWindowDelegate {
  // His close button on a shown tab puts it away; the tab stays the agent's.
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    if let tab = tabs.values.first(where: { $0.window === sender }) { hide(tab, ended: "dismissed") }
    return false
  }
}

extension Host: WKScriptMessageHandler {
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let web = message.webView, let id = byView[ObjectIdentifier(web)], let tab = tabs[id] else { return }
    switch message.name {
    case "webkitHostFrame":
      guard !message.frameInfo.isMainFrame, let frameID = Private.frameID(message.frameInfo) else { return }
      let context = "f\(frameID)"
      if frames[context] == nil {
        adoptFrame(message.frameInfo, id: frameID, in: tab)
      } else if let url = message.body as? String {
        Wire.event("browsingContext.navigationCommitted", ["context": context, "url": url])
      }
    case "webkitHostKey":
      guard let text = message.body as? String, let data = text.data(using: .utf8),
            let report = (try? JSONSerialization.jsonObject(with: data)) as? JSON,
            let waiting = keyResults.removeValue(forKey: tab.id) else { return }
      waiting.run(report["prevented"] as? Bool ?? false)
    default:
      guard message.name.hasPrefix("bidi_") else { return }
      let text: String
      if let s = message.body as? String { text = s } else {
        guard let data = try? JSONSerialization.data(withJSONObject: message.body, options: [.fragmentsAllowed]) else { return }
        text = String(decoding: data, as: UTF8.self)
      }
      Wire.event("script.message", ["channel": String(message.name.dropFirst(5)), "data": ["type": "string", "value": text],
                                    "source": ["context": context(of: message.frameInfo, in: tab)]])
    }
  }
}

extension Host: WKNavigationDelegate {
  private func navigatingTab(_ web: WKWebView) -> Tab? {
    byView[ObjectIdentifier(web)].flatMap { tabs[$0] }
  }

  func cancelNavigation(_ tab: Tab, _ reason: String) {
    guard let reply = tab.navigationReply else { return }
    tab.navigationReply = nil
    Wire.failure(reply.id, "could not open \(reply.url.absoluteString): \(reason)")
  }

  private func navigationURL(_ url: URL?) -> URLComponents? {
    guard var parts = url.flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: true) }) else { return nil }
    parts.scheme = parts.scheme?.lowercased()
    parts.host = parts.host?.lowercased()
    if parts.scheme == "http" || parts.scheme == "https" {
      if parts.path.isEmpty { parts.path = "/" }
      if parts.port == (parts.scheme == "https" ? 443 : 80) { parts.port = nil }
    }
    return parts
  }

  func navigate(_ id: Int, tab: Tab, url: URL, wait: Bool) {
    cancelNavigation(tab, "the navigation was replaced")
    var before = wait ? navigationURL(tab.web.url) : nil
    var after = wait ? navigationURL(url) : nil
    let changedFragment = before?.fragment != after?.fragment
    before?.fragment = nil
    after?.fragment = nil
    let sameDocument = changedFragment && before != nil && before == after
    let navigation = url.isFileURL
      ? tab.web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
      : tab.web.load(URLRequest(url: url))
    guard wait else {
      Wire.success(id, ["url": url.absoluteString])
      return
    }
    if sameDocument, navigationURL(tab.web.url) == navigationURL(url), let actual = tab.web.url {
      Wire.success(id, ["url": actual.absoluteString, "sameDocument": true])
    } else if navigation != nil || sameDocument {
      tab.navigationReply = NavigationReply(id: id, navigation: navigation, url: url, sameDocument: sameDocument)
    } else {
      Wire.failure(id, "could not open \(url.absoluteString): WebKit did not start the navigation")
    }
  }

  func webView(_ web: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    guard let tab = navigatingTab(web) else { return }
    tab.navigation = navigation
    Wire.event("browsingContext.navigationStarted", ["context": tab.id, "url": web.url?.absoluteString ?? ""])
  }

  func webView(_ web: WKWebView, didCommit navigation: WKNavigation!) {
    guard let tab = navigatingTab(web), tab.navigation === navigation else { return }
    dropFrames(of: tab)
    let url = web.url?.absoluteString ?? ""
    Wire.event("browsingContext.navigationCommitted", ["context": tab.id, "url": url])
    if let reply = tab.navigationReply, reply.navigation === navigation {
      answerNavigation(tab, reply, url: url)
    }
  }

  func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
    guard let tab = navigatingTab(web), tab.navigation === navigation else { return }
    tab.navigation = nil
    Wire.event("browsingContext.load", ["context": tab.id, "url": web.url?.absoluteString ?? ""])
  }

  private func answerNavigation(_ tab: Tab, _ reply: NavigationReply, url: String) {
    tab.navigationReply = nil
    Wire.success(reply.id, ["url": url, "sameDocument": reply.sameDocument])
  }

  private func navigationFailed(_ web: WKWebView, _ navigation: WKNavigation?, _ error: Error) {
    guard let tab = navigatingTab(web) else { return }
    let nsError = error as NSError
    let interrupted = nsError.domain == "WebKitErrorDomain" && nsError.code == 102
    if tab.navigation === navigation {
      tab.navigation = nil
      Wire.event("browsingContext.navigationFailed", ["context": tab.id, "url": web.url?.absoluteString ?? ""])
    }
    guard let reply = tab.navigationReply, let expected = reply.navigation, expected === navigation else { return }
    if interrupted {
      // WebKit interrupts the provisional load when policy turns it into a download.
      tab.navigationReply = nil
      Wire.success(reply.id, ["interrupted": true])
    } else {
      cancelNavigation(tab, error.localizedDescription)
    }
  }

  func webView(_ web: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    navigationFailed(web, navigation, error)
  }

  func webView(_ web: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    navigationFailed(web, navigation, error)
  }

  func webView(_ web: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    decisionHandler(response.canShowMIMEType ? .allow : .download)
  }

  func webView(_ web: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webView(_ web: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webViewWebContentProcessDidTerminate(_ web: WKWebView) {
    if let tab = navigatingTab(web) { cancelNavigation(tab, "the page process closed") }
    web.reload()
  }
}

extension Host: WKDownloadDelegate {
  // Into Downloads, as Safari saves one, under a name not taken yet.
  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                completionHandler: @escaping (URL?) -> Void) {
    let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
    let name = (suggestedFilename as NSString).lastPathComponent
    let stem = (name as NSString).deletingPathExtension
    let ext = (name as NSString).pathExtension
    var url = folder.appendingPathComponent(name)
    var n = 2
    while FileManager.default.fileExists(atPath: url.path) {
      url = folder.appendingPathComponent(ext.isEmpty ? "\(stem)-\(n)" : "\(stem)-\(n).\(ext)")
      n += 1
    }
    completionHandler(url)
  }
}

extension Host: WKUIDelegate {
  // A page's new window or target=_blank link: a tab beside its opener.
  func webView(_ web: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
               windowFeatures: WKWindowFeatures) -> WKWebView? {
    guard let id = byView[ObjectIdentifier(web)], let opener = tabs[id] else { return nil }
    return makeTab(clientWindow: opener.clientWindow, opener: id, configuration: configuration).web
  }

  func webViewDidClose(_ web: WKWebView) {
    guard let id = byView[ObjectIdentifier(web)], let tab = tabs[id] else { return }
    close(tab)
  }

  // The extension answers a page's dialogs in the page (dialogs.js); one
  // that reaches here has no one to answer it.
  func webView(_ web: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping () -> Void) {
    completionHandler()
  }

  func webView(_ web: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping (Bool) -> Void) {
    completionHandler(false)
  }

  func webView(_ web: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
               initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
    completionHandler(nil)
  }

  func webView(_ web: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping ([URL]?) -> Void) {
    completionHandler(nil)
  }

  func webView(_ web: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
               type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(.deny)
  }

  // A right click's menu would track modally on no screen: the page still
  // hears contextmenu, and no menu opens.
  @objc(_webView:getContextMenuFromProposedMenu:forElement:userInfo:completionHandler:)
  func contextMenu(_ web: WKWebView, proposed: NSMenu, element: AnyObject, userInfo: AnyObject?, completionHandler: @escaping (NSMenu?) -> Void) {
    completionHandler(nil)
  }
}
