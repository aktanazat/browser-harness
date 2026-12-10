import AppKit
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import WebKit

// The commands the bridge sends, named and shaped as WebDriver BiDi's where
// BiDi has one, and webkit:* for the rest.

extension Host {
  func handle(_ id: Int, _ method: String, _ p: JSON) {
    do {
      switch method {
      case "browsingContext.getTree": Wire.success(id, ["contexts": tree(root: p["root"] as? String, deep: (p["maxDepth"] as? Int) != 0)])
      case "browsingContext.create":
        create(p) { result in
          switch result {
          case .success(let t): Wire.success(id, ["context": t.id])
          case .failure(let e): Wire.failure(id, e.message)
          }
        }
      case "browsingContext.close":
        close(try tab(string(p, "context")))
        Wire.success(id)
      case "browsingContext.navigate":
        let t = try tab(string(p, "context"))
        touch(t)
        guard let url = URL(string: try string(p, "url")) else { throw CommandError("invalid url") }
        navigate(id, tab: t, url: url, wait: p["wait"] as? String == "commit")
      case "browsingContext.activate":
        let t = try tab(string(p, "context"))
        touch(t)
        active[t.clientWindow] = t.id
        lastWindow = t.clientWindow
        Wire.success(id)
      case "browsingContext.captureScreenshot": try screenshot(id, p)
      case "webkit:registerScript":
        let declaration = try string(p, "functionDeclaration")
        let script = Host.cookieHash(Data(declaration.utf8))
        registeredScripts[script] = declaration
        Wire.success(id, ["script": script])
      case "script.addPreloadScript": Wire.success(id, ["script": try addPreload(p)])
      case "script.callFunction": try call(id, declaration: declaration(p), p)
      case "script.evaluate": try call(id, declaration: "() => (\(string(p, "expression"))\n)", p)
      case "webkit:refreshFrames":
        let t = try tab(string(p, "context"))
        touch(t)
        liveFrames(t) { _ in Wire.success(id) }
      case "webkit:messageReply":
        guard let replyId = p["replyId"] as? Int else { throw CommandError("replyId must be an integer") }
        answerMessageReply(replyId: replyId, ok: p["ok"] as? Bool ?? true,
                           value: p["value"] as? String, error: p["error"] as? String)
        Wire.success(id)
      case "webkit:dialogs":
        let t = try tab(string(p, "context"))
        touch(t)
        if let policy = p["policy"] as? JSON {
          t.dialogArmed = true
          t.dialogAccept = policy["accept"] as? Bool ?? false
          t.dialogText = policy["text"] as? String
        } else if let armed = p["armed"] as? Bool {
          t.dialogArmed = armed
        }
        Wire.success(id, ["dialogs": t.dialogLog, "answer": t.dialogAccept ? "accept" : "dismiss"])
      case "webkit:armDownload":
        let t = try tab(string(p, "context"))
        touch(t)
        cancelArmedDownload(for: t)
        let downloadId = UUID().uuidString
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("bh-dl-\(downloadId)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        // How long the armed tab waits for a download to start; once one starts it runs to its end.
        let timeoutMs = max(1_000, p["timeoutMs"] as? Double ?? 60_000)
        t.armedDownload = ArmedDownload(id: downloadId, directory: dir, deadline: Date().addingTimeInterval(timeoutMs / 1000.0), active: nil, download: nil)
        Wire.success(id, ["downloadId": downloadId])
      case "webkit:cancelDownload":
        let t = try tab(string(p, "context"))
        cancelArmedDownload(for: t, downloadId: p["downloadId"] as? String)
        Wire.success(id)
      case "webkit:answerAuth":
        guard let challenge = p["challenge"] as? Int else { throw CommandError("challenge must be an integer") }
        answerAuth(challenge, username: p["username"] as? String, password: p["password"] as? String)
        Wire.success(id)
      case "webkit:pdf":
        let t = try tab(string(p, "context"))
        touch(t)
        let config = WKPDFConfiguration()
        if let rect = p["rect"] as? JSON,
           let x = rect["x"] as? Double, let y = rect["y"] as? Double,
           let w = rect["width"] as? Double, let h = rect["height"] as? Double,
           x.isFinite, y.isFinite, w.isFinite, h.isFinite, w > 0, h > 0 {
          config.rect = CGRect(x: x, y: y, width: w, height: h)
        }
        t.web.createPDF(configuration: config) { result in
          switch result {
          case .success(let data): Wire.success(id, ["data": data.base64EncodedString(), "bytes": data.count])
          case .failure(let error): Wire.failure(id, "unable to generate PDF: \(error.localizedDescription)")
          }
        }
      case "webkit:setMuted":
        let t = try tab(string(p, "context"))
        touch(t)
        Private.setMuted(t.web, p["muted"] as? Bool ?? true)
        Wire.success(id, ["muted": Private.isMuted(t.web)])
      case "webkit:hibernate":
        let t = try tab(string(p, "context"))
        if p["hibernated"] as? Bool == true { _ = hibernate(t) } else { touch(t) }
        Wire.success(id, ["hibernated": t.hibernated])
      case "webkit:setIdleHibernation":
        idleHibernateSeconds = max(0, p["seconds"] as? Double ?? 300)
        Wire.success(id, ["seconds": idleHibernateSeconds])
      case "webkit:stats":
        Wire.success(id, [
          "tabs": tabs.count,
          "frames": frames.count,
          "hibernated": tabs.values.filter(\.hibernated).count,
          "muted": tabs.values.filter { Private.isMuted($0.web) }.count,
          "contentBlockingReady": fastReadReady && fastReadRuleList != nil,
        ])
      case "storage.getCookies": cookies(id)
      case "storage.setCookie":
        guard let c = p["cookie"] as? JSON else { throw CommandError("setCookie needs cookie") }
        setCookies(id, [c])
      case "webkit:cookieStore": cookieStoreIdentity(id)
      case "webkit:heldCookies":
        guard let stored = p["stored"] as? [JSON] else { throw CommandError("invalid Safari cookie check") }
        heldCookies(id, stored: stored)
      case "webkit:prepareCookies":
        guard let set = p["set"] as? [JSON] else { throw CommandError("invalid Safari cookie plan") }
        prepareCookies(id, set: set)
      case "webkit:recoverCookies":
        guard let pending = p["pending"] as? [JSON] else { throw CommandError("invalid Safari cookie recovery") }
        recoverCookies(id, pending: pending)
      case "webkit:syncCookies":
        guard let set = p["set"] as? [JSON], let remove = p["remove"] as? [JSON] else { throw CommandError("invalid Safari cookie changes") }
        syncCookies(id, set: set, remove: remove)
      case "storage.deleteCookies": deleteCookies(id, p["filter"] as? JSON ?? [:])
      case "browser.getClientWindows":
        let names = Set(tabs.values.map(\.clientWindow))
        Wire.success(id, ["clientWindows": names.sorted().map { name -> JSON in
          var w = windowRect(name)
          w["clientWindow"] = name
          w["active"] = name == lastWindow
          return w
        }])
      case "webkit:moveTab":
        let tab = try tab(string(p, "context"))
        touch(tab)
        let from = tab.clientWindow
        let to = p["clientWindow"] as? String ?? newWindow()
        if p["clientWindow"] is String && active[to] == nil { throw CommandError("no such client window: \(to)") }
        tab.clientWindow = to
        if active[from] == tab.id { active[from] = order.last { tabs[$0]?.clientWindow == from } }
        if p["background"] as? Bool != true || active[to] == nil { active[to] = tab.id }
        retireWindowIfEmpty(from)
        _ = try resize(to, width: nil, height: nil)
        Wire.success(id, ["clientWindow": to])
      case "webkit:setWindowRect":
        let name = try string(p, "clientWindow")
        guard active[name] != nil else { throw CommandError("no such client window: \(name)") }
        Wire.success(id, try resize(name, width: p["width"] as? Double, height: p["height"] as? Double))
      case "webkit:webarea":
        let tab = try tab(string(p, "context"))
        touch(tab)
        let size = tab.web.bounds.size
        Wire.success(id, ["x": 0, "y": 0, "width": size.width, "height": size.height])
      case "webkit:show":
        let tab = try tab(string(p, "context"))
        touch(tab)
        let presentation = try string(p, "presentation")
        if p["show"] as? Bool == true { show(tab, presentation: presentation, takeOver: p["takeOver"] as? Bool == true) }
        else if p["show"] as? Bool == false, tab.presentation == presentation { hide(tab) }
        Wire.success(id, ["shown": tab.presentation == presentation])
      case "webkit:input":
        let tab = try tab(string(p, "context"))
        touch(tab)
        input(id, tab, p)
      default: throw CommandError("unknown command \(method)")
      }
    } catch let e as CommandError {
      Wire.failure(id, e.message)
    } catch {
      Wire.failure(id, String(describing: error))
    }
  }

  func string(_ p: JSON, _ key: String) throws -> String {
    guard let v = p[key] as? String else { throw CommandError("\(key) must be a string") }
    return v
  }

  private func tree(root: String?, deep: Bool) -> [JSON] {
    let ids = root.map { [$0] } ?? order
    return ids.compactMap { tabs[$0] }.map { t in
      var node: JSON = ["context": t.id, "url": t.address?.absoluteString ?? "about:blank", "parent": NSNull(), "clientWindow": t.clientWindow]
      if let opener = t.opener { node["originalOpener"] = opener }
      node["children"] = deep ? children(of: t.id) : NSNull()
      return node
    }
  }

  private func children(of context: String) -> [JSON] {
    frames.filter { $0.value.parent == context }.sorted { $0.key < $1.key }.map {
      ["context": $0.key, "url": $0.value.url, "children": children(of: $0.key)]
    }
  }

  private func create(_ p: JSON, done: @escaping (Result<Tab, CommandError>) -> Void) {
    let window: String
    do {
      if p["type"] as? String == "window" {
        window = newWindow()
      } else if let name = p["clientWindow"] as? String {
        guard active[name] != nil else { throw CommandError("no such client window: \(name)") }
        window = name
      } else if let ref = p["referenceContext"] as? String {
        window = try tab(ref).clientWindow
      } else {
        window = lastWindow ?? newWindow()
      }
    } catch let e as CommandError {
      return done(.failure(e))
    } catch {
      return done(.failure(CommandError(String(describing: error))))
    }
    let finish: (Tab) -> Void = { t in
      if p["background"] as? Bool != true {
        self.active[window] = t.id
        self.lastWindow = window
      }
      done(.success(t))
    }
    let ephemeralStore = p["ephemeralStore"] as? Bool == true
    if p["fastRead"] as? Bool == true {
      createFastReadTab(clientWindow: window, opener: nil, ephemeralStore: ephemeralStore, done: finish)
    } else if ephemeralStore {
      finish(makeTab(clientWindow: window, opener: nil, configuration: ephemeralConfiguration(fastRead: false)))
    } else {
      finish(makeTab(clientWindow: window, opener: nil))
    }
  }

  private static let screenshotEncoding = DispatchQueue(label: "browser-harness.screenshot", qos: .userInitiated, autoreleaseFrequency: .workItem)

  private func rectValues(_ rect: JSON?) -> (x: Double, y: Double, w: Double, h: Double)? {
    guard let rect,
          let x = rect["x"] as? Double, let y = rect["y"] as? Double,
          let w = rect["width"] as? Double, let h = rect["height"] as? Double,
          x.isFinite, y.isFinite, w.isFinite, h.isFinite, w > 0, h > 0 else { return nil }
    return (x, y, w, h)
  }

  private func screenshot(_ id: Int, _ p: JSON) throws {
    let tab = try tab(string(p, "context"))
    touch(tab)
    let jpeg = ((p["format"] as? JSON)?["type"] as? String) == "image/jpeg"
    let rawMasks = (p["masks"] as? [JSON])?.compactMap(rectValues) ?? []
    let viewport = (p["viewport"] as? JSON).flatMap { v -> (w: Double, h: Double)? in
      guard let vw = v["width"] as? Double, let vh = v["height"] as? Double,
            vw.isFinite, vh.isFinite, vw > 0, vh > 0 else { return nil }
      return (vw, vh)
    }
    let crop = rectValues(p["crop"] as? JSON)
    tab.web.takeSnapshot(with: nil) { image, error in
      guard let image, let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return Wire.failure(id, "unable to capture screen: \(error?.localizedDescription ?? "no image")")
      }
      Self.screenshotEncoding.async {
        autoreleasepool {
          var finalImage = cg
          if !rawMasks.isEmpty, let viewport {
            let w = cg.width, h = cg.height
            guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
              return Wire.failure(id, "unable to create masking context")
            }
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
            ctx.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 1))
            let sx = Double(w) / viewport.w, sy = Double(h) / viewport.h
            for m in rawMasks {
              let x0 = max(0, Int(floor(m.x * sx)))
              let y0 = max(0, Int(floor(m.y * sy)))
              let x1 = min(w, Int(ceil((m.x + m.w) * sx)))
              let y1 = min(h, Int(ceil((m.y + m.h) * sy)))
              if x1 > x0 && y1 > y0 {
                ctx.fill(CGRect(x: x0, y: h - y1, width: x1 - x0, height: y1 - y0))
              }
            }
            guard let masked = ctx.makeImage() else { return Wire.failure(id, "unable to finalize masked image") }
            finalImage = masked
          }
          if let crop, let viewport {
            let w = finalImage.width, h = finalImage.height
            let sx = Double(w) / viewport.w, sy = Double(h) / viewport.h
            let x0 = max(0, Int(floor(crop.x * sx)))
            let y0 = max(0, Int(floor(crop.y * sy)))
            let x1 = min(w, Int(ceil((crop.x + crop.w) * sx)))
            let y1 = min(h, Int(ceil((crop.y + crop.h) * sy)))
            guard x1 > x0 && y1 > y0,
                  let cropped = finalImage.cropping(to: CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)) else {
              return Wire.failure(id, "the screenshot target is outside the captured viewport")
            }
            finalImage = cropped
          }
          let data = NSMutableData()
          let format = (jpeg ? UTType.jpeg : UTType.png).identifier as CFString
          guard let output = CGImageDestinationCreateWithData(data, format, 1, nil) else {
            return Wire.failure(id, "unable to encode the screenshot")
          }
          CGImageDestinationAddImage(output, finalImage, jpeg ? [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary : nil)
          guard CGImageDestinationFinalize(output) else { return Wire.failure(id, "unable to encode the screenshot") }
          Wire.success(id, ["data": data.base64EncodedString(), "width": finalImage.width, "height": finalImage.height])
        }
      }
    }
  }

  // An argument as the page's JavaScript gets it: a value, or for a channel
  // the function that posts to it.
  private func argumentSpec(_ arguments: [JSON], world: WKContentWorld, worldKey: String) throws -> [JSON] {
    try arguments.map { a in
      switch a["type"] as? String {
      case "channel":
        guard let channel = (a["value"] as? JSON)?["channel"] as? String else { throw CommandError("a channel argument needs a channel") }
        return ["type": "channel", "handler": channelHandler(channel, world, worldKey: worldKey)]
      case "replyChannel":
        guard let channel = (a["value"] as? JSON)?["channel"] as? String else { throw CommandError("a channel argument needs a channel") }
        return ["type": "channel", "handler": replyChannelHandler(channel, world, worldKey: worldKey)]
      case "string", "number", "boolean": return ["type": "value", "value": a["value"] ?? NSNull()]
      case "null", "undefined": return ["type": "value", "value": NSNull()]
      default: throw CommandError("unsupported argument type \(a["type"] ?? "none")")
      }
    }
  }

  private func declaration(_ p: JSON) throws -> String {
    guard let script = p["script"] as? String else { return try string(p, "functionDeclaration") }
    guard let declaration = registeredScripts[script] else { throw CommandError("no such registered script") }
    return declaration
  }

  private func addPreload(_ p: JSON) throws -> String {
    let declaration = try declaration(p)
    let sandbox = p["sandbox"] as? String
    let world = world(sandbox)
    let spec = try argumentSpec(p["arguments"] as? [JSON] ?? [], world: world, worldKey: sandbox ?? "page")
    let args = spec.map { a -> String in
      if let handler = a["handler"] as? String { return "(m) => window.webkit.messageHandlers[\(quoted(handler))].postMessage(m)" }
      return json(a["value"] ?? NSNull())
    }
    let id = "p\(preloads.count + 1)-\(UUID().uuidString.prefix(8))"
    preloads.append(Preload(source: "(\(declaration))(\(args.joined(separator: ", ")));", world: world))
    installScripts()
    return id
  }

  private func answerCall(_ id: Int, _ value: Any?, _ error: Error?) {
    if let error { return Wire.failure(id, Host.scriptError(error)) }
    guard let r = value as? [Any], let kind = r.first as? String else { return Wire.failure(id, "the call returned nothing readable") }
    if kind == "exception" {
      return Wire.success(id, ["type": "exception", "exceptionDetails": ["text": r.count > 1 ? "\(r[1])" : "exception"]])
    }
    var result: JSON = ["type": kind]
    if r.count > 1 { result["value"] = r[1] }
    Wire.success(id, ["type": "success", "result": result])
  }

  private func call(_ id: Int, declaration: String, _ p: JSON) throws {
    guard let target = p["target"] as? JSON, let context = target["context"] as? String else { throw CommandError("a call needs target.context") }
    let tab = try tab(context)
    touch(tab)
    let sandbox = target["sandbox"] as? String
    let world = world(sandbox)
    let spec = try argumentSpec(p["arguments"] as? [JSON] ?? [], world: world, worldKey: sandbox ?? "page")
    let wait = p["awaitPromise"] as? Bool ?? true
    let gesture = p["userActivation"] as? Bool == true
    let args = spec.enumerated().map { i, a -> String in
      if let handler = a["handler"] as? String { return "(m) => window.webkit.messageHandlers[\(quoted(handler))].postMessage(m)" }
      return "__values[\(i)]"
    }.joined(separator: ", ")
    let values = spec.map { $0["value"] ?? NSNull() }
    let body = """
      const __encode = (r) => typeof r === "string" ? ["string", r] : typeof r === "boolean" ? ["boolean", r]
        : typeof r === "number" ? ["number", r - r === 0 ? r : r !== r ? "NaN" : r > 0 ? "Infinity" : "-Infinity"]
        : r === undefined ? ["undefined"] : r === null ? ["null"] : ["object", typeof r === "symbol" ? r.description : `${r}`];
      try {
        const __r = (\(declaration)\n)(\(args));
        return __encode(\(wait ? "await __r" : "__r"));
      } catch (e) {
        let msg = (() => { try { return typeof e === "symbol" ? (e.description || "Symbol") : String(e); } catch { return "thrown"; } })();
        return ["exception", msg];
      }
      """
    let run = { (frame: WKFrameInfo?, fromCache: Bool) in
      Private.evaluate(tab.web, body, arguments: ["__values": values], gesture: gesture, frame: frame, world: world) { value, error in
        if error != nil, fromCache {
          tab.frameInfoCache.removeValue(forKey: context)
          self.liveFrames(tab) { list in
            guard let fresh = list.first(where: { "f\($0.id)" == context })?.info else {
              return Wire.failure(id, "no such frame: \(context)")
            }
            Private.evaluate(tab.web, body, arguments: ["__values": values], gesture: gesture, frame: fresh, world: world) { v2, e2 in
              self.answerCall(id, v2, e2)
            }
          }
          return
        }
        self.answerCall(id, value, error)
      }
    }
    guard context != tab.id else { return run(nil, false) }
    if frames[context] != nil, let cached = tab.frameInfoCache[context] {
      return run(cached, true)
    }
    liveFrames(tab) { list in
      guard let frame = list.first(where: { "f\($0.id)" == context })?.info else {
        return Wire.failure(id, "no such frame: \(context)")
      }
      run(frame, false)
    }
  }

  static func scriptError(_ error: Error) -> String {
    let e = error as NSError
    return (e.userInfo["WKJavaScriptExceptionMessage"] as? String) ?? e.localizedDescription
  }

  func json(_ value: Any) -> String {
    guard JSONSerialization.isValidJSONObject([value]),
          let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes]) else { return "null" }
    return String(decoding: data, as: UTF8.self)
  }

  func quoted(_ s: String) -> String { json(s) }

  // MARK: cookies

  private var store: WKHTTPCookieStore { configuration.websiteDataStore.httpCookieStore }

  private static var cookieStoreMarker: String { "__Host-browser-harness-store" }
  private static var cookieStoreDomain: String { "browser-harness.invalid" }

  private static func isStoreMarker(_ c: HTTPCookie) -> Bool {
    c.name == cookieStoreMarker && c.domain == cookieStoreDomain && c.path == "/"
  }

  private static func cookieHash(_ value: Data) -> String {
    SHA256.hash(data: value).map { String(format: "%02x", $0) }.joined()
  }

  private func cookieStoreIdentity(_ id: Int) {
    guard let namespace = Bundle.main.bundleIdentifier else { return Wire.failure(id, "no persistent browser identity") }
    Task { @MainActor in
      let task = cookieIdentity ?? Task { @MainActor in await loadCookieStoreIdentity() }
      cookieIdentity = task
      if let value = await task.value { return Wire.success(id, ["namespace": namespace, "store": value]) }
      if self.cookieIdentity == task { self.cookieIdentity = nil }
      Wire.failure(id, "unable to identify and persist the browser cookie store")
    }
  }

  @MainActor private func loadCookieStoreIdentity() async -> String? {
    let matches = await store.allCookies().filter(Host.isStoreMarker)
    if matches.count == 1, let value = matches.first?.value, UUID(uuidString: value) != nil {
      return Host.cookieHash(Data(value.utf8))
    }
    let value = UUID().uuidString
    let props: [HTTPCookiePropertyKey: Any] = [.name: Host.cookieStoreMarker, .value: value, .domain: Host.cookieStoreDomain,
      .originURL: "https://\(Host.cookieStoreDomain)/", .path: "/", .secure: "TRUE", .expires: Date.distantFuture,
      HTTPCookiePropertyKey("HttpOnly"): "TRUE", .sameSitePolicy: HTTPCookieStringPolicy.sameSiteStrict]
    guard let marker = HTTPCookie(properties: props) else { return nil }
    await store.setCookie(marker)
    guard await Private.flushCookies(store) else { return nil }
    let verified = await store.allCookies().filter(Host.isStoreMarker)
    return verified.count == 1 && verified.first?.value == value ? Host.cookieHash(Data(value.utf8)) : nil
  }

  private struct CookieKey: Hashable {
    let domain: String, name: String, path: String
    init(_ cookie: HTTPCookie) { domain = cookie.domain.lowercased(); name = cookie.name; path = cookie.path }
    init?(_ row: JSON) {
      guard let domain = row["domain"] as? String, let name = row["name"] as? String, let path = row["path"] as? String else { return nil }
      self.domain = domain.lowercased(); self.name = name; self.path = path
    }
  }

  private func fingerprint(_ c: HTTPCookie) -> String {
    let expiry = c.expiresDate.flatMap { Int(exactly: $0.timeIntervalSince1970.rounded(.towardZero)) }
    return Host.cookieHash(Data(json([c.domain.lowercased(), c.name, c.path, c.value, c.isHTTPOnly, c.isSecure,
      sameSite(c), expiry.map { $0 as Any } ?? NSNull()] as [Any]).utf8))
  }

  private func sameSite(_ c: HTTPCookie) -> String {
    c.sameSitePolicy == .sameSiteStrict ? "strict" : c.sameSitePolicy == .sameSiteLax ? "lax" : "none"
  }

  private func matchesWrite(_ saved: HTTPCookie, _ requested: HTTPCookie) -> Bool {
    guard saved.value == requested.value, saved.isHTTPOnly == requested.isHTTPOnly,
          saved.isSecure == requested.isSecure, sameSite(saved) == sameSite(requested) else { return false }
    switch (saved.expiresDate, requested.expiresDate) {
      case (nil, nil): return true
      // WebKit may shorten expiry; save the acknowledged expiry in the digest.
      case (let saved?, let requested?): return saved.timeIntervalSince1970.rounded(.down) <= requested.timeIntervalSince1970.rounded(.down)
      default: return false
    }
  }

  private func cookieIntent(_ c: HTTPCookie) -> String {
    Host.cookieHash(Data(json([c.value, c.isHTTPOnly, c.isSecure, sameSite(c), c.expiresDate != nil] as [Any]).utf8))
  }

  private func cookieIndex() async -> [CookieKey: [HTTPCookie]] {
    Dictionary(grouping: await store.allCookies().filter { !Host.isStoreMarker($0) }, by: CookieKey.init)
  }

  private func canReplaceCookie(_ current: [HTTPCookie]?, _ previous: String?) -> Bool {
    guard let current, !current.isEmpty else { return true }
    return current.count == 1 && previous == current.first.map(fingerprint)
  }

  private func prepareCookies(_ id: Int, set: [JSON]) {
    Task { @MainActor in
      let before = await cookieIndex()
      let rows: [JSON] = set.enumerated().compactMap { index, row in
        guard let props = row["cookie"] as? JSON, let cookie = makeCookie(props), !Host.isStoreMarker(cookie) else { return nil }
        let current = before[CookieKey(cookie)]
        guard canReplaceCookie(current, row["previous"] as? String) else { return nil }
        return ["position": index, "signature": cookieIntent(cookie), "requiresCurrent": current?.isEmpty == false]
      }
      Wire.success(id, ["rows": rows])
    }
  }

  // Of the cookies the import stored, by their acknowledged digests, the
  // positions the store still holds unchanged.
  private func heldCookies(_ id: Int, stored: [JSON]) {
    Task { @MainActor in
      let now = await cookieIndex()
      let positions: [Int] = stored.enumerated().compactMap { index, row in
        guard let key = CookieKey(row), let digest = row["stored"] as? String,
              now[key]?.contains(where: { fingerprint($0) == digest }) == true else { return nil }
        return index
      }
      Wire.success(id, ["positions": positions])
    }
  }

  private func recoverCookies(_ id: Int, pending: [JSON]) {
    Task { @MainActor in
      let before = await cookieIndex()
      let rows: [JSON] = pending.enumerated().compactMap { index, row in
        guard let key = CookieKey(row), let matches = before[key], matches.count == 1, let cookie = matches.first,
              let signature = row["signature"] as? String, cookieIntent(cookie) == signature else { return nil }
        return ["position": index, "digest": fingerprint(cookie)]
      }
      Wire.success(id, ["rows": rows])
    }
  }

  private func syncCookies(_ id: Int, set: [JSON], remove: [JSON]) {
    Task { @MainActor in
      let before = await cookieIndex()
      var applied: [JSON] = []
      var updates: [(Int, CookieKey, HTTPCookie)] = []
      var deletions: [(Int, CookieKey, String)] = []
      var expired: [(Int, CookieKey, String)] = []
      var toDelete: [HTTPCookie] = []
      for (index, row) in remove.enumerated() {
        guard let key = CookieKey(row), let digest = row["stored"] as? String else { continue }
        if let matches = before[key], matches.count == 1, let cookie = matches.first, fingerprint(cookie) == digest {
          toDelete.append(cookie)
        }
        deletions.append((index, key, digest))
      }
      for (index, row) in set.enumerated() {
        guard let props = row["cookie"] as? JSON else { continue }
        let previous = row["previous"] as? String
        guard let cookie = makeCookie(props), !Host.isStoreMarker(cookie) else {
          let earlier = CookieKey(props).flatMap { before[$0] }
          let keep = previous.map { digest in earlier?.contains { fingerprint($0) == digest } == true } ?? false
          applied.append(keep ? ["position": index, "preservePrevious": true] : ["position": index])
          continue
        }
        let key = CookieKey(cookie)
        let current = before[key]
        if let expires = cookie.expiresDate, expires <= Date() {
          if let previous, current?.contains(where: { fingerprint($0) == previous }) == true {
            if current?.count == 1, let existing = current?.first { toDelete.append(existing) }
            expired.append((index, key, previous))
          } else {
            applied.append(["position": index])
          }
          continue
        }
        if !canReplaceCookie(current, previous) ||
           (row["requiresCurrent"] as? Bool == true && current?.isEmpty != false) {
          applied.append(["position": index])
        } else if row["signature"] as? String == cookieIntent(cookie) {
          updates.append((index, key, cookie))
        } else if before[key]?.isEmpty != false && row["previous"] != nil {
          applied.append(["position": index])
        }
      }
      let changed = !updates.isEmpty || !toDelete.isEmpty
      if changed {
        await withTaskGroup(of: Void.self) { group in
          for cookie in toDelete { group.addTask { @MainActor in await self.store.deleteCookie(cookie) } }
          for (_, _, cookie) in updates { group.addTask { @MainActor in await self.store.setCookie(cookie) } }
        }
        guard await Private.flushCookies(store) else { return Wire.failure(id, "unable to persist Safari cookie changes") }
      }
      let after = changed ? await cookieIndex() : before
      for (index, key, expected) in updates {
        let previous = set[index]["previous"] as? String
        if let matches = after[key], matches.count == 1, let cookie = matches.first, matchesWrite(cookie, expected) {
          applied.append(["position": index, "digest": fingerprint(cookie)])
        } else if let expires = expected.expiresDate, expires <= Date(),
                  after[key]?.contains(where: { fingerprint($0) == previous }) != true {
          applied.append(["position": index])
        }
      }
      for (index, key, expected) in expired where after[key]?.contains(where: { fingerprint($0) == expected }) != true {
        applied.append(["position": index])
      }
      let removed: [Int] = deletions.compactMap { (index, key, expected) in
        after[key]?.contains { fingerprint($0) == expected } == true ? nil : index
      }
      Wire.success(id, ["set": applied, "removed": removed])
    }
  }

  private func cookies(_ id: Int) {
    store.getAllCookies { list in
      Wire.success(id, ["cookies": list.filter { !Host.isStoreMarker($0) }.map { c -> JSON in
        var out: JSON = ["name": c.name, "value": ["type": "string", "value": c.value], "domain": c.domain, "path": c.path,
                         "httpOnly": c.isHTTPOnly, "secure": c.isSecure,
                         "sameSite": c.sameSitePolicy == nil ? "default" : self.sameSite(c)]
        if let d = c.expiresDate, let secs = Int(exactly: d.timeIntervalSince1970.rounded(.towardZero)) { out["expiry"] = secs }
        return out
      }])
    }
  }

  private func makeCookie(_ c: JSON) -> HTTPCookie? {
    guard let name = c["name"] as? String, let domain = c["domain"] as? String, let value = (c["value"] as? JSON)?["value"] as? String ?? c["value"] as? String else { return nil }
    var props: [HTTPCookiePropertyKey: Any] = [.name: name, .value: value, .domain: domain, .path: c["path"] as? String ?? "/"]
    if c["secure"] as? Bool == true { props[.secure] = "TRUE" }
    if c["httpOnly"] as? Bool == true { props[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
    if let expiry = (c["expirationDate"] ?? c["expiry"]) as? Double {
      guard Int(exactly: expiry.rounded(.towardZero)) != nil else { return nil }
      props[.expires] = Date(timeIntervalSince1970: expiry)
    }
    switch c["sameSite"] as? String {
    case "strict": props[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteStrict
    case "lax": props[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteLax
    case "none": props[.sameSitePolicy] = HTTPCookieStringPolicy(rawValue: "none")
    default: break
    }
    return HTTPCookie(properties: props)
  }

  private func setCookies(_ id: Int, _ list: [JSON]) {
    let made = list.compactMap(makeCookie).filter { !Host.isStoreMarker($0) }
    let group = DispatchGroup()
    for cookie in made {
      group.enter()
      store.setCookie(cookie) { group.leave() }
    }
    group.notify(queue: .main) {
      Task { @MainActor in
        if !made.isEmpty, !(await Private.flushCookies(self.store)) { return Wire.failure(id, "unable to persist cookie writes") }
        Wire.success(id, ["set": made.count, "skipped": list.count - made.count])
      }
    }
  }

  private func deleteCookies(_ id: Int, _ filter: JSON) {
    store.getAllCookies { list in
      let doomed = list.filter { c in
        !Host.isStoreMarker(c) && ((filter["name"] as? String).map { $0 == c.name } ?? true)
          && (filter["domain"] as? String).map { $0.caseInsensitiveCompare(c.domain) == .orderedSame } ?? true
          && (filter["path"] as? String).map { $0 == c.path } ?? true
      }
      let group = DispatchGroup()
      for c in doomed {
        group.enter()
        self.store.delete(c) { group.leave() }
      }
      group.notify(queue: .main) {
        Task { @MainActor in
          if !doomed.isEmpty, !(await Private.flushCookies(self.store)) { return Wire.failure(id, "unable to persist cookie deletions") }
          Wire.success(id, ["deleted": doomed.count])
        }
      }
    }
  }
}
