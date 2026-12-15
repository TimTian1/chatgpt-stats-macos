import SwiftUI
import AppKit

// Explicit property-wrapper spelling also works with standalone Command Line Tools.
private typealias ViewState<Value> = SwiftUI.State<Value>

struct DayCount: Identifiable {
    let date: Date
    let count: Int
    var id: Date { date }
}

struct NamedCount: Identifiable {
    let name: String
    let count: Int
    var id: String { name }
}

struct StatsReport {
    var days: [DayCount] = []
    var byDay: [Date: [StatsMessage]] = [:]
    var modes: [NamedCount] = []
    var models: [NamedCount] = []
    var all = 0
    var undated = 0
    var today: Int { days.last?.count ?? 0 }
    var yesterday: Int { days.dropLast().last?.count ?? 0 }
    var week: Int { days.suffix(7).reduce(0) { $0 + $1.count } }
    var month: Int { days.reduce(0) { $0 + $1.count } }

    init(_ records: [StatsMessage] = [], now: Date = Date(), calendar: Calendar = .current) {
        var modeCounts: [String: Int] = ["Chat": 0, "Work": 0, "Unknown": 0]
        var modelCounts: [String: Int] = [:]
        all = records.count
        for row in records {
            modeCounts[row.mode, default: 0] += 1
            modelCounts[row.model, default: 0] += 1
            guard let ms = row.createdAt, ms.isFinite, ms > 0 else {
                undated += 1
                continue
            }
            let day = calendar.startOfDay(for: Date(timeIntervalSince1970: ms / 1000))
            byDay[day, default: []].append(row)
        }
        let startToday = calendar.startOfDay(for: now)
        for offset in (-29)...0 {
            guard let date = calendar.date(byAdding: .day, value: offset, to: startToday) else { continue }
            days.append(DayCount(date: date, count: byDay[date]?.count ?? 0))
        }
        modes = ["Chat", "Work", "Unknown"].map { NamedCount(name: $0, count: modeCounts[$0] ?? 0) }
        models = modelCounts.map { NamedCount(name: $0.key, count: $0.value) }
            .sorted { $0.count != $1.count ? $0.count > $1.count : $0.name < $1.name }
    }
}

@MainActor
final class StatsModel: ObservableObject {
    @Published private(set) var selected: ScopeSnapshot?
    @Published private(set) var report = StatsReport()
    @Published private(set) var snapshots: [ScopeSnapshot] = []
    @Published private(set) var problem: String?
    @Published private(set) var diagnostic: StatsDiagnostic?
    @Published private(set) var requestAt: Date?
    @Published private(set) var unansweredRequest: Date?
    @Published private(set) var didLoad = false
    @Published private(set) var canRequestSync = true
    private let storageURL: URL
    private let currentDate: () -> Date
    init(storageURL: URL = StatsFiles.root, now: @escaping () -> Date = Date.init) {
        self.storageURL = storageURL
        self.currentDate = now
    }

    private var selectedKey: String?
    private var snapshotVersion: Date?
    private var hasCheckedFiles = false
    private var inFlight = false
    private var mustReload = false
    private var calendarDay = Calendar.current.startOfDay(for: Date())
    private var zone = TimeZone.current.identifier

    var todayCount: Int? { selected == nil ? nil : report.today }
    var isInitialBackfill: Bool { selected != nil && selected?.state.lastFullAt == nil }
    var historyGapReasons: [String] {
        guard let state = selected?.state else { return [] }
        var reasons: [String] = []
        if state.lastFullAt == nil { reasons.append("首次历史扫描尚未完成") }
        if let coverage = state.lastCoverage {
            if !coverage.normal { reasons.append("未归档对话范围尚未检查完") }
            switch coverage.archived {
            case "included", "empty": break
            case "unsupported": reasons.append("归档对话列表不可用")
            default: reasons.append("归档对话范围尚未核实")
            }
            switch coverage.projects {
            case "included": break
            case "partial": reasons.append("项目对话仅能读取一部分")
            case "unsupported": reasons.append("项目对话列表不可用")
            default: reasons.append("项目对话范围尚未核实")
            }
        } else {
            reasons.append("未归档、归档和项目对话的覆盖范围尚未核实")
        }
        if let missing = state.lastMissing, missing > 0 {
            reasons.append("上次历史扫描有 " + StatsFormat.number(missing) + " 个对话未能读取")
        }
        if let missing = state.lastRecentMissing, missing > 0 {
            reasons.append("上次近期扫描有 " + StatsFormat.number(missing) + " 个对话未能读取")
        }
        return reasons
    }
    var hasIncompleteHistory: Bool { !historyGapReasons.isEmpty }
    var coverageWarning: String { historyGapReasons.joined(separator: "；") }

