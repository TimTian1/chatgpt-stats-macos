import Foundation

@main
struct ReportTests {
    @MainActor static func main() async throws {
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
        let legacy = try JSONDecoder().decode(StatsState.self, from: Data(#"{"lastSuccessAt":1,"phase":"success"}"#.utf8))
        precondition(legacy.lastRecentCompletedAt == nil && legacy.lastRecentMissing == nil)

        let root = FileManager.default.temporaryDirectory.appendingPathComponent("stats-model-" + UUID().uuidString)
        let snapshots = root.appendingPathComponent("Snapshots")
        try FileManager.default.createDirectory(at: snapshots, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        var clock = today
        let model = StatsModel(storageURL: root, now: { clock })
        var publication = 1.0
        func load(_ state: StatsState) async throws {
            publication += 1
            let snapshot = ScopeSnapshot(scope: String(repeating: "a", count: 64), messages: rows,
                                         state: state, publishedAt: publication)
            try JSONEncoder().encode(snapshot).write(to: snapshots.appendingPathComponent("scope.json"), options: .atomic)
            model.reload()
            for _ in 0..<200 {
                if model.selected?.publishedAt == publication { return }
                try await Task.sleep(nanoseconds: 5_000_000)
            }
            preconditionFailure("The model did not load its isolated snapshot")
        }
        var state = StatsState(lastSuccessAt: 1, lastFullAt: 1, lastMissing: 0,
                               lastCoverage: StatsCoverage(normal: true, archived: "included", projects: "included"),
                               phase: "success", lastError: nil, retryAt: nil)
        try await load(state)
        precondition(!model.hasIncompleteHistory && model.canRequestSync)
        var recentUpdate = state
        recentUpdate.progress = StatsProgress(list: "recent", processed: 4, total: nil)
        recentUpdate = StatsState(lastSuccessAt: recentUpdate.lastSuccessAt, lastFullAt: recentUpdate.lastFullAt,
                                  lastMissing: recentUpdate.lastMissing, lastCoverage: recentUpdate.lastCoverage,
                                  phase: "running", lastError: nil, retryAt: nil, progress: recentUpdate.progress)
        try await load(recentUpdate)
        precondition(!model.hasIncompleteHistory && model.coverageWarning.isEmpty)
        precondition(model.statusLabel == "更新近期对话" && model.statusDetail.contains("正在更新近期对话"))
        precondition(!model.canRequestSync)

        let knownGaps = StatsState(lastSuccessAt: 1, lastFullAt: 1, lastMissing: 1,
                                   lastCoverage: StatsCoverage(normal: true, archived: "unverified", projects: "included"),
                                   phase: "error", lastError: "同步未完成，请稍后重试。", retryAt: nil)
        try await load(knownGaps)
        precondition(model.historyGapReasons == ["归档对话范围尚未核实", "上次历史扫描有 1 个对话未能读取"])
        precondition(model.hasIncompleteHistory && !model.isInitialBackfill)
        precondition(model.statusDetail.contains("同步未完成，请稍后重试。"))
        precondition(model.statusDetail.contains("归档对话范围尚未核实") && model.statusDetail.contains("1 个对话未能读取"))
        precondition(!model.coverageWarning.contains("首次") && !model.coverageWarning.contains("项目"))
        let emptyArchive = StatsState(lastSuccessAt: 1, lastFullAt: 1, lastMissing: 1,
                                      lastCoverage: StatsCoverage(normal: true, archived: "empty", projects: "included"),
                                      phase: "success", lastError: nil, retryAt: nil)
        try await load(emptyArchive)
        precondition(model.historyGapReasons == ["上次历史扫描有 1 个对话未能读取"])
        precondition(model.hasIncompleteHistory && !model.coverageWarning.contains("归档"))
        let verifiedEmpty = StatsState(lastSuccessAt: 1, lastFullAt: 1, lastMissing: 0,
                                       lastCoverage: emptyArchive.lastCoverage, phase: "success", lastError: nil, retryAt: nil)
        try await load(verifiedEmpty)
        precondition(!model.hasIncompleteHistory)
        state.lastRecentMissing = 2
        try await load(state)
        precondition(model.hasIncompleteHistory && model.statusDetail.contains("近期"))
        state = StatsState(lastSuccessAt: 1, lastFullAt: 1, lastMissing: 1,
                           lastCoverage: StatsCoverage(normal: false, archived: "unverified", projects: "partial"),
                           phase: "running", lastError: nil, retryAt: nil,
                           progress: StatsProgress(list: "recent", processed: 3, total: nil))
        try await load(state)
        precondition(!model.isInitialBackfill && model.hasIncompleteHistory && !model.canRequestSync)
        state = StatsState(lastSuccessAt: 1, lastFullAt: 1, lastMissing: 0, lastCoverage: nil,
                           phase: "error", lastError: nil,
                           retryAt: clock.addingTimeInterval(60).timeIntervalSince1970 * 1000)
        try await load(state)
        precondition(!model.canRequestSync)
        clock = clock.addingTimeInterval(61)
        model.reload()
        precondition(model.canRequestSync)
        model.noteSyncRequested()
        precondition(model.pendingRequest && !model.canRequestSync)
        clock = clock.addingTimeInterval(91)
        model.reload()
        precondition(!model.pendingRequest && model.canRequestSync)
        print("macOS date boundaries, drill-down and counts verified.")
        print("Partial coverage, legacy snapshots, recent missing counts and sync cooldown recovery verified.")
        print("Specific historical gaps remain visible alongside errors; recent refresh alone is not an incomplete-history warning.")
    }
}
