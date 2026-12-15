import Foundation
import Darwin
import CoreFoundation

private typealias Object = [String: Any]
private enum FrameError: Error { case invalid, truncated, oversized, stale }

private func fields(_ input: Any?, _ allowed: Set<String>) throws -> Object {
    guard let object = input as? Object, Set(object.keys).isSubset(of: allowed) else { throw FrameError.invalid }
    return object
}

private func integer(_ value: Any?, max: Int = 8_640_000_000_000_000) throws -> Int {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue >= 0, number.doubleValue <= Double(max),
          number.doubleValue.rounded(.towardZero) == number.doubleValue else { throw FrameError.invalid }
    return number.intValue
}

private func optionalInteger(_ value: Any?) throws -> Int? {
    if value == nil || value is NSNull { return nil }
    return try integer(value)
}

private func match(_ value: Any?, _ expression: String) throws -> String {
    guard let text = value as? String, text.range(of: expression, options: .regularExpression) != nil else {
        throw FrameError.invalid
    }
    return text
}

private func uuid(_ value: Any?) throws -> String {
    guard let text = value as? String, text.utf8.count == 36, let parsed = UUID(uuidString: text),
          parsed.uuidString.lowercased() == text.lowercased() else { throw FrameError.invalid }
    return text
}

private func option(_ value: Any?, _ allowed: [String]) throws -> String {
    guard let text = value as? String, allowed.contains(text) else { throw FrameError.invalid }
    return text
}

private func parseState(_ raw: Any?) throws -> StatsState {
    let s = try fields(raw, ["lastSuccessAt", "lastFullAt", "lastMissing", "lastCoverage", "phase", "lastError", "retryAt", "progress", "lastRecentCompletedAt", "lastRecentMissing"])
    var coverage: StatsCoverage?
    if let raw = s["lastCoverage"], !(raw is NSNull) {
        let list = try fields(raw, ["normal", "archived", "projects"])
        guard let normal = list["normal"] as? NSNumber, CFGetTypeID(normal) == CFBooleanGetTypeID() else {
            throw FrameError.invalid
        }
        var projects: String?
        if let value = list["projects"], !(value is NSNull) {
            projects = try option(value, ["included", "partial", "unsupported", "unverified"])
        }
        coverage = StatsCoverage(normal: normal.boolValue, archived: try option(list["archived"], ["included", "empty", "unsupported", "unverified"]), projects: projects)
    }
    var progress: StatsProgress?
    if let raw = s["progress"], !(raw is NSNull) {
        let p = try fields(raw, ["list", "processed", "total"])
        progress = StatsProgress(list: try option(p["list"], ["normal", "archived", "projects", "recent"]),
                                 processed: try integer(p["processed"]), total: try optionalInteger(p["total"]))
    }
    let allowedErrors = [
        "请在 Chrome 中打开并登录 ChatGPT。", "请刷新 ChatGPT 标签页后重试。", "ChatGPT 暂时限制请求，请稍后重试。",
        "无法确认当前工作区，请重新同步。", "同步中断，已保存的进度会保留。", "同步未完成，请稍后重试。",
        "请打开可用的 ChatGPT 标签页后再同步。", "请在 ChatGPT 标签页检查登录或验证提示。",
        "ChatGPT 暂时限制请求，已保存进度。", "连续遇到 ChatGPT 限流，已停止自动重试。冷却结束后可手动继续。",
        "本轮有部分对话未能读取，已保存可用数据。"
    ]
    var lastError: String?
    if let raw = s["lastError"], !(raw is NSNull) {
        guard let text = raw as? String, text.utf8.count <= 1200 else { throw FrameError.invalid }
        if !text.isEmpty { lastError = allowedErrors.contains(text) ? text : "同步未完成，请稍后重试。" }
    }
    var phase: String?
    if let raw = s["phase"], !(raw is NSNull) { phase = try option(raw, ["idle", "running", "paused", "success", "error"]) }
    return StatsState(lastSuccessAt: try optionalInteger(s["lastSuccessAt"]).map(Double.init),
                      lastFullAt: try optionalInteger(s["lastFullAt"]).map(Double.init),
                      lastMissing: try optionalInteger(s["lastMissing"]), lastCoverage: coverage,
                      phase: phase, lastError: lastError, retryAt: try optionalInteger(s["retryAt"]).map(Double.init),
                      progress: progress,
                      lastRecentCompletedAt: try optionalInteger(s["lastRecentCompletedAt"]).map(Double.init),
                      lastRecentMissing: try optionalInteger(s["lastRecentMissing"]))
}