    private func updateSyncEligibility() {
        let allowed = !pendingRequest && selected?.state.phase != "running" &&
            (selected?.state.retryAt ?? 0) <= currentDate().timeIntervalSince1970 * 1000
        if canRequestSync != allowed { canRequestSync = allowed }
    }

    func reload() {
        updateSyncEligibility()
        guard !inFlight else { mustReload = true; return }
        inFlight = true
        let previousVersion = snapshotVersion
        let wasChecked = hasCheckedFiles
        let cached = snapshots
        let storageURL = storageURL
        DispatchQueue.global(qos: .utility).async { [weak self] in
            do {
                // The native host atomically renames each new snapshot into this directory.
                let dir = StatsFiles.snapshotsDirectory(storageURL)
                let version: Date?
                do {
                    version = try dir.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
                } catch let err as NSError where err.domain == NSCocoaErrorDomain && err.code == NSFileReadNoSuchFileError {
                    version = nil
                }
                let values = wasChecked && previousVersion == version ? cached : try StatsFiles.loadSnapshots(at: storageURL)
                let diagnostic = try StatsFiles.loadDiagnostic(at: storageURL)
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    if !self.didLoad { self.didLoad = true }
                    if self.problem != nil { self.problem = nil }
                    if self.diagnostic?.at != diagnostic?.at || self.diagnostic?.code != diagnostic?.code {
                        self.diagnostic = diagnostic
                    }
                    self.hasCheckedFiles = true
                    self.snapshotVersion = version
                    self.apply(values)
                    self.finishReload()
                }
            } catch {
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.didLoad = true
                    self.problem = "无法读取本地统计。请检查存储后重试。"
                    self.finishReload()
                }
            }
        }
    }

    private func finishReload() {
        inFlight = false
        if mustReload {
            mustReload = false
            reload()
        }
    }

    private func apply(_ values: [ScopeSnapshot], force: Bool = false) {
        let now = currentDate()
        let currentDay = Calendar.current.startOfDay(for: now)
        if let key = selectedKey, !values.contains(where: { $0.scope == key }) { selectedKey = nil }
        let next = values.first(where: { $0.scope == selectedKey }) ?? values.first
        if force || snapshots.count != values.count ||
            zip(values, snapshots).contains(where: { $0.scope != $1.scope || $0.publishedAt != $1.publishedAt }) {
            snapshots = values
        }
        let lastEvent = max(next?.publishedAt ?? 0, diagnostic?.at ?? 0)
        if let pending = requestAt {
            if lastEvent >= pending.timeIntervalSince1970 * 1000 {
                requestAt = nil
            } else if now.timeIntervalSince(pending) >= 90 {
                unansweredRequest = pending
                requestAt = nil
            }
        }
        if let unansweredRequest, lastEvent >= unansweredRequest.timeIntervalSince1970 * 1000 {
            self.unansweredRequest = nil
        }
        if force || selected?.scope != next?.scope || selected?.publishedAt != next?.publishedAt ||
            calendarDay != currentDay || zone != TimeZone.current.identifier {
            selected = next
            report = StatsReport(next?.messages ?? [], now: now)
            calendarDay = currentDay
            zone = TimeZone.current.identifier
        }
        updateSyncEligibility()
    }

    func choose(_ scope: String?) {
        selectedKey = scope
        apply(snapshots, force: true)
    }

    func noteSyncRequested() {
        guard canRequestSync else { return }
        unansweredRequest = nil
        requestAt = currentDate()
        updateSyncEligibility()
    }
    var pendingRequest: Bool { requestAt.map { currentDate().timeIntervalSince($0) < 90 } ?? false }

    var statusLabel: String {
        if problem != nil { return "读取异常" }
        if pendingRequest { return "已请求同步" }
        if let diagnostic {
            switch diagnostic.code {
            case "no_tab": return "等待网页"
            case "signed_out": return "等待登录"
            case "waiting": return "等待同步"
            default: return "暂不可用"
            }
        }
        switch selected?.state.phase {
        case "running": return selected?.state.progress?.list == "recent" ? "更新近期对话" : "同步中"
        case "paused": return isInitialBackfill ? "首次扫描待继续" : "等待继续"
        case "error": return "同步异常"
        default: return selected == nil ? (didLoad ? "等待首次同步" : "读取中") : "已接收数据"
        }
    }

    var statusDetail: String {
        if let problem { return problem }
        if pendingRequest { return "请保持 Chrome 与已登录的 ChatGPT 网页打开，浏览器会在下一次检查时开始同步。" }
        if let diagnostic {
            switch diagnostic.code {
            case "no_tab": return "请在 Chrome 打开 ChatGPT，并保留该标签页。"
            case "signed_out": return "请先在 Chrome 的 ChatGPT 网页中登录。"
            case "waiting": return "正在等待浏览器发送统计数据。"
            default: return "浏览器暂时无法提供数据，请查看扩展的同步状态。"
            }
        }
        if let error = selected?.state.lastError, !error.isEmpty {
            return error + (hasIncompleteHistory ? " 已知覆盖限制：" + coverageWarning + "。" : "")
        }
        if selected == nil { return "请启用配套 Chrome 扩展，打开并登录 ChatGPT 网页。" }
        if let p = selected?.state.progress {
            let source = p.list == "recent" ? "近期对话" : p.list == "projects" ? "项目对话" : p.list == "archived" ? "归档对话" : "未归档对话"
            if selected?.state.phase == "running" {
                return "正在更新" + source + "，已检查 " + StatsFormat.number(p.processed) + " 个会话。"
            }
            return "已保存" + source + "的扫描进度，已检查 " + StatsFormat.number(p.processed) + " 个会话。"
        }
        if selected?.state.phase == "running" { return "正在读取此账户和工作区的网页历史。" }
        if selected?.state.phase == "paused" { return "扩展已保存进度，稍后会继续扫描。" }
        if hasIncompleteHistory { return coverageWarning + "。当前数字仅包含已同步的消息。" }
        if let success = selected?.state.lastSuccessAt { return "上次成功同步于 " + StatsFormat.timestamp(success) }
        return "已接收部分历史，正在等待首次同步完成。"
    }
}

