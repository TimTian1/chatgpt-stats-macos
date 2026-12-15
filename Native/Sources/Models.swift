import Foundation
import Darwin

struct StatsMessage: Codable, Identifiable {
    let id: String
    let conversationId: String
    let createdAt: Double?
    let mode: String
    let model: String
}

struct StatsCoverage: Codable {
    let normal: Bool
    let archived: String
    var projects: String? = nil
}

struct StatsProgress: Codable {
    let list: String
    let processed: Int
    let total: Int?
}

struct StatsState: Codable {
    let lastSuccessAt: Double?
    let lastFullAt: Double?
    let lastMissing: Int?
    let lastCoverage: StatsCoverage?
    let phase: String?
    let lastError: String?
    let retryAt: Double?
    var progress: StatsProgress? = nil
    var lastRecentCompletedAt: Double? = nil
    var lastRecentMissing: Int? = nil
}

struct ScopeSnapshot: Codable, Identifiable {
    let scope: String
    let messages: [StatsMessage]
    let state: StatsState
    let publishedAt: Double
    var id: String { scope }
}

struct StatsDiagnostic: Codable {
    let code: String
    let at: Double
}

struct StatsCommand: Codable {
    let id: String
    let kind: String
    let createdAt: Double
}

enum StatsFileError: Error { case invalidLocalFile, invalidCommand, io(Int32) }

enum StatsFiles {
    static let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("ChatGPT Message Stats", isDirectory: true)
    static var now: Double { (Date().timeIntervalSince1970 * 1000).rounded(.down) }

    static func snapshotsDirectory(_ base: URL) -> URL { base.appendingPathComponent("Snapshots", isDirectory: true) }

    static func ensureDirectory(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true,
                                               attributes: [.posixPermissions: 0o700])
        var info = stat()
        guard lstat(url.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR, info.st_uid == getuid() else {
            throw StatsFileError.invalidLocalFile
        }
        if info.st_mode & 0o777 != 0o700, chmod(url.path, 0o700) != 0 { throw StatsFileError.io(errno) }
    }

    static func withLock<T>(_ base: URL, _ body: () throws -> T) throws -> T {
        try ensureDirectory(base)
        let fd = open(base.appendingPathComponent(".store.lock").path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw StatsFileError.io(errno) }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw StatsFileError.io(errno) }
        defer { flock(fd, LOCK_UN) }
        return try body()
    }

    static func readIfPresent<T: Decodable>(_ type: T.Type, from url: URL) throws -> T? {
        do {
            return try JSONDecoder().decode(type, from: Data(contentsOf: url))
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            return nil
        }
    }

    static func loadSnapshots(at base: URL = root) throws -> [ScopeSnapshot] {
        let dir = snapshotsDirectory(base)
        guard FileManager.default.fileExists(atPath: dir.path) else { return [] }
        let urls = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])
        return try urls.filter { $0.pathExtension == "json" }.map {
            try JSONDecoder().decode(ScopeSnapshot.self, from: Data(contentsOf: $0, options: .mappedIfSafe))
        }.sorted { $0.publishedAt > $1.publishedAt }
    }

    static func loadDiagnostic(at base: URL = root) throws -> StatsDiagnostic? {
        try readIfPresent(StatsDiagnostic.self, from: base.appendingPathComponent("diagnostic.json"))
    }

    // Write into the same private directory as the final file; rename publishes one complete version.
    static func publish<T: Encodable>(_ value: T, to target: URL) throws {
        let temporary = target.deletingLastPathComponent().appendingPathComponent(".tmp-" + UUID().uuidString)
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw StatsFileError.io(errno) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close(); unlink(temporary.path) }
        try file.write(contentsOf: JSONEncoder().encode(value))
        try file.synchronize()
        guard rename(temporary.path, target.path) == 0 else { throw StatsFileError.io(errno) }
    }

    static func enqueueCommand(kind: String, at base: URL = root) throws -> String {
        guard ["sync", "full"].contains(kind) else { throw StatsFileError.invalidCommand }
        return try withLock(base) {
            let command = StatsCommand(id: UUID().uuidString.lowercased(), kind: kind, createdAt: now)
            try publish(command, to: base.appendingPathComponent("command.json"))
            return command.id
        }
    }

    static func pendingCommand(at base: URL, acknowledge id: String? = nil) throws -> StatsCommand? {
        try withLock(base) {
            let file = base.appendingPathComponent("command.json")
            guard let cmd = try readIfPresent(StatsCommand.self, from: file) else { return nil }
            if cmd.id == id || now - cmd.createdAt > 15 * 60 * 1000 {
                try FileManager.default.removeItem(at: file)
                return nil
            }
            return cmd
        }
    }
}
