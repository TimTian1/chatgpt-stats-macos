import Foundation

@main
struct ReportTests {
    static func main() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai")!
        let today = calendar.date(from: DateComponents(year: 2026, month: 11, day: 22, hour: 13))!
        let offsets = [0, -1, -6, -7, -29, -30]
        var rows = offsets.enumerated().map { index, offset in
            let date = calendar.date(byAdding: .day, value: offset, to: today)!
            return StatsMessage(id: "message-\(index)", conversationId: "conversation",
                                createdAt: date.timeIntervalSince1970 * 1000,
                                mode: index == 0 ? "Work" : "Chat",
                                model: index == 0 ? "known-model" : "Unknown")
        }
        rows.append(StatsMessage(id: "undated", conversationId: "conversation",
                                 createdAt: nil, mode: "Unknown", model: "Unknown"))
        let report = StatsReport(rows, now: today, calendar: calendar)
        precondition(report.today == 1 && report.yesterday == 1 && report.week == 3 && report.month == 5)
        precondition(report.all == 7 && report.undated == 1 && report.days.count == 30)
        precondition(report.byDay[calendar.startOfDay(for: today)]?.first?.id == "message-0")
        precondition(report.modes.first(where: { $0.name == "Work" })?.count == 1)
        precondition(report.models.first(where: { $0.name == "Unknown" })?.count == 6)
        print("macOS date boundaries, drill-down and counts verified.")
    }
}