enum StatsFormat {
    static let accent = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ?
            NSColor(red: 0.41, green: 0.84, blue: 0.69, alpha: 1) :
            NSColor(red: 0.07, green: 0.40, blue: 0.31, alpha: 1)
    })
    static let canvas = Color(nsColor: .windowBackgroundColor)
    static let surface = Color(nsColor: .controlBackgroundColor)
    static let line = Color(nsColor: .separatorColor).opacity(0.52)
    static func number(_ value: Int) -> String { value.formatted(.number.locale(Locale(identifier: "zh_CN"))) }
    static func date(_ value: Date, _ template: String) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.timeZone = .current
        f.dateFormat = template
        return f.string(from: value)
    }
    static func timestamp(_ ms: Double) -> String {
        date(Date(timeIntervalSince1970: ms / 1000), "yyyy/MM/dd HH:mm")
    }
}

private enum StatsPane: String, CaseIterable {
    case overview = "统计概览", detail = "消息明细", sync = "数据与同步"
    var symbol: String {
        switch self {
        case .overview: return "chart.bar"
        case .detail: return "list.bullet"
        case .sync: return "arrow.triangle.2.circlepath"
        }
    }
}

private struct Surface<Content: View>: View {
    let content: Content
    init(@ViewBuilder content: () -> Content) { self.content = content() }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) { content }
            .padding(18).frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 13).fill(StatsFormat.surface))
            .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(StatsFormat.line, lineWidth: 1))
    }
}

/// Shared first-run actions for the dashboard and its menu-bar popover.
struct FirstSyncView: View {
    @ObservedObject var model: StatsModel
    let onSetup: () -> Void
    let onSync: () -> Void
    var compact = false

    private var heading: String {
        if model.problem != nil { return "读取统计时遇到问题" }
        switch model.diagnostic?.code {
        case "no_tab": return "在 Chrome 中打开 ChatGPT"
        case "signed_out": return "登录 ChatGPT 网页"
        case "waiting": return "准备同步网页历史"
        case "unavailable": return "浏览器暂时无法同步"
        default: return "连接 Chrome 扩展"
        }
    }

