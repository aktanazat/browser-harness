// Messages attachment download buttons and Finder-style file clipboard writes.
// fetch reads {guid, conversation, file:{id,name}} from stdin.
// It requests downloads; daemon/imessage.ts confirms their files in chat.db.
import AppKit
import ApplicationServices
import Foundation

struct Attachment: Decodable {
    let id: String
    let name: String
}
struct Request: Decodable {
    let guid: String
    let conversation: [String]
    let file: Attachment
}
struct Failure: Error { let message: String }

func printJSON(_ value: [String: Any]) {
    do {
        let data = try JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes])
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([10]))
    } catch {
        FileHandle.standardError.write(Data("cannot encode attachment result\n".utf8))
        exit(1)
    }
}
func attribute(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success ? value : nil
}
func normalized(_ text: String) -> String {
    text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ").lowercased()
}
func sameConversation(_ title: String, _ names: [String]) -> Bool {
    names.contains { name in
        if normalized(title) == normalized(name) { return true }
        let digits = name.filter(\.isNumber)
        return digits.count >= 10 && title.filter(\.isNumber).suffix(10) == digits.suffix(10)
    }
}
func messages() -> NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.MobileSMS").first
}
func openMessage(_ guid: UUID) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = ["-g", "messages://open?message-guid=\(guid.uuidString)"]
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { throw Failure(message: "Messages could not open the attachment's conversation") }
}
func messageBoundary(_ role: String) -> Bool {
    role == kAXRowRole || role == kAXCellRole || role == kAXGroupRole
}
func messageIdentity(role: String, identifier: String?) -> UUID? {
    guard messageBoundary(role), let identifier else { return nil }
    return UUID(uuidString: identifier)
}
func matchesFilename(_ expected: String, title: String?, description: String?) -> Bool {
    if title == expected { return true }
    guard let description else { return false }
    let parts = description.components(separatedBy: ", ")
    return parts.count == 3 && parts[1] == expected
}
func ownsMessage(_ button: AXUIElement, guid: UUID) -> Bool {
    var visited = Set<AXUIElement>()
    var node = button
    while visited.insert(node).inserted,
          let parent = attribute(node, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() {
        node = parent as! AXUIElement
        let role = attribute(node, kAXRoleAttribute) as? String ?? ""
        if messageBoundary(role) {
            return messageIdentity(role: role, identifier: attribute(node, kAXIdentifierAttribute) as? String) == guid
        }
    }
    return false
}
func isDownload(_ element: AXUIElement, guid: UUID, name: String) -> Bool {
    attribute(element, kAXRoleAttribute) as? String == kAXButtonRole &&
        attribute(element, kAXIdentifierAttribute) as? String == "Sticker" &&
        matchesFilename(name, title: attribute(element, kAXTitleAttribute) as? String,
                        description: attribute(element, kAXDescriptionAttribute) as? String) &&
        attribute(element, kAXEnabledAttribute) as? Bool == true &&
        ownsMessage(element, guid: guid)
}
func downloadButton(_ app: AXUIElement, request: Request, guid: UUID) throws -> AXUIElement? {
    var found: AXUIElement?
    var visited = Set<AXUIElement>()
    var nodes = (attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []).filter {
        sameConversation(attribute($0, kAXTitleAttribute) as? String ?? "", request.conversation)
    }
    while let node = nodes.popLast() {
        guard visited.insert(node).inserted else { continue }
        if isDownload(node, guid: guid, name: request.file.name) {
            guard found == nil else { throw Failure(message: "Messages showed more than one matching attachment control; nothing was pressed") }
            found = node
        }
        nodes.append(contentsOf: attribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? [])
    }
    return found
}
func fetch(_ request: Request) {
    guard AXIsProcessTrusted() else {
        return printJSON(["error": "this app needs Accessibility permission in System Settings > Privacy & Security > Accessibility"])
    }
    let wasRunning = messages() != nil
    var result: [String: Any] = [:]
    defer {
        if !wasRunning, let app = messages() { result["launched"] = app.processIdentifier }
        printJSON(result)
    }
    do {
        guard let guid = UUID(uuidString: request.guid) else { throw Failure(message: "invalid message guid") }
        try openMessage(guid)
        let start = Date()
        let deadline = start.addingTimeInterval(10)
        var reopened = false
        repeat {
            // Pump AppKit's running-application cache as Messages starts.
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
            if let running = messages() {
                let app = AXUIElementCreateApplication(running.processIdentifier)
                AXUIElementSetMessagingTimeout(app, 1)
                if let button = try downloadButton(app, request: request, guid: guid),
                   isDownload(button, guid: guid, name: request.file.name) {
                    guard AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else {
                        throw Failure(message: "Messages could not request \(request.file.name); check its download before retrying")
                    }
                    result["pressed"] = [request.file.id]
                    return
                }
            }
            // A cold launch sometimes creates a window without following the URL.
            if !reopened, Date().timeIntervalSince(start) >= 2 {
                try openMessage(guid)
                reopened = true
            }
        } while Date() < deadline
        throw Failure(message: "Messages could not verify the download button on the exact message; download the file in Messages and try again")
    } catch {
        result["error"] = (error as? Failure)?.message ?? error.localizedDescription
    }
}
func copyFiles(_ paths: [String]) throws {
    guard !paths.isEmpty else { throw Failure(message: "copy needs file paths") }
    let urls = try paths.map { path -> NSURL in
        var directory: ObjCBool = false
        guard path.hasPrefix("/"), FileManager.default.fileExists(atPath: path, isDirectory: &directory), !directory.boolValue else {
            throw Failure(message: "no file at \(path); clipboard unchanged")
        }
        return NSURL(fileURLWithPath: path)
    }
    let board = NSPasteboard.general
    board.clearContents()
    guard board.writeObjects(urls) else { throw Failure(message: "the clipboard rejected the files") }
    let readback = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [NSURL] ?? []
    guard readback.map(\.path) == urls.map(\.path) else { throw Failure(message: "the clipboard did not retain every file") }
    printJSON(["clipboard": true, "files": paths])
}

let args = Array(CommandLine.arguments.dropFirst())
do {
    switch args.first {
    case "fetch":
        let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
        fetch(request)
    case "copy": try copyFiles(Array(args.dropFirst()))
    case "quit":
        guard let raw = args.dropFirst().first, let pid = pid_t(raw) else { throw Failure(message: "quit needs the launched Messages pid") }
        if let app = NSRunningApplication(processIdentifier: pid), app.bundleIdentifier == "com.apple.MobileSMS" {
            guard app.terminate() else { throw Failure(message: "could not close the Messages app opened for downloads") }
            let deadline = Date().addingTimeInterval(5)
            while !app.isTerminated, Date() < deadline {
                RunLoop.current.run(until: Date().addingTimeInterval(0.1))
            }
            guard app.isTerminated else { throw Failure(message: "Messages did not close after its downloads finished") }
        }
        printJSON(["closed": true])
    default: throw Failure(message: "usage: attachments fetch < request.json | copy PATH... | quit PID")
    }
} catch {
    FileHandle.standardError.write(Data(((error as? Failure)?.message ?? error.localizedDescription).utf8))
    FileHandle.standardError.write(Data([10]))
    exit(1)
}