private func parseMessage(_ raw: Any) throws -> StatsMessage {
    let m = try fields(raw, ["id", "conversationId", "createdAt", "mode", "model"])
    let identifier = #"\A[A-Za-z0-9_-]{1,128}\z"#
    let id = try match(m["id"], identifier)
    let conversation = try match(m["conversationId"], identifier)
    let mode = try option(m["mode"], ["Chat", "Work", "Unknown"])
    let model = try match(m["model"], #"\A[A-Za-z0-9][A-Za-z0-9_.:\-]{0,79}\z"#)
    return StatsMessage(id: id, conversationId: conversation, createdAt: try optionalInteger(m["createdAt"]).map(Double.init),
                        mode: mode, model: model)
}

private final class SnapshotWriter {
    let base: URL
    let id: String
    let scope: String
    let count: Int
    let generatedAt: Double
    let temporary: URL
    let file: FileHandle
    private(set) var chunks = 0
    private var messageIDs = Set<String>()

    init(_ value: Object, at base: URL) throws {
        self.base = base
        id = try uuid(value["snapshotId"])
        scope = try match(value["scope"], #"\A[a-f0-9]{64}\z"#)
        count = try integer(value["count"], max: 1_000_000)
        generatedAt = Double(try integer(value["generatedAt"]))
        guard generatedAt > 0, generatedAt <= StatsFiles.now + 300_000 else { throw FrameError.invalid }
        let state = try parseState(value["state"])
        let dir = StatsFiles.snapshotsDirectory(base)
        try StatsFiles.ensureDirectory(base)
        try StatsFiles.ensureDirectory(dir)
        temporary = dir.appendingPathComponent(".partial-" + UUID().uuidString)
        let fd = open(temporary.path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw StatsFileError.io(errno) }
        file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        do {
            guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { throw StatsFileError.io(errno) }
            try Self.removeAbandoned(in: dir)
            try file.write(contentsOf: Data("{\"scope\":\"\(scope)\",\"publishedAt\":\(Int(generatedAt)),\"state\":".utf8))
            try file.write(contentsOf: JSONEncoder().encode(state))
            try file.write(contentsOf: Data(",\"messages\":[".utf8))
        } catch {
            unlink(temporary.path)
            throw error
        }
    }

    deinit {
        unlink(temporary.path)
        try? file.close()
    }

    // Chrome may kill a host without delivering EOF. Only discard old, unlocked staging files.
    private static func removeAbandoned(in dir: URL) throws {
        let candidates = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])
        for url in candidates where url.lastPathComponent.hasPrefix(".partial-") {
            guard let modified = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
                  Date().timeIntervalSince(modified) > 3600 else { continue }
            let fd = open(url.path, O_RDWR | O_NOFOLLOW | O_CLOEXEC)
            if fd >= 0 {
                if flock(fd, LOCK_EX | LOCK_NB) == 0 { unlink(url.path) }
                close(fd)
            }
        }
    }

    func append(_ value: Object) throws -> Int {
        guard try uuid(value["snapshotId"]) == id, try integer(value["index"]) == chunks,
              let raw = value["records"] as? [Any], !raw.isEmpty, raw.count <= 250,
              messageIDs.count + raw.count <= count else { throw FrameError.invalid }
        let messages = try raw.map(parseMessage)
        for message in messages {
            guard messageIDs.insert(message.id).inserted else { throw FrameError.invalid }
        }
        let array = try JSONEncoder().encode(messages)
        if chunks > 0 { try file.write(contentsOf: Data([44])) }
        try file.write(contentsOf: array.dropFirst().dropLast())
        chunks += 1
        return chunks - 1
    }

    func commit(_ value: Object) throws {
        guard try uuid(value["snapshotId"]) == id, try integer(value["chunks"]) == chunks,
              try integer(value["count"]) == count, messageIDs.count == count else { throw FrameError.invalid }
        try file.write(contentsOf: Data("]}".utf8))
        try file.synchronize()
        let target = StatsFiles.snapshotsDirectory(base).appendingPathComponent(scope + ".json")
        try StatsFiles.withLock(base) {
            var info = stat()
            if lstat(target.path, &info) == 0 {
                guard (info.st_mode & S_IFMT) == S_IFREG else { throw StatsFileError.invalidLocalFile }
                let previous = Double(info.st_mtimespec.tv_sec) * 1000 + Double(info.st_mtimespec.tv_nsec) / 1_000_000
                guard previous.rounded() <= generatedAt else { throw FrameError.stale }
            } else if errno != ENOENT { throw StatsFileError.io(errno) }
            try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: generatedAt / 1000)],
                                                  ofItemAtPath: temporary.path)
            guard rename(temporary.path, target.path) == 0 else { throw StatsFileError.io(errno) }
            if let diagnostic = try StatsFiles.loadDiagnostic(at: base), diagnostic.at <= generatedAt {
                try FileManager.default.removeItem(at: base.appendingPathComponent("diagnostic.json"))
            }
        }
    }
}