    private var instructions: String {
        if let problem = model.problem { return problem }
        switch model.diagnostic?.code {
        case "no_tab": return "配套扩展上次检查时没有找到 ChatGPT 标签页。请在 Chrome 打开 chatgpt.com，登录后重试同步。"
        case "signed_out": return "配套扩展已联系到此应用。请在 Chrome 登录 ChatGPT，选好要统计的工作区，再重试同步。"
        case "waiting": return "配套扩展已联系到此应用。保持已登录的 ChatGPT 网页打开，即可开始读取历史消息。"
        case "unavailable": return "配套扩展上次读取网页历史时遇到问题。请在 Chrome 检查 ChatGPT 网页，然后重试。"
        default: return "此应用还没有收到 Chrome 扩展的连接信号。打开连接设置，在常用的 Chrome 个人资料中启用扩展，然后登录 chatgpt.com。"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 9 : 14) {
            if !model.didLoad {
                ProgressView("正在读取本机统计…").controlSize(.small)
            } else {
                Text(heading).font(compact ? .headline : .title2.weight(.semibold))
                Text(instructions)
                    .font(compact ? .callout : .body).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 10) {
                    if model.problem != nil {
                        Button("重新读取") { model.reload() }.buttonStyle(.borderedProminent)
                    } else if model.diagnostic == nil {
                        Button("连接 Chrome…", action: onSetup).buttonStyle(.borderedProminent)
                        if model.canRequestSync {
                            Button("尝试同步") { model.noteSyncRequested(); onSync() }
                        }
                    } else {
                        if model.canRequestSync {
                            Button(model.diagnostic?.code == "waiting" ? "开始同步" : "重试同步") {
                                model.noteSyncRequested()
                                onSync()
                            }.buttonStyle(.borderedProminent)
                        }
                        Button("浏览器连接…", action: onSetup)
                    }
                }
                if model.pendingRequest {
                    Text("已请求同步，正在等待扩展回应。")
                        .font(.caption).foregroundStyle(.secondary)
                } else if model.unansweredRequest != nil {
                    Text("上次请求在 90 秒内没有收到回应。请确认 Chrome 已打开并已启用配套扩展。")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct StatsDashboardView: View {
    @ObservedObject var model: StatsModel
    let onSync: () -> Void
    let onExportJSON: () -> Void
    let onExportCSV: () -> Void
    var onFullSync: (() -> Void)? = nil
    var onSetup: () -> Void = {}

    @ViewState private var pane: StatsPane = .overview
    @ViewState private var range = 30
    @ViewState private var selectedDate = Calendar.current.startOfDay(for: Date())
    @ViewState private var daySelection = true
    @ViewState private var modelExpanded = false

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            Divider()
            VStack(spacing: 0) {
                header
                Divider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if model.selected == nil {
                            Surface {
                                FirstSyncView(model: model, onSetup: onSetup, onSync: onSync)
                                    .padding(8)
                            }
                        } else {
                            if model.hasIncompleteHistory {
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(model.coverageWarning).font(.headline)
                                    Text("目前已同步 " + StatsFormat.number(model.report.all) + " 条用户消息。后续扫描还可能补入今天和更早日期的消息。")
                                        .font(.callout).foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .padding(15).frame(maxWidth: .infinity, alignment: .leading)
                                .background(RoundedRectangle(cornerRadius: 10).fill(StatsFormat.accent.opacity(0.10)))
                            }
                            switch pane {
                            case .overview: overview
                            case .detail: detail
                            case .sync: syncPage
                            }
                        }
                    }.padding(24).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(minWidth: 780, minHeight: 530)
        .background(StatsFormat.canvas)
        .tint(StatsFormat.accent)
        .environment(\.locale, Locale(identifier: "zh_CN"))
        .onAppear { model.reload() }
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text("ChatGPT").font(.system(size: 20, weight: .semibold)).padding(.horizontal, 11)
            Text("消息统计").font(.subheadline).foregroundStyle(.secondary).padding(.horizontal, 11)
                .padding(.bottom, 23)
            ForEach(model.selected == nil ? [StatsPane.overview] : StatsPane.allCases, id: \.self) { dest in
                Button {
                    pane = dest
                } label: {
                    Label(dest.rawValue, systemImage: dest.symbol)
                        .font(.system(size: 13, weight: pane == dest ? .semibold : .regular))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 11).padding(.vertical, 8)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
                    .background(RoundedRectangle(cornerRadius: 7).fill(pane == dest ? StatsFormat.accent.opacity(0.12) : .clear))
                    .foregroundStyle(pane == dest ? StatsFormat.accent : .primary)
                    .accessibilityAddTraits(pane == dest ? .isSelected : [])
            }
            Spacer()
            Button(action: onSetup) { Label("浏览器连接", systemImage: "gearshape") }
                .buttonStyle(.plain).padding(.bottom, 14).help("设置与浏览器连接")
            Text("本机时区").font(.caption).foregroundStyle(.secondary)
            Text(TimeZone.current.identifier).font(.caption.weight(.medium)).lineLimit(2)
        }
        .padding(.horizontal, 12).padding(.top, 24).padding(.bottom, 19)
        .frame(width: 148).background(.regularMaterial)
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            Text(pane.rawValue).font(.system(size: 22, weight: .semibold))
            Spacer()
            if !model.snapshots.isEmpty {
                Menu {
                    Button("最近同步的工作区") { model.choose(nil) }
                    Divider()
                    ForEach(model.snapshots, id: \.scope) { item in
                        Button {
                            model.choose(item.scope)
                        } label: {
                            if item.scope == model.selected?.scope {
                                Label("工作区 " + item.scope.prefix(8), systemImage: "checkmark")
                            } else {
                                Text("工作区 " + item.scope.prefix(8))
                            }
                        }
                    }
                } label: {
                    Text(model.snapshots.count > 1 ? "切换工作区" : "本地工作区")
                }.fixedSize()
            }
            if model.selected != nil {
                Menu {
                    Button("导出 CSV", action: onExportCSV)
                    Button("导出 JSON", action: onExportJSON)
                } label: { Text("导出") }.fixedSize()
                Button { model.noteSyncRequested(); onSync() } label: {
                    Label("立即同步", systemImage: "arrow.clockwise")
                }.keyboardShortcut("r", modifiers: .command).disabled(!model.canRequestSync)
            }
        }.padding(.horizontal, 24).frame(height: 65)
    }

    private var overview: some View {
        Group {
            Surface {
                HStack(spacing: 0) {
                    metric("今天已同步", model.report.today, true)
                    Divider().padding(.vertical, 6)
                    metric("昨天", model.report.yesterday)
                    metric("近 7 天", model.report.week)
                    metric("近 30 天", model.report.month)
                    metric("已同步总计", model.report.all)
                }.frame(height: 65)
            }
            Surface {
                HStack {
                    Text("每日已同步消息").font(.headline)
                    Spacer()
                    Picker("范围", selection: $range) {
                        Text("7 天").tag(7)
                        Text("30 天").tag(30)
                    }.labelsHidden().pickerStyle(.segmented).frame(width: 116)
                }
                StatsChart(days: Array(model.report.days.suffix(range)), selected: selectedDate) { day in
                    selectedDate = day
                    daySelection = true
                    pane = .detail
                }.padding(.top, 10)
                Text(model.hasIncompleteHistory ? "空白日期尚未读到消息。点选日期可查看已同步明细。" : "点选日期查看当天已同步明细").font(.caption).foregroundStyle(.secondary)
            }
            HStack(alignment: .top, spacing: 14) {
                Surface {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("产品模式").font(.headline)
                        ForEach(model.report.modes) { mode in
                            HStack { Text(mode.name); Spacer(); Text(StatsFormat.number(mode.count)).monospacedDigit() }
                        }
                        Text("按已同步消息统计").font(.caption).foregroundStyle(.secondary)
                    }
                }
                Surface {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("已同步消息的回复模型").font(.headline)
                        if model.report.models.isEmpty { Text("暂无记录").foregroundStyle(.secondary) }
                        ForEach(Array(model.report.models.prefix(modelExpanded ? .max : 5))) { item in
                            HStack {
                                Text(item.name).lineLimit(2).help(item.name)
                                Spacer()
                                Text(StatsFormat.number(item.count)).monospacedDigit()
                            }
                        }
                        if model.report.models.count > 5 {
                            Button(modelExpanded ? "收起" : "查看全部模型") { modelExpanded.toggle() }
                                .buttonStyle(.link)
                        }
                        Text("缺少或冲突的标签归入 Unknown").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            statusStrip
        }
    }

    private func metric(_ label: String, _ value: Int, _ emphasis: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.subheadline).foregroundStyle(.secondary)
            Text(StatsFormat.number(value))
                .font(.system(size: 30, weight: .semibold, design: .rounded)).monospacedDigit()
                .lineLimit(1).minimumScaleFactor(0.53)
                .foregroundStyle(emphasis ? StatsFormat.accent : .primary)
        }.padding(.leading, emphasis ? 0 : 12).frame(maxWidth: .infinity, alignment: .leading)
    }

