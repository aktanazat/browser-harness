import AppKit
import UniformTypeIdentifiers
import WebKit

// The agents' own browser: Safari's engine with no window anyone sees.

// A tab's window answers as the key window, so its page has focus.
final class TabWindow: NSWindow {
  var shown = false
  override var canBecomeKey: Bool { shown }
  override var canBecomeMain: Bool { shown }
  override var isKeyWindow: Bool { shown ? super.isKeyWindow : true }
}

struct NavigationReply {
  let id: Int
  let navigation: WKNavigation?
  let url: URL
  let sameDocument: Bool
}

typealias LiveFrame = (info: WKFrameInfo, id: UInt64)

struct ArmedDownload {
  let id: String
  let directory: URL
  let deadline: Date
  var active: ObjectIdentifier?
  weak var download: WKDownload?
}

enum DownloadEntry {
  case user(tab: String, destination: (temporary: URL, folder: URL, name: String)?)
  case armed(tab: String, downloadId: String, directory: URL, originalUrl: String,
             file: (destination: URL, name: String, mimeType: String, url: String)?)
}

final class Tab {
  let id: String
  let web: WKWebView
  let window: TabWindow
  var clientWindow: String
  let opener: String?
  var navigation: WKNavigation?
  var navigationReply: NavigationReply?
  var localFile: URL?
  var address: URL? {
    let url = web.url
    return url?.scheme == "about" ? localFile ?? url : url
  }
  var downloadInterrupted = false
  var frameGeneration = 0
  var frameLookups: [Int: [([LiveFrame]) -> Void]] = [:]
  var frameRefreshPending = false
  var nextFrameCallbacks: [([LiveFrame]) -> Void] = []
  var frameInfoCache: [String: WKFrameInfo] = [:]
  var processTerminations: [Date] = []
  var inputQueue: [(id: Int, params: JSON)] = []
  var activeInput: Int?
  // While shown for a handoff: the app the user had in front.
  var shownOver: NSRunningApplication??
  var presentation: String?
  var dialogArmed = false
  var dialogAccept = false
  var dialogText: String?
  var dialogLog: [JSON] = []
  var lastActive = Date()
  var hibernated = false
  var armedDownload: ArmedDownload?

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
  let key: String
  let run: (Bool) -> Void
  init(key: String, run: @escaping (Bool) -> Void) {
    self.key = key
    self.run = run
  }
}

final class Host: NSObject {
  // Far from every display: macOS lets a borderless window sit anywhere.
  static let away = NSPoint(x: -32000, y: -32000)
  static let defaultSize = NSSize(width: 1440, height: 900)
  static let hiddenBehavior: NSWindow.CollectionBehavior = [.transient, .ignoresCycle, .stationary]
  static let browserSchemes: Set<String> = ["http", "https", "about", "data", "blob", "javascript"]
  // The world this app's own scripts run in, which pages cannot see.
  static let hostWorld = WKContentWorld.world(name: "webkit-host")

  let configuration: WKWebViewConfiguration
  let fastReadConfiguration: WKWebViewConfiguration
  var fastReadReady = false
  var fastReadWaiters: [() -> Void] = []
  var fastReadRuleList: WKContentRuleList?
  var ephemeralRuleDir: URL?
  var tabs: [String: Tab] = [:]
  var order: [String] = []
  var byView: [ObjectIdentifier: String] = [:]
  // Subframe contexts ("f<frame id>"): their tab and parent context.
  var frames: [String: (tab: String, parent: String, url: String)] = [:]
  var active: [String: String] = [:]
  var sizes: [String: NSSize] = [:]
  var lastWindow: String?
  var preloads: [Preload] = []
  var registeredScripts: [String: String] = [:]
  var channels: Set<String> = []
  var replyChannels: Set<String> = []
  var replyHandlers: [Int: (tab: String, handler: (Any?, String?) -> Void)] = [:]
  var nextReplyId = 1
  var keyResults: [String: KeyWait] = [:]
  // HTTP sign-ins waiting for the bridge to answer them from the login vault (webkit.authChallenge, webkit:answerAuth).
  var authWaits: [Int: (tab: String, challenge: URLAuthenticationChallenge, done: (URLSession.AuthChallengeDisposition, URLCredential?) -> Void)] = [:]
  var nextAuth = 1
  var cookieIdentity: Task<String?, Never>?
  var idleHibernateSeconds: TimeInterval = 300
  var hibernationTimer: Timer?
  var downloads: [ObjectIdentifier: DownloadEntry] = [:]
  private var nextTab = 1
  private var nextWindow = 1
  private var observations: [ObjectIdentifier: NSKeyValueObservation] = [:]

  private var controllers: [WKUserContentController] {
    [configuration.userContentController, fastReadConfiguration.userContentController]
  }