private final class PortSession {
    let base: URL
    var writer: SnapshotWriter?
    init(_ base: URL) { self.base = base }

    func handle(_ raw: Data) throws -> Object {
        guard let value = try JSONSerialization.jsonObject(with: raw) as? Object,
              try integer(value["version"]) == 1, let type = value["type"] as? String else { throw FrameError.invalid }
        func check(_ keys: Set<String>) throws { _ = try fields(value, keys.union(["version", "type"])) }
        switch type {
        case "begin":
            try check(["snapshotId", "scope", "generatedAt", "state", "count"])
            guard writer == nil else { throw FrameError.invalid }
            let next = try SnapshotWriter(value, at: base)
            writer = next
            return ["ok":true, "type":"ack", "snapshotId":next.id, "stage":"begin"]
        case "chunk":
            try check(["snapshotId", "index", "records"])
            guard let writer else { throw FrameError.invalid }
            let index = try writer.append(value)
            return ["ok":true, "type":"ack", "snapshotId":writer.id, "stage":"chunk", "index":index]
        case "commit":
            try check(["snapshotId", "count", "chunks"])
            guard let pending = writer else { throw FrameError.invalid }
            try pending.commit(value)
            writer = nil
            return ["ok":true, "type":"ack", "snapshotId":pending.id, "stage":"commit"]
        case "poll":
            try check([])
            var result: Object = ["ok":true, "type":"poll", "command":NSNull()]
            if let command = try StatsFiles.pendingCommand(at: base) {
                result["command"] = ["id":command.id, "kind":command.kind]
            }
            return result
        case "ack":
            try check(["id"])
            let id = try uuid(value["id"])
            _ = try StatsFiles.pendingCommand(at: base, acknowledge: id)
            return ["ok":true, "type":"ack", "id":id]
        case "diagnostic":
            try check(["code"])
            let code = try option(value["code"], ["no_tab", "signed_out", "waiting", "unavailable"])
            try StatsFiles.withLock(base) {
                try StatsFiles.publish(StatsDiagnostic(code: code, at: StatsFiles.now),
                                       to: base.appendingPathComponent("diagnostic.json"))
            }
            return ["ok":true, "type":"diagnostic"]
        default:
            throw FrameError.invalid
        }
    }
}

enum NativeHost {
    private static func readBytes(_ count: Int) throws -> Data? {
        var buffer = Data()
        while buffer.count < count {
            guard let bytes = try FileHandle.standardInput.read(upToCount: count - buffer.count), !bytes.isEmpty else {
                if buffer.isEmpty { return nil }
                throw FrameError.truncated
            }
            buffer.append(bytes)
        }
        return buffer
    }

    private static func reply(_ object: Object) throws {
        let bytes = try JSONSerialization.data(withJSONObject: object)
        var length = UInt32(bytes.count).littleEndian
        var packet = withUnsafeBytes(of: &length) { Data($0) }
        packet.append(bytes)
        try FileHandle.standardOutput.write(contentsOf: packet)
    }

    // Chrome launches the executable with the extension origin in argv[1].
    static func run(allowedExtensionID: String, at base: URL = StatsFiles.root,
                    arguments: [String] = CommandLine.arguments) -> Int32 {
        guard (try? match(allowedExtensionID, #"\A[a-p]{32}\z"#)) != nil,
              arguments.count >= 2, arguments[1] == "chrome-extension://\(allowedExtensionID)/" else { return 2 }
        let session = PortSession(base)
        do {
            while let length = try readBytes(4) {
                let n = length.withUnsafeBytes { Int(UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self))) }
                guard n > 0, n <= 512 * 1024 else { throw FrameError.oversized }
                guard let frame = try readBytes(n) else { throw FrameError.truncated }
                do { try reply(session.handle(frame)) }
                catch {
                    session.writer = nil
                    try reply(["ok":false, "error":"Invalid or outdated snapshot, or local storage unavailable."])
                }
            }
            return 0
        } catch {
            return 1
        }
    }
}
