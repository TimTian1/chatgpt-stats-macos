import Foundation

@main
struct ExportTests {
    static func main() throws {
        let moment = Date(timeIntervalSince1970: 1_795_345_200)
        let rows = [
            StatsMessage(id: "msg1", conversationId: "chat1", createdAt: moment.timeIntervalSince1970 * 1000, mode: "Chat", model: "test-model"),
            StatsMessage(id: "=synthetic", conversationId: "chat2", createdAt: nil, mode: "Unknown", model: "Unknown")
        ]
        let zone = TimeZone(identifier: "Asia/Shanghai")!
        let json = try StatsExport.data(.json, items: rows, date: moment, timeZone: zone)
        let decoded = try JSONSerialization.jsonObject(with: json) as! [String: Any]
        precondition(decoded["timeZone"] as? String == zone.identifier)
        precondition((decoded["messages"] as? [[String: Any]])?.count == 2)
        let csv = try StatsExport.data(.csv, items: rows, date: moment, timeZone: zone)
        let content = String(decoding: csv, as: UTF8.self)
        precondition(content.first == "\u{FEFF}")
        precondition(content.contains("\"'=synthetic\",\"chat2\",\"\",\"\",\"Unknown\",\"Unknown\""))
        precondition(content.contains("Z\",\"2026-11-22\""))
        print("macOS CSV/JSON exports verified.")
    }
}