    private var statusStrip: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Text(model.statusLabel).font(.subheadline.weight(.semibold))
            Text(model.statusDetail).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Spacer()
        }.padding(.vertical, 3)
    }

    private var dayRecords: [StatsMessage] {
        let date = Calendar.current.startOfDay(for: selectedDate)
        let records = daySelection ? (model.report.byDay[date] ?? []) : (model.selected?.messages.filter { $0.createdAt == nil } ?? [])
        return records.sorted {
            let left = $0.createdAt ?? 0, right = $1.createdAt ?? 0
            return left != right ? left > right : $0.id < $1.id
        }
    }

    private var detail: some View {
        let rows = dayRecords
        return Surface {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(daySelection ? StatsFormat.date(selectedDate, "yyyy年M月d日") : "日期未知").font(.headline)
                        Text("已同步 " + StatsFormat.number(rows.count) + " 条消息").font(.subheadline).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if model.report.undated > 0 {
                        Button(daySelection ? "日期未知" : "按日期查看") { daySelection.toggle() }
                    }
                    DatePicker("日期", selection: $selectedDate, in: ...Date(), displayedComponents: .date)
                        .labelsHidden().disabled(!daySelection)
                }
                if rows.isEmpty {
                    Text("此日期暂无已同步的消息。").foregroundStyle(.secondary).padding(.vertical, 26)
                } else {
                    Divider()
                    LazyVStack(alignment: .leading, spacing: 9) {
                        ForEach(rows) { row in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 12) {
                                    Text(row.createdAt.map { StatsFormat.date(Date(timeIntervalSince1970: $0 / 1000), "HH:mm:ss") } ?? "时间未知")
                                        .font(.system(.body, design: .monospaced))
                                    Text(row.mode).font(.subheadline.weight(.medium)).foregroundStyle(StatsFormat.accent)
                                    Text(row.model).font(.subheadline).lineLimit(2)
                                }
                                Text("对话 ID  " + row.conversationId + "     消息 ID  " + row.id)
                                    .font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                            }
                            Divider()
                        }
                    }
                }
            }
        }
    }

    private var syncPage: some View {
        Group {
            Surface {
                VStack(alignment: .leading, spacing: 14) {
                    statusStrip
                    Divider()
                    fact("上次成功", model.selected?.state.lastSuccessAt.map(StatsFormat.timestamp) ?? "尚无成功记录")
                    fact("上次历史扫描结束", model.selected?.state.lastFullAt.map(StatsFormat.timestamp) ?? "尚未完成")
                    if let recent = model.selected?.state.lastRecentCompletedAt {
                        fact("上次近期扫描结束", StatsFormat.timestamp(recent))
                    }
                    if let missing = model.selected?.state.lastRecentMissing, missing > 0 {
                        fact("近期未能读取的对话", StatsFormat.number(missing))
                    }
                    fact("本机接收时间", model.selected.map { StatsFormat.timestamp($0.publishedAt) } ?? "—")
                    fact("历史覆盖", coverage)
                    if let missing = model.selected?.state.lastMissing, missing > 0 {
                        fact("不可读取的对话", StatsFormat.number(missing))
                    }
                    if let retry = model.selected?.state.retryAt, retry > Date().timeIntervalSince1970 * 1000 {
                        fact("下次重试", StatsFormat.timestamp(retry))
                    }
                    if let error = model.selected?.state.lastError, !error.isEmpty && error != model.statusDetail {
                        fact("最近异常", error)
                    }
                    if let scope = model.selected?.scope {
                        fact("账户与工作区标识", String(scope.prefix(12)))
                    }
                }
            }
            Surface {
                VStack(alignment: .leading, spacing: 9) {
                    Text("数据来源").font(.headline)
                    Text("菜单栏读取保存在本机的统计记录。同步时，请保持 Chrome 和已登录的 ChatGPT 网页打开。临时聊天、已删除或无法访问的对话可能缺失。")
                        .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if let onFullSync {
                        Button("重新扫描完整历史") { model.noteSyncRequested(); onFullSync() }
                            .disabled(!model.canRequestSync).padding(.top, 5)
                    }
                }
            }
        }
    }

    private var coverage: String {
        guard let c = model.selected?.state.lastCoverage else { return "待核实" }
        var sources = [c.normal ? "未归档" : "未归档待完成"]
        switch c.archived {
        case "included": sources.append("归档")
        case "empty": sources.append("归档列表已核实为空")
        case "unsupported": sources.append("归档不可用")
        default: sources.append("归档待核实")
        }
        switch c.projects {
        case "included": sources.append("自己的项目对话")
        case "partial": sources.append("部分项目可读")
        case "unsupported": sources.append("项目列表不可用")
        default: sources.append("项目待核实")
        }
        return sources.joined(separator: " · ")
    }

    private func fact(_ name: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(name).foregroundStyle(.secondary)
            Spacer(minLength: 18)
            Text(value).multilineTextAlignment(.trailing).textSelection(.enabled)
        }
    }
}

