import WebKit

// WebKit calls Safari and WebKit's own tests use that the public API lacks.
// Each is looked up by name at startup, so a WebKit without one stops the
// app with its name instead of misbehaving.

enum Private {
  private static func require(_ object: AnyObject, _ name: String) -> Selector {
    let selector = NSSelectorFromString(name)
    guard object.responds(to: selector) else {
      FileHandle.standardError.write(Data("[webkit-host] this WebKit lacks \(name)\n".utf8))
      exit(3)
    }
    return selector
  }

  // A window no screen shows still counts as shown, so its page keeps
  // drawing and its timers keep running.
  static func keepDrawing(_ web: WKWebView) {
    let selector = require(web, "_setWindowOcclusionDetectionEnabled:")
    typealias Call = @convention(c) (AnyObject, Selector, Bool) -> Void
    unsafeBitCast(web.method(for: selector), to: Call.self)(web, selector, false)
  }

  // Pages run as in a window in front; and none opens a window of its own
  // on the user's screens (a video's picture in picture, full screen).
  static func offScreen(_ preferences: WKPreferences) {
    for name in ["_setHiddenPageDOMTimerThrottlingEnabled:", "_setPageVisibilityBasedProcessSuppressionEnabled:",
                 "_setAllowsPictureInPictureMediaPlayback:", "_setFullScreenEnabled:"] {
      let selector = require(preferences, name)
      typealias Call = @convention(c) (AnyObject, Selector, Bool) -> Void
      unsafeBitCast(preferences.method(for: selector), to: Call.self)(preferences, selector, false)
    }
  }

  static func flushCookies(_ store: WKHTTPCookieStore) async -> Bool {
    let selector = NSSelectorFromString("_flushCookiesToDiskWithCompletionHandler:")
    guard store.responds(to: selector) else { return false }
    typealias Block = @convention(block) () -> Void
    typealias Call = @convention(c) (AnyObject, Selector, Block) -> Void
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      let block: Block = { done.resume() }
      unsafeBitCast(store.method(for: selector), to: Call.self)(store, selector, block)
    }
    return true
  }

  // Every frame of the page, as _WKFrameTreeNode objects.
  static func frames(_ web: WKWebView, _ done: @escaping ([(info: WKFrameInfo, id: UInt64)], Bool) -> Void) {
    let selector = require(web, "_frames:")
    typealias Block = @convention(block) (AnyObject?) -> Void
    typealias Call = @convention(c) (AnyObject, Selector, Block) -> Void
    let block: Block = { root in
      var out: [(WKFrameInfo, UInt64)] = []
      var complete = true
      func walk(_ node: AnyObject?) {
        guard let node = node as? NSObject else { complete = false; return }
        if let info = node.value(forKey: "info") as? WKFrameInfo, let id = frameID(info) { out.append((info, id)) }
        else { complete = false }
        for child in node.value(forKey: "childFrames") as? [AnyObject] ?? [] { walk(child) }
      }
      walk(root)
      done(out, complete)
    }
    unsafeBitCast(web.method(for: selector), to: Call.self)(web, selector, block)
  }

  static func frameID(_ info: WKFrameInfo) -> UInt64? {
    (info.value(forKey: "_handle") as? NSObject)?.value(forKey: "frameID") as? UInt64
  }

  static func parentFrameID(_ info: WKFrameInfo) -> UInt64? {
    (info.value(forKey: "_parentFrameHandle") as? NSObject)?.value(forKey: "frameID") as? UInt64
  }

  // Runs body as an async function in frame (nil: the main frame) and world,
  // with the named arguments, as a user's gesture when gesture is set.
  static func evaluate(_ web: WKWebView, _ body: String, arguments: [String: Any], gesture: Bool, frame: WKFrameInfo?,
                       world: WKContentWorld, _ done: @escaping (Any?, Error?) -> Void) {
    let selector = require(web, "_evaluateJavaScript:asAsyncFunction:withSourceURL:withArguments:forceUserGesture:inFrame:inWorld:completionHandler:")
    typealias Block = @convention(block) (AnyObject?, NSError?) -> Void
    typealias Call = @convention(c) (AnyObject, Selector, NSString, Bool, NSURL?, NSDictionary?, Bool, WKFrameInfo?, WKContentWorld, Block) -> Void
    let block: Block = { value, error in done(value, error) }
    unsafeBitCast(web.method(for: selector), to: Call.self)(web, selector, body as NSString, true, nil, arguments as NSDictionary,
                                                            gesture, frame, world, block)
  }
}
