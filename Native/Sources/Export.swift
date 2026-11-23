import Foundation

enum StatsExport {
    enum Format: String { case json, csv }

    private struct JSONReport: Encodable {
        let schemaVersion = 1
        let exportedAt: String
        let timeZone: String
        let messages: [StatsMessage]
    }

    static func data(_ format: Format, items: [StatsMessage], date: Date = Date(),
                     timeZone: TimeZone = .current) throws -> Data {
        let utc = ISO8601DateFormatter()
        utc.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        utc.timeZone = TimeZone(secondsFromGMT: 0)
        if format == .json {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            return try encoder.encode(JSONReport(exportedAt: utc.string(from: date), timeZone: timeZone.identifier, messages: items))
        }
        let local = DateFormatter()
        local.locale = Locale(identifier: "en_US_POSIX")
        local.calendar = Calendar(identifier: .gregorian)
        local.timeZone = timeZone
        local.dateFormat = "yyyy-MM-dd"
        func escaped(_ value: String) -> String {
            let safe = value.first.map { "=+-@\t\r\n".contains($0) } == true ? "'" + value : value
            return "\"" + safe.replacingOccurrences(of: "\"", with: "\"\"") + "\""
        }
        let header = ["消息 ID", "对话 ID", "创建时间 (UTC)", "本地日期", "模式", "模型"]
        var lines = [header.map(escaped).joined(separator: ",")]
        for item in items {
            let timestamp = item.createdAt.map { Date(timeIntervalSince1970: $0 / 1000) }
            let fields = [item.id, item.conversationId, timestamp.map(utc.string(from:)) ?? "",
                          timestamp.map(local.string(from:)) ?? "", item.mode, item.model]
            lines.append(fields.map(escaped).joined(separator: ","))
        }
        return Data(("\u{FEFF}" + lines.joined(separator: "\r\n") + "\r\n").utf8)
    }
}