struct StatsChart: View {
    let days: [DayCount]
    let selected: Date
    let onSelect: (Date) -> Void
    @ViewState private var hover: Date?

    var body: some View {
        let peak = max(days.map(\.count).max() ?? 0, 2)
        let ceiling = (peak + 1) / 2 * 2
        VStack(spacing: 4) {
            HStack(spacing: 7) {
                VStack(alignment: .trailing, spacing: 0) {
                    Text(StatsFormat.number(ceiling))
                    Spacer()
                    Text(StatsFormat.number(ceiling / 2))
                    Spacer()
                    Text("0")
                }.font(.caption2).foregroundStyle(.secondary)
                ZStack {
                    VStack(spacing: 0) {
                        Rectangle().fill(StatsFormat.line).frame(height: 1)
                        Spacer()
                        Rectangle().fill(StatsFormat.line).frame(height: 1)
                        Spacer()
                        Rectangle().fill(StatsFormat.line).frame(height: 1)
                    }
                    GeometryReader { geo in
                        HStack(alignment: .bottom, spacing: 0) {
                            ForEach(days) { day in
                                let width: CGFloat = max(2, min(32, (geo.size.width / CGFloat(max(days.count, 1))) * 0.66))
                                let height: CGFloat = day.count == 0 ? 0 : max(1, geo.size.height * (CGFloat(day.count) / CGFloat(ceiling)))
                                let focused = hover == day.date || selected == day.date
                                let color: Color = StatsFormat.accent.opacity(focused ? 1 : 0.54)
                                Button { onSelect(day.date) } label: {
                                    ZStack(alignment: .bottom) {
                                        Color.clear
                                        RoundedRectangle(cornerRadius: 2)
                                            .fill(color)
                                            .frame(width: width, height: height)
                                    }.contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .onHover { inside in
                                    if inside { hover = day.date } else if hover == day.date { hover = nil }
                                }
                                .help(StatsFormat.date(day.date, "M月d日") + " · 已同步 " + StatsFormat.number(day.count) + " 条")
                                .accessibilityLabel(StatsFormat.date(day.date, "M月d日") + "，已同步 " + StatsFormat.number(day.count) + " 条，查看明细")
                            }
                        }
                    }
                }
            }.frame(height: 135)
            HStack {
                if let first = days.first { Text(StatsFormat.date(first.date, "M/d")) }
                Spacer()
                if let hover, let h = days.first(where: { $0.date == hover }) {
                    Text(StatsFormat.date(hover, "M月d日") + " · 已同步 " + StatsFormat.number(h.count) + " 条")
                }
                Spacer()
                if let last = days.last { Text(StatsFormat.date(last.date, "M/d")) }
            }.font(.caption2).foregroundStyle(.secondary)
        }
    }
}
