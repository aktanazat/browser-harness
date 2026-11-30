import Foundation

// One JSON object a line on stdin and stdout, shaped as WebDriver BiDi's
// messages: a command {id, method, params}, its answer {id, type:
// "success", result} or {id, type: "error", error, message}, and an event
// {type: "event", method, params}. The bridge (webkit/bridge.ts) starts this
// app as its child, so nothing else can reach it: there is no port.

typealias JSON = [String: Any]

enum Wire {
  private static let out = FileHandle.standardOutput

  static func write(_ message: JSON) {
    guard var data = try? JSONSerialization.data(withJSONObject: message, options: [.withoutEscapingSlashes]) else {
      FileHandle.standardError.write(Data("[webkit-host] an answer could not be encoded\n".utf8))
      return
    }
    data.append(0x0A)
    out.write(data)
  }

  static func success(_ id: Int, _ result: JSON = [:]) {
    write(["id": id, "type": "success", "result": result])
  }

  static func failure(_ id: Int, _ message: String) {
    write(["id": id, "type": "error", "error": "unknown error", "message": message])
  }

  static func event(_ method: String, _ params: JSON) {
    write(["type": "event", "method": method, "params": params])
  }

  // Reads lines on a thread of its own and hands each command to the main
  // thread; stdin closing (the bridge ended) ends the app.
  static func listen(_ handle: @escaping (Int, String, JSON) -> Void) {
    Thread.detachNewThread {
      while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
              let message = (try? JSONSerialization.jsonObject(with: data)) as? JSON,
              let id = message["id"] as? Int, let method = message["method"] as? String else {
          FileHandle.standardError.write(Data("[webkit-host] ignored a line that is not a command\n".utf8))
          continue
        }
        let params = message["params"] as? JSON ?? [:]
        DispatchQueue.main.async { handle(id, method, params) }
      }
      DispatchQueue.main.async { exit(0) }
    }
  }
}

struct CommandError: Error {
  let message: String
  init(_ message: String) { self.message = message }
}
