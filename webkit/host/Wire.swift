import Foundation

// One JSON object a line on stdin and stdout, shaped as WebDriver BiDi's
// messages: a command {id, method, params}, its answer {id, type:
// "success", result} or {id, type: "error", error, message}, and an event
// {type: "event", method, params}. The bridge (webkit/bridge.ts) starts this
// app as its child, so nothing else can reach it: there is no port.

typealias JSON = [String: Any]

enum Wire {
  private static let writer = DispatchQueue(label: "browser-harness.wire", autoreleaseFrequency: .workItem)

  static func flush() {
    writer.sync {}
  }
  private static let out: FileHandle = {
    let fd = fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 0)
    guard fd >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else {
      log("could not reserve the reply pipe")
      exit(1)
    }
    signal(SIGPIPE, SIG_IGN)
    return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
  }()

  static func start() { _ = out }

  private static func log(_ message: String) {
    try? FileHandle.standardError.write(contentsOf: Data("[webkit-host] \(message)\n".utf8))
  }

  static func write(_ message: JSON) {
    writer.async {
      let options: JSONSerialization.WritingOptions = [.withoutEscapingSlashes]
      var data: Data
      if JSONSerialization.isValidJSONObject(message) {
        do {
          data = try JSONSerialization.data(withJSONObject: message, options: options)
        } catch {
          let reason = "answer could not be encoded"
          log(reason)
          guard let id = message["id"] as? Int,
                let failure = try? JSONSerialization.data(withJSONObject: errorReply(id, reason), options: options) else { return }
          data = failure
        }
      } else {
        let reason = "answer could not be encoded"
        log(reason)
        guard let id = message["id"] as? Int,
              let failure = try? JSONSerialization.data(withJSONObject: errorReply(id, reason), options: options) else { return }
        data = failure
      }
      data.append(0x0A)
      do {
        try out.write(contentsOf: data)
      } catch {
        log("could not write the reply: \(error)")
        exit(1)
      }
    }
  }

  static func success(_ id: Int, _ result: JSON = [:]) {
    write(["id": id, "type": "success", "result": result])
  }

  static func failure(_ id: Int, _ message: String) {
    write(errorReply(id, message))
  }

  private static func errorReply(_ id: Int, _ message: String) -> JSON {
    ["id": id, "type": "error", "error": "unknown error", "message": message]
  }

  static func event(_ method: String, _ params: JSON) {
    write(["type": "event", "method": method, "params": params])
  }

  // Reads lines on a thread of its own and hands each command to the main
  // thread; stdin closing (the bridge ended) ends the app.
  static func listen(_ handle: @escaping (Int, String, JSON) -> Void) {
    Thread.detachNewThread {
      while autoreleasepool(invoking: {
        guard let line = readLine(strippingNewline: true) else { return false }
        guard let data = line.data(using: .utf8),
              let message = (try? JSONSerialization.jsonObject(with: data)) as? JSON,
              let id = message["id"] as? Int, let method = message["method"] as? String else {
          log("ignored a line that is not a command")
          return true
        }
        let params = message["params"] as? JSON ?? [:]
        DispatchQueue.main.async { handle(id, method, params) }
        return true
      }) {
      }
      DispatchQueue.main.async {
        Wire.flush()
        exit(0)
      }
    }
  }
}

struct CommandError: Error {
  let message: String
  init(_ message: String) { self.message = message }
}