  init(ephemeral: Bool) {
    let name = Host.safariName()
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = ephemeral ? .nonPersistent() : .default()
    configuration.applicationNameForUserAgent = name
    configuration.mediaTypesRequiringUserActionForPlayback = .all
    Private.offScreen(configuration.preferences)
    self.configuration = configuration

    let fast = WKWebViewConfiguration()
    fast.websiteDataStore = configuration.websiteDataStore
    fast.applicationNameForUserAgent = name
    fast.mediaTypesRequiringUserActionForPlayback = .all
    Private.offScreen(fast.preferences)
    self.fastReadConfiguration = fast

    super.init()
    Private.probe(WKWebView(frame: .zero, configuration: configuration))
    for controller in controllers {
      controller.add(self, contentWorld: Host.hostWorld, name: "webkitHostFrame")
      controller.add(self, contentWorld: Host.hostWorld, name: "webkitHostKey")
    }
    installScripts()
    compileFastReadRules(ephemeral: ephemeral)
    hibernationTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
      self?.sweepIdleTabs()
    }
    NotificationCenter.default.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { note in
      let key = NSApp.keyWindow
      let allowedKey = (key as? TabWindow)?.shown == true || (key?.sheetParent as? TabWindow)?.shown == true
      let eventAllowed = (NSApp.currentEvent?.window as? TabWindow)?.shown != false
      guard allowedKey && eventAllowed else {
        (note.object as? NSMenu)?.cancelTracking()
        return
      }
    }
  }

  deinit {
    cleanup()
  }

  func cleanup() {
    hibernationTimer?.invalidate()
    hibernationTimer = nil
    if let dir = ephemeralRuleDir {
      try? FileManager.default.removeItem(at: dir)
      ephemeralRuleDir = nil
    }
  }

  private func compileFastReadRules(ephemeral: Bool) {
    let finish: (WKContentRuleList?) -> Void = { [weak self] list in
      guard let self else { return }
      if let list {
        self.fastReadRuleList = list
        self.fastReadConfiguration.userContentController.add(list)
      }
      self.fastReadReady = true
      let waiters = self.fastReadWaiters
      self.fastReadWaiters.removeAll()
      for w in waiters { w() }
    }
    let store: WKContentRuleListStore?
    if ephemeral {
      let dir = FileManager.default.temporaryDirectory.appendingPathComponent("bh-rules-\(UUID().uuidString)", isDirectory: true)
      do {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        ephemeralRuleDir = dir
        store = WKContentRuleListStore(url: dir)
      } catch {
        store = nil
      }
    } else {
      store = WKContentRuleListStore.default()
    }
    guard let store else {
      finish(nil)
      return
    }
    let rules = """
      [
        {"trigger":{"url-filter":".*","resource-type":["image","font","media"]},"action":{"type":"block"}},
        {"trigger":{"url-filter":".*","if-domain":["*google-analytics.com","*googletagmanager.com","*doubleclick.net","*connect.facebook.net","*hotjar.com","*cdn.segment.com","*api.mixpanel.com","*fullstory.com","*clarity.ms","*adsrvr.org","*adnxs.com","*criteo.com"]},"action":{"type":"block"}}
      ]
      """
    store.compileContentRuleList(forIdentifier: "fast-read", encodedContentRuleList: rules) { list, _ in
      DispatchQueue.main.async { finish(list) }
    }
  }

  // Safari's name and version, which pages read in the user agent as
  // Safari's own, so sites serve this browser what they serve Safari.
  static func safariName() -> String {
    let info = NSDictionary(contentsOfFile: "/Applications/Safari.app/Contents/Info.plist")
    let version = (info?["CFBundleShortVersionString"] as? String) ?? "27.0"
    return "Version/\(version) Safari/605.1.15"
  }

  // Installs host frame/key scripts and bridge preloads into both WebView configurations.
  func installScripts() {
    let hostScript = """
      (() => {
        const h = window.webkit.messageHandlers;
        const frame = h.webkitHostFrame;
        const here = () => frame.postMessage(String(location.href));
        const refresh = () => frame.postMessage(null);
        if (window !== window.top) {
          here();
          addEventListener("pageshow", (e) => { if (e.isTrusted && e.persisted) here(); });
          addEventListener("pagehide", (e) => { if (e.isTrusted && !e.persisted) refresh(); });
          addEventListener("hashchange", (e) => { if (e.isTrusted) here(); });
        }
        const embedded = "iframe, frame, object, embed";
        new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.removedNodes) {
              if (node.nodeType === 1 && (node.matches(embedded) || node.querySelector(embedded))) {
                refresh();
                return;
              }
            }
          }
        }).observe(document, { childList: true, subtree: true });
        addEventListener("keydown", (e) => {
          if (!e.isTrusted || !e.metaKey) return;
          setTimeout(() => h.webkitHostKey.postMessage(JSON.stringify({ key: e.key, prevented: e.defaultPrevented })), 0);
        }, true);
      })();
      """
    for controller in controllers {
      controller.removeAllUserScripts()
      controller.addUserScript(WKUserScript(source: hostScript, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: Host.hostWorld))
      for p in preloads {
        controller.addUserScript(WKUserScript(source: p.source, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: p.world))
      }
    }
  }

  func world(_ sandbox: String?) -> WKContentWorld {
    guard let sandbox else { return .page }
    return .world(name: sandbox)
  }

  // Registers a one-way message handler across all controllers and returns its JS handler name.
  func channelHandler(_ channel: String, _ world: WKContentWorld, worldKey: String) -> String {
    let name = "bidi_\(channel)"
    if channels.insert("\(worldKey)/\(name)").inserted {
      for controller in controllers {
        controller.add(self, contentWorld: world, name: name)
      }
    }
    return name
  }

  // Registers a promise-returning WKScriptMessageHandlerWithReply handler across all controllers.
  func replyChannelHandler(_ channel: String, _ world: WKContentWorld, worldKey: String) -> String {
    let name = "bidi_rpc_\(channel)"
    if replyChannels.insert("\(worldKey)/\(name)").inserted {
      for controller in controllers {
        controller.addScriptMessageHandler(self, contentWorld: world, name: name)
      }
    }
    return name
  }

  func answerMessageReply(replyId: Int, ok: Bool, value: String?, error: String?) {
    guard let pending = replyHandlers.removeValue(forKey: replyId) else { return }
    if ok {
      pending.handler(value ?? "null", nil)
    } else {
      pending.handler(nil, error ?? "extension error")
    }
  }

  func tab(_ context: String) throws -> Tab {
    if let t = tabs[context] { return t }
    if let f = frames[context], let t = tabs[f.tab] { return t }
    throw CommandError("no such frame: \(context)")
  }

  func context(of info: WKFrameInfo, in tab: Tab) -> String? {
    if info.isMainFrame { return tab.id }
    guard let id = Private.frameID(info) else { return nil }
    let context = "f\(id)"
    if frames[context] == nil { adoptFrame(info, id: id, in: tab) }
    tab.frameInfoCache[context] = info
    return context
  }

  private func adoptFrame(_ info: WKFrameInfo, id: UInt64, in tab: Tab) {
    let parent = Private.parentFrameID(info).map { "f\($0)" }
    let parentContext = parent.flatMap { frames[$0] != nil ? $0 : nil } ?? tab.id
    let url = info.request.url?.absoluteString ?? "about:blank"
    frames["f\(id)"] = (tab.id, parentContext, url)
    tab.frameInfoCache["f\(id)"] = info
    Wire.event("browsingContext.contextCreated", ["context": "f\(id)", "parent": parentContext, "url": url, "children": NSNull()])
  }

  // Drops all cached/tracked subframes for a tab, leaf-first.
  func dropFrames(of tab: Tab) {
    tab.frameGeneration += 1
    tab.frameRefreshPending = false
    let pending = tab.frameLookups
    tab.frameLookups.removeAll()
    let queued = tab.nextFrameCallbacks
    tab.nextFrameCallbacks.removeAll()
    tab.frameInfoCache.removeAll()
    for callbacks in pending.values {
      for callback in callbacks { callback([]) }
    }
    for callback in queued { callback([]) }
    discardFrames(frames.filter { $0.value.tab == tab.id }.keys)
  }

  func liveFrames(_ tab: Tab, done: @escaping ([LiveFrame]) -> Void) {
    let generation = tab.frameGeneration
    if tab.frameLookups[generation] != nil {
      if tab.frameRefreshPending {
        tab.nextFrameCallbacks.append(done)
      } else {
        tab.frameLookups[generation]?.append(done)
      }
      return
    }
    tab.frameLookups[generation] = [done]
    let candidates = frames.filter { $0.value.tab == tab.id }.keys
    Private.frames(tab.web) { list, complete in
      let callbacks = tab.frameLookups.removeValue(forKey: generation) ?? []
      guard self.tabs[tab.id] === tab, tab.frameGeneration == generation else {
        for callback in callbacks { callback([]) }
        return
      }
      for (info, id) in list {
        tab.frameInfoCache["f\(id)"] = info
      }
      if complete {
        let live = Set(list.map { "f\($0.id)" })
        self.discardFrames(candidates.filter { !live.contains($0) })
        for key in Array(tab.frameInfoCache.keys) where !live.contains(key) {
          tab.frameInfoCache.removeValue(forKey: key)
        }
      }
      for callback in callbacks { callback(list) }
      if tab.frameRefreshPending || !tab.nextFrameCallbacks.isEmpty {
        tab.frameRefreshPending = false
        let queued = tab.nextFrameCallbacks
        tab.nextFrameCallbacks = []
        self.liveFrames(tab) { fresh in
          for callback in queued { callback(fresh) }
        }
      }
    }
  }

  private func discardFrames(_ contexts: some Sequence<String>) {
    for context in contexts.sorted(by: { depth($0) > depth($1) }) {
      guard let frame = frames.removeValue(forKey: context) else { continue }
      tabs[frame.tab]?.frameInfoCache.removeValue(forKey: context)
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
    window.collectionBehavior = Host.hiddenBehavior
    window.sharingType = .none
    window.acceptsMouseMovedEvents = true
    let web = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: given ?? configuration)
    Private.keepDrawing(web)
    Private.setMuted(web, true)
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
      guard let self, let id = self.byView[ObjectIdentifier(web)], let tab = self.tabs[id], let url = tab.address?.absoluteString else { return }
      Wire.event("browsingContext.historyUpdated", ["context": id, "url": url])
      if let reply = tab.navigationReply,
         reply.sameDocument, self.navigationURL(web.url) == self.navigationURL(reply.url) {
        self.answerNavigation(tab, reply, url: url)
      }
    }
    var created: JSON = ["context": id, "url": "about:blank", "parent": NSNull(), "children": NSNull(), "clientWindow": clientWindow]
    if let opener { created["originalOpener"] = opener }
    Wire.event("browsingContext.contextCreated", created)
    return tab
  }

  func ephemeralConfiguration(fastRead: Bool) -> WKWebViewConfiguration {
    let base = (fastRead && fastReadRuleList != nil) ? fastReadConfiguration : configuration
    let cfg = base.copy() as! WKWebViewConfiguration
    cfg.userContentController = base.userContentController
    cfg.websiteDataStore = .nonPersistent()
    return cfg
  }

  func createFastReadTab(clientWindow: String, opener: String?, ephemeralStore: Bool = false, done: @escaping (Tab) -> Void) {
    let spawn = { [weak self] in
      guard let self else { return }
      let config = ephemeralStore
        ? self.ephemeralConfiguration(fastRead: true)
        : (self.fastReadRuleList != nil ? self.fastReadConfiguration : nil)
      done(self.makeTab(clientWindow: clientWindow, opener: opener, configuration: config))
    }
    if fastReadReady { spawn() } else { fastReadWaiters.append(spawn) }
  }

  func touch(_ tab: Tab) {
    tab.lastActive = Date()
    if tab.hibernated {
      tab.hibernated = false
      Private.setOcclusionDetection(tab.web, false)
      tab.web.setAllMediaPlaybackSuspended(false)
    }
  }

  func hibernate(_ tab: Tab) -> Bool {
    guard tab.shownOver == nil, tab.navigation == nil, tab.navigationReply == nil,
          tab.activeInput == nil, tab.armedDownload == nil else {
      return false
    }
    if !tab.hibernated {
      tab.hibernated = true
      tab.web.setAllMediaPlaybackSuspended(true)
      Private.setOcclusionDetection(tab.web, true)
    }
    return true
  }

  func sweepIdleTabs() {
    guard idleHibernateSeconds > 0 else { return }
    let now = Date()
    for tab in tabs.values where !tab.hibernated && now.timeIntervalSince(tab.lastActive) >= idleHibernateSeconds {
      _ = hibernate(tab)
    }
  }

  func activeArmedDownload(for tab: Tab) -> ArmedDownload? {
    guard let armed = tab.armedDownload else { return nil }
    if armed.active == nil && Date() > armed.deadline {
      cancelArmedDownload(for: tab, downloadId: armed.id)
      return nil
    }
    return armed
  }

  func cancelArmedDownload(for tab: Tab, downloadId: String? = nil) {
    guard let armed = tab.armedDownload, downloadId == nil || armed.id == downloadId else { return }
    tab.armedDownload = nil
    if let activeId = armed.active {
      downloads.removeValue(forKey: activeId)
    }
    armed.download?.cancel { _ in }
    try? FileManager.default.removeItem(at: armed.directory)
  }

  func newWindow() -> String {
    let name = "window-\(nextWindow)"
    nextWindow += 1
    return name
  }

  func close(_ tab: Tab) {
    cancelNavigation(tab, "the tab closed")
    cancelArmedDownload(for: tab)
    for (id, wait) in authWaits where wait.tab == tab.id {
      authWaits.removeValue(forKey: id)
      wait.done(.cancelAuthenticationChallenge, nil)
    }
    for (rid, entry) in replyHandlers where entry.tab == tab.id {
      replyHandlers.removeValue(forKey: rid)
      entry.handler(nil, "the tab closed")
    }
    dropFrames(of: tab)
    tabs[tab.id] = nil
    order.removeAll { $0 == tab.id }
    byView[ObjectIdentifier(tab.web)] = nil
    observations[ObjectIdentifier(tab.web)] = nil
    keyResults[tab.id] = nil
    cancelInput(tab)
    if active[tab.clientWindow] == tab.id {
      active[tab.clientWindow] = order.last { tabs[$0]?.clientWindow == tab.clientWindow }
    }
    retireWindowIfEmpty(tab.clientWindow)
    tab.web.navigationDelegate = nil
    tab.web.uiDelegate = nil
    tab.window.delegate = nil
    if let sheet = tab.window.attachedSheet { tab.window.endSheet(sheet, returnCode: .cancel) }
    tab.web.stopLoading()
    hide(tab, ended: "closed", closing: true)
    let process = Private.processIdentifier(tab.web)
    if !tabs.values.contains(where: { Private.processIdentifier($0.web) == process }) { Private.endProcess(tab.web) }
    Private.close(tab.web)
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

  // Any size a window can take: AppKit and WebKit take sizes far past any display (40,000 points checked on 12-09).
  func resize(_ clientWindow: String, width: Double?, height: Double?) throws -> JSON {
    let was = sizes[clientWindow] ?? Host.defaultSize
    let size = NSSize(width: width ?? was.width, height: height ?? was.height)
    guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else {
      throw CommandError("width and height must be numbers over 0")
    }
    sizes[clientWindow] = size
    for t in tabs.values where t.clientWindow == clientWindow && t.shownOver == nil {
      t.window.setContentSize(size)
      t.window.setFrameOrigin(Host.away)
    }
    return windowRect(clientWindow)
  }

  // MARK: handoff

  // Puts tab on the user's main display, in front, for him to act on.
  func show(_ tab: Tab, presentation: String, takeOver: Bool) {
    touch(tab)
    Private.setMuted(tab.web, false)
    if let previous = tab.presentation {
      guard takeOver else { return }
      tab.presentation = presentation
      NSApp.activate(ignoringOtherApps: true)
      if tab.window.isMiniaturized { tab.window.deminiaturize(nil) }
      tab.window.makeKeyAndOrderFront(nil)
      Wire.event("webkit.presentationEnded", ["context": tab.id, "presentation": previous, "kind": "takenOver"])
      return
    }
    tab.presentation = presentation
    let front = NSWorkspace.shared.frontmostApplication
    let mine = front?.processIdentifier == ProcessInfo.processInfo.processIdentifier
    tab.shownOver = .some(mine ? tabs.values.lazy.compactMap { $0.shownOver }.first ?? nil : front)
    let mouse = NSEvent.mouseLocation
    let screen = (NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let size = tab.window.contentRect(forFrameRect: tab.window.frame).size
    tab.window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
    let title = tab.web.title.flatMap { $0.isEmpty ? nil : $0 } ?? tab.web.url?.host ?? "page"
    tab.window.title = "An agent needs you: \(title)"
    tab.window.sharingType = .readOnly
    tab.window.collectionBehavior = []
    let frame = tab.window.frameRect(forContentRect: NSRect(origin: .zero, size: NSSize(width: min(size.width, screen.width), height: min(size.height, screen.height))))
    tab.window.setFrame(NSRect(x: screen.midX - frame.width / 2, y: screen.midY - frame.height / 2, width: frame.width, height: frame.height), display: true)
    tab.window.shown = true
    NSApp.setActivationPolicy(.regular)
    NSApp.activate(ignoringOtherApps: true)
    if tab.window.isMiniaturized { tab.window.deminiaturize(nil) }
    tab.window.makeKeyAndOrderFront(nil)
  }

  // Takes tab off his screen again, and gives him back the app he had in
  // front, unless he went to another meanwhile.
  func hide(_ tab: Tab, ended: String? = nil, closing: Bool = false) {
    guard let over = tab.shownOver else { return }
    let presentation = tab.presentation
    if let sheet = tab.window.attachedSheet { tab.window.endSheet(sheet, returnCode: .cancel) }
    tab.shownOver = nil
    tab.presentation = nil
    tab.window.sharingType = .none
    tab.window.shown = false
    if !closing { Private.setMuted(tab.web, true) }
    if !closing, tab.window.isMiniaturized { tab.window.deminiaturize(nil) }
    tab.window.orderOut(nil)
    if !closing {
      tab.window.collectionBehavior = Host.hiddenBehavior
      tab.window.styleMask = [.borderless]
      tab.window.setContentSize(sizes[tab.clientWindow] ?? Host.defaultSize)
      tab.window.setFrameOrigin(Host.away)
      tab.window.orderFrontRegardless()
    }
    if !tabs.values.contains(where: { $0.shownOver != nil }) {
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier {
        if let previous = over, previous.processIdentifier != ProcessInfo.processInfo.processIdentifier { previous.activate() } else { NSApp.deactivate() }
      }
      NSApp.setActivationPolicy(.accessory)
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

extension Host: WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
  private func encodeMessageBody(_ body: Any) -> String? {
    if let s = body as? String { return s }
    guard JSONSerialization.isValidJSONObject([body]),
          let data = try? JSONSerialization.data(withJSONObject: body, options: [.fragmentsAllowed]) else { return nil }
    return String(decoding: data, as: UTF8.self)
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let web = message.webView, let id = byView[ObjectIdentifier(web)], let tab = tabs[id] else { return }
    switch message.name {
    case "webkitHostFrame":
      if message.body is NSNull {
        guard frames.values.contains(where: { $0.tab == tab.id }) else { return }
        if tab.frameLookups[tab.frameGeneration] != nil {
          tab.frameRefreshPending = true
        } else {
          liveFrames(tab) { _ in }
        }
        return
      }
      guard !message.frameInfo.isMainFrame, let frameID = Private.frameID(message.frameInfo) else { return }
      let context = "f\(frameID)"
      if frames[context] == nil { adoptFrame(message.frameInfo, id: frameID, in: tab) }
      tab.frameInfoCache[context] = message.frameInfo
      if let url = message.body as? String, frames[context]?.url != url {
        frames[context]?.url = url
        Wire.event("browsingContext.navigationCommitted", ["context": context, "url": url])
      }
    case "webkitHostKey":
      guard let text = message.body as? String, let data = text.data(using: .utf8),
            let report = (try? JSONSerialization.jsonObject(with: data)) as? JSON,
            let key = report["key"] as? String, let waiting = keyResults[tab.id], waiting.key == key.lowercased() else { return }
      keyResults[tab.id] = nil
      waiting.run(report["prevented"] as? Bool ?? false)
    default:
      guard message.name.hasPrefix("bidi_"), let context = context(of: message.frameInfo, in: tab),
            let text = encodeMessageBody(message.body) else { return }
      if !message.frameInfo.isMainFrame { tab.frameInfoCache[context] = message.frameInfo }
      Wire.event("script.message", ["channel": String(message.name.dropFirst(5)), "data": ["type": "string", "value": text],
                                    "source": ["context": context]])
    }
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                             replyHandler: @escaping (Any?, String?) -> Void) {
    guard message.name.hasPrefix("bidi_rpc_"), let web = message.webView,
          let id = byView[ObjectIdentifier(web)], let tab = tabs[id],
          let context = context(of: message.frameInfo, in: tab),
          let text = encodeMessageBody(message.body) else {
      replyHandler(nil, "unknown reply handler")
      return
    }
    if !message.frameInfo.isMainFrame { tab.frameInfoCache[context] = message.frameInfo }
    let replyId = nextReplyId
    nextReplyId += 1
    replyHandlers[replyId] = (tab.id, replyHandler)
    Wire.event("script.message", ["channel": String(message.name.dropFirst(9)), "replyId": replyId,
                                  "data": ["type": "string", "value": text], "source": ["context": context]])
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
    tab.downloadInterrupted = false
    let scheme = url.scheme?.lowercased() ?? ""
    if !url.isFileURL && !Host.browserSchemes.contains(scheme) {
      return Wire.failure(id, "could not open the address: it requires an external application")
    }
    if scheme == "javascript" && wait {
      return Wire.failure(id, "javascript: URLs do not navigate")
    }
    var before = wait ? navigationURL(tab.address) : nil
    var after = wait ? navigationURL(url) : nil
    let changedFragment = before?.fragment != after?.fragment
    let hasAfterFragment = after?.fragment != nil
    if let before, before == after, before.fragment != nil, let actual = tab.web.url {
      Wire.success(id, ["url": actual.absoluteString, "sameDocument": true])
      return
    }
    before?.fragment = nil
    after?.fragment = nil
    let sameDocument = changedFragment && hasAfterFragment && before != nil && before == after
    let navigation: WKNavigation?
    if url.isFileURL {
      var bare = URLComponents(url: url, resolvingAgainstBaseURL: true)
      bare?.fragment = nil
      bare?.query = nil
      guard url.host == nil || url.host == "" || url.host == "localhost",
            let readingURL = bare?.url,
            !readingURL.path.isEmpty,
            (try? readingURL.resolvingSymlinksInPath().resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
            let bytes = try? Data(contentsOf: readingURL, options: .mappedIfSafe) else {
        return Wire.failure(id, "the file does not exist or is not a readable regular file")
      }
      let mime = UTType(filenameExtension: readingURL.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
      tab.localFile = url
      navigation = tab.web.load(bytes, mimeType: mime, characterEncodingName: "UTF-8", baseURL: URL(string: "about:blank")!)
    } else {
      tab.localFile = nil
      navigation = tab.web.load(URLRequest(url: url))
    }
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
    Wire.event("browsingContext.navigationStarted", ["context": tab.id, "url": tab.address?.absoluteString ?? ""])
  }

  func webView(_ web: WKWebView, didCommit navigation: WKNavigation!) {
    guard let tab = navigatingTab(web) else { return }
    let url = tab.address?.absoluteString ?? ""
    if tab.navigation === navigation {
      dropFrames(of: tab)
      Wire.event("browsingContext.navigationCommitted", ["context": tab.id, "url": url])
    }
    if let reply = tab.navigationReply, reply.navigation === navigation {
      answerNavigation(tab, reply, url: url)
    }
  }

  func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
    guard let tab = navigatingTab(web), tab.navigation === navigation else { return }
    tab.navigation = nil
    Wire.event("browsingContext.load", ["context": tab.id, "url": tab.address?.absoluteString ?? ""])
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
      Wire.event("browsingContext.navigationFailed", ["context": tab.id, "url": tab.address?.absoluteString ?? ""])
    }
    guard let reply = tab.navigationReply, let expected = reply.navigation, expected === navigation else { return }
    if interrupted && tab.downloadInterrupted {
      // WebKit interrupts the provisional load when policy turns it into a download.
      tab.downloadInterrupted = false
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

  func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction,
               decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url, let scheme = url.scheme?.lowercased(),
          let tab = navigatingTab(web) else { return decisionHandler(.cancel) }
    let shown = tab.shownOver != nil
    if !Host.browserSchemes.contains(scheme) {
      if scheme != "file" && shown && action.navigationType == .linkActivated { NSWorkspace.shared.open(url) }
      return decisionHandler(.cancel)
    }
    if action.targetFrame?.isMainFrame == true && scheme != "about" { tab.localFile = nil }
    if action.shouldPerformDownload {
      tab.downloadInterrupted = true
      let canDownload = shown || activeArmedDownload(for: tab) != nil
      return decisionHandler(canDownload ? .download : .cancel)
    }
    decisionHandler(.allow)
  }

  // An HTTP sign-in (Basic, Digest, NTLM) is answered from the login vault the bridge reads, as passwords fill does; with
  // no single saved login for the site, the user answers it only on a tab shown to him in a handoff.
  func webView(_ web: WKWebView, didReceive challenge: URLAuthenticationChallenge,
               completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    let space = challenge.protectionSpace
    let methods = [NSURLAuthenticationMethodHTTPBasic, NSURLAuthenticationMethodHTTPDigest,
                   NSURLAuthenticationMethodNTLM, NSURLAuthenticationMethodNegotiate, NSURLAuthenticationMethodDefault]
    guard methods.contains(space.authenticationMethod) else {
      return completionHandler(.performDefaultHandling, nil)
    }
    guard let tab = navigatingTab(web) else { return completionHandler(.cancelAuthenticationChallenge, nil) }
    let id = nextAuth
    nextAuth += 1
    authWaits[id] = (tab.id, challenge, completionHandler)
    Wire.event("webkit.authChallenge", [
      "context": tab.id, "challenge": id, "host": space.host, "port": space.port,
      "protocol": space.protocol ?? "", "realm": space.realm ?? "", "method": space.authenticationMethod,
      "proxy": space.isProxy(), "failures": challenge.previousFailureCount,
    ])
  }

  // The bridge's answer to an HTTP sign-in: the vault's login, or none.
  func answerAuth(_ id: Int, username: String?, password: String?) {
    guard let wait = authWaits.removeValue(forKey: id) else { return }
    if let username, let password {
      return wait.done(.useCredential, URLCredential(user: username, password: password, persistence: .forSession))
    }
    guard let tab = tabs[wait.tab], tab.shownOver != nil, tab.window.attachedSheet == nil else {
      return wait.done(.cancelAuthenticationChallenge, nil)
    }
    let space = wait.challenge.protectionSpace
    let alert = NSAlert()
    alert.messageText = "Sign in to \(space.host)"
    alert.informativeText = space.isProxy() ? "The network proxy requires a username and password." : "This page requires a username and password."
    alert.addButton(withTitle: "Sign In")
    alert.addButton(withTitle: "Cancel")
    let fields = NSStackView()
    fields.orientation = .vertical
    fields.alignment = .leading
    let usernameField = NSTextField(string: wait.challenge.proposedCredential?.user ?? "")
    usernameField.placeholderString = "Username"
    let passwordField = NSSecureTextField(string: "")
    passwordField.placeholderString = "Password"
    for field in [usernameField, passwordField] {
      fields.addArrangedSubview(field)
      field.widthAnchor.constraint(equalToConstant: 240).isActive = true
    }
    fields.setFrameSize(fields.fittingSize)
    alert.accessoryView = fields
    alert.window.initialFirstResponder = usernameField
    alert.beginSheetModal(for: tab.window) { response in
      guard response == .alertFirstButtonReturn, tab.shownOver != nil else {
        return wait.done(.cancelAuthenticationChallenge, nil)
      }
      wait.done(.useCredential, URLCredential(user: usernameField.stringValue, password: passwordField.stringValue, persistence: .forSession))
    }
  }

  func webView(_ web: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
    let isAttachment = disposition.range(of: #"^\s*attachment(?:\s*;|$)"#, options: [.regularExpression, .caseInsensitive]) != nil
    if response.canShowMIMEType && !isAttachment { return decisionHandler(.allow) }
    guard let tab = navigatingTab(web) else { return decisionHandler(.cancel) }
    tab.downloadInterrupted = true
    let canDownload = tab.shownOver != nil || activeArmedDownload(for: tab) != nil
    decisionHandler(canDownload ? .download : .cancel)
  }

  func webView(_ web: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
    acceptDownload(download, from: web)
  }

  func webView(_ web: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
    acceptDownload(download, from: web)
  }

  private func acceptDownload(_ download: WKDownload, from web: WKWebView) {
    guard let tab = navigatingTab(web) else { return download.cancel { _ in } }
    let id = ObjectIdentifier(download)
    if tab.shownOver != nil {
      downloads[id] = .user(tab: tab.id, destination: nil)
      download.delegate = self
      return
    }
    if var armed = activeArmedDownload(for: tab), armed.active == nil {
      armed.active = id
      armed.download = download
      tab.armedDownload = armed
      downloads[id] = .armed(tab: tab.id, downloadId: armed.id, directory: armed.directory,
                             originalUrl: download.originalRequest?.url?.absoluteString ?? "", file: nil)
      download.delegate = self
      return
    }
    download.cancel { _ in }
  }

  func webViewWebContentProcessDidTerminate(_ web: WKWebView) {
    guard let tab = navigatingTab(web) else { return }
    tab.navigation = nil
    dropFrames(of: tab)
    cancelNavigation(tab, "the page process closed")
    let now = Date()
    tab.processTerminations.removeAll { now.timeIntervalSince($0) > 10 }
    tab.processTerminations.append(now)
    if tab.processTerminations.count <= 2 { web.reload() }
  }
}

extension Host: WKDownloadDelegate {
  private static func sanitizeFilename(_ raw: String) -> String {
    let base = (raw as NSString).lastPathComponent
    let clean = base.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) && $0 != "/" && $0 != "\\" }
    var name = String(String.UnicodeScalarView(clean)).trimmingCharacters(in: .whitespacesAndNewlines)
    while name.hasPrefix(".") { name.removeFirst() }
    return name.isEmpty ? "download" : name
  }

  // WebKit needs a nonexistent destination. Reserve a private directory first.
  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                completionHandler: @escaping (URL?) -> Void) {
    let id = ObjectIdentifier(download)
    guard let entry = downloads[id] else { return completionHandler(nil) }
    switch entry {
    case .user(let tabId, _):
      guard tabs[tabId]?.shownOver != nil,
            let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first,
            !suggestedFilename.isEmpty, !suggestedFilename.hasPrefix("."),
            !suggestedFilename.contains("/"), !suggestedFilename.contains("\\"),
            !suggestedFilename.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
        downloads[id] = nil
        return completionHandler(nil)
      }
      let temporary = folder.appendingPathComponent(".harness-download-\(UUID().uuidString)", isDirectory: true)
      do {
        try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        downloads[id] = .user(tab: tabId, destination: (temporary, folder, suggestedFilename))
        completionHandler(temporary.appendingPathComponent("download"))
      } catch {
        downloads[id] = nil
        completionHandler(nil)
      }
    case .armed(let tabId, let downloadId, let directory, let originalUrl, _):
      // The file goes straight to disk and never crosses the bridge: only free disk space bounds it, and WebKit fails the
      // download (didFailWithError) when it runs out.
      let safeName = Self.sanitizeFilename(suggestedFilename)
      let destination = directory.appendingPathComponent(safeName)
      let url = response.url?.absoluteString ?? originalUrl
      let mime = response.mimeType ?? ""
      downloads[id] = .armed(tab: tabId, downloadId: downloadId, directory: directory, originalUrl: originalUrl,
                             file: (destination, safeName, mime, url))
      completionHandler(destination)
    }
  }

  func downloadDidFinish(_ download: WKDownload) {
    guard let entry = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
    switch entry {
    case .user(_, let destination):
      guard let destination else { return }
      let file = destination.temporary.appendingPathComponent("download")
      defer { try? FileManager.default.removeItem(at: destination.temporary) }
      let original = destination.name as NSString
      var name = destination.name
      var next = 2
      while true {
        do {
          try FileManager.default.moveItem(at: file, to: destination.folder.appendingPathComponent(name))
          return
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileWriteFileExistsError {
          let stem = "\(original.deletingPathExtension)-\(next)"
          name = original.pathExtension.isEmpty ? stem : "\(stem).\(original.pathExtension)"
          next += 1
        } catch {
          Wire.event("webkit.downloadFailed", ["reason": "could not finish saving the download"])
          return
        }
      }
    case .armed(let tabId, let downloadId, let directory, _, let file):
      if tabs[tabId]?.armedDownload?.id == downloadId { tabs[tabId]?.armedDownload = nil }
      guard let file else {
        try? FileManager.default.removeItem(at: directory)
        Wire.event("webkit.downloadFailed", ["context": tabId, "downloadId": downloadId, "reason": "download produced no destination"])
        return
      }
      let size = ((try? FileManager.default.attributesOfItem(atPath: file.destination.path))?[.size] as? NSNumber)?.int64Value ?? 0
      Wire.event("webkit.downloadFinished", [
        "context": tabId,
        "downloadId": downloadId,
        "path": file.destination.path,
        "name": file.name,
        "size": size,
        "mimeType": file.mimeType,
        "url": file.url,
      ])
    }
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    guard let entry = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
    switch entry {
    case .user(_, let destination):
      if let destination { try? FileManager.default.removeItem(at: destination.temporary) }
      Wire.event("webkit.downloadFailed", ["reason": "WebKit could not finish the download"])
    case .armed(let tabId, let downloadId, let directory, _, _):
      if tabs[tabId]?.armedDownload?.id == downloadId { tabs[tabId]?.armedDownload = nil }
      try? FileManager.default.removeItem(at: directory)
      Wire.event("webkit.downloadFailed", ["context": tabId, "downloadId": downloadId, "reason": error.localizedDescription])
    }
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

  private func recordDialog(_ tab: Tab, type: String, message: String, answer: Any, frame: WKFrameInfo? = nil) {
    let frameUrl = frame.flatMap { ($0 as NSObject).responds(to: NSSelectorFromString("request")) ? $0.request.url?.absoluteString : nil }
    let entry: JSON = [
      "type": type,
      "message": message,
      "answer": answer,
      "url": frameUrl ?? tab.address?.absoluteString ?? "",
    ]
    tab.dialogLog.append(entry)
    Wire.event("webkit.dialogSeen", ["context": tab.id, "dialog": entry])
  }

  func webView(_ web: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping () -> Void) {
    guard let tab = navigatingTab(web) else { return completionHandler() }
    if tab.shownOver != nil && tab.window.attachedSheet == nil {
      let alert = NSAlert()
      alert.messageText = message
      alert.addButton(withTitle: "OK")
      alert.beginSheetModal(for: tab.window) { _ in completionHandler() }
      return
    }
    recordDialog(tab, type: "alert", message: message, answer: NSNull(), frame: frame)
    completionHandler()
  }

  func webView(_ web: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping (Bool) -> Void) {
    guard let tab = navigatingTab(web) else { return completionHandler(false) }
    if tab.shownOver != nil && tab.window.attachedSheet == nil {
      let alert = NSAlert()
      alert.messageText = message
      alert.addButton(withTitle: "OK")
      alert.addButton(withTitle: "Cancel")
      alert.beginSheetModal(for: tab.window) { response in completionHandler(response == .alertFirstButtonReturn) }
      return
    }
    let ans = tab.dialogAccept
    recordDialog(tab, type: "confirm", message: message, answer: ans, frame: frame)
    completionHandler(ans)
  }

  func webView(_ web: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
               initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
    guard let tab = navigatingTab(web) else { return completionHandler(nil) }
    if tab.shownOver != nil && tab.window.attachedSheet == nil {
      let alert = NSAlert()
      alert.messageText = prompt
      alert.addButton(withTitle: "OK")
      alert.addButton(withTitle: "Cancel")
      let field = NSTextField(string: defaultText ?? "")
      field.frame = NSRect(x: 0, y: 0, width: 260, height: 24)
      alert.accessoryView = field
      alert.window.initialFirstResponder = field
      alert.beginSheetModal(for: tab.window) { response in
        completionHandler(response == .alertFirstButtonReturn ? field.stringValue : nil)
      }
      return
    }
    let ans: String? = tab.dialogAccept ? (tab.dialogText ?? defaultText ?? "") : nil
    recordDialog(tab, type: "prompt", message: prompt, answer: ans ?? NSNull(), frame: frame)
    completionHandler(ans)
  }

  @objc(_webView:runBeforeUnloadConfirmPanelWithMessage:initiatedByFrame:completionHandler:)
  func webView(_ web: WKWebView, runBeforeUnloadConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping (Bool) -> Void) {
    guard let tab = navigatingTab(web) else { return completionHandler(true) }
    if tab.shownOver != nil && tab.window.attachedSheet == nil {
      let alert = NSAlert()
      alert.messageText = message.isEmpty ? "Leave Page?" : message
      alert.addButton(withTitle: "Leave")
      alert.addButton(withTitle: "Stay")
      alert.beginSheetModal(for: tab.window) { response in completionHandler(response == .alertFirstButtonReturn) }
      return
    }
    completionHandler(true)
  }

  @objc(_webView:printFrame:)
  func webView(_ web: WKWebView, printFrame frame: AnyObject) {
    if let tab = navigatingTab(web) { recordDialog(tab, type: "print", message: "", answer: NSNull()) }
  }

  @objc(_webView:printFrame:pdfFirstPageSize:completionHandler:)
  func webView(_ web: WKWebView, printFrame frame: AnyObject, pdfFirstPageSize: CGSize, completionHandler: @escaping () -> Void) {
    if let tab = navigatingTab(web) { recordDialog(tab, type: "print", message: "", answer: NSNull()) }
    completionHandler()
  }

  @objc(_webView:getWindowFrameWithCompletionHandler:)
  func webView(_ web: WKWebView, getWindowFrameWithCompletionHandler completionHandler: @escaping (CGRect) -> Void) {
    if let tab = navigatingTab(web), tab.shownOver != nil {
      return completionHandler(tab.window.frame)
    }
    let s = web.bounds.size
    let w = s.width > 0 ? s.width : Host.defaultSize.width
    let h = s.height > 0 ? s.height : Host.defaultSize.height
    let chrome: CGFloat = 80
    let scr = NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
    let x = scr.minX + 60
    let y = max(scr.minY, scr.maxY - h - chrome)
    completionHandler(CGRect(x: x, y: y, width: w, height: h + chrome))
  }

  func webView(_ web: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping ([URL]?) -> Void) {
    guard let tab = navigatingTab(web), tab.shownOver != nil, tab.window.attachedSheet == nil else { return completionHandler(nil) }
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.beginSheetModal(for: tab.window) { response in
      completionHandler(response == .OK && tab.shownOver != nil ? panel.urls : nil)
    }
  }

  func webView(_ web: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
               type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(navigatingTab(web)?.shownOver != nil ? .prompt : .deny)
  }

  @objc(_webView:getContextMenuFromProposedMenu:forElement:userInfo:completionHandler:)
  func contextMenu(_ web: WKWebView, proposed: NSMenu, element: AnyObject, userInfo: AnyObject?, completionHandler: @escaping (NSMenu?) -> Void) {
    completionHandler(navigatingTab(web)?.shownOver != nil ? proposed : nil)
  }
}
