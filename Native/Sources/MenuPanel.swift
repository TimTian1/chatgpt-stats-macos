import SwiftUI

struct StatsMenuView: View {
    @ObservedObject var model: StatsModel
    let onOpen: () -> Void
    let onSync: () -> Void
    let onQuit: () -> Void
    var onSetup: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text("ChatGPT 消息统计").font(.system(size: 16, weight: .semibold))
                Spacer()
                Button(action: onSetup) {
                    Image(systemName: "gearshape").font(.system(size: 14, weight: .medium))
                }.buttonStyle(.borderless).foregroundStyle(.secondary)
                    .help("设置与浏览器连接").accessibilityLabel("设置与浏览器连接")
            }.padding(.horizontal, 18).padding(.top, 16)

            if model.selected == nil {
                FirstSyncView(model: model, onSetup: onSetup, onSync: onSync, compact: true)
                    .padding(.horizontal, 18).padding(.vertical, 15)
            } else {
                summary
            }
            Divider()
            HStack(spacing: 8) {
                if model.selected != nil {
                    Button(action: onOpen) { Label("查看统计", systemImage: "chart.bar") }
                        .buttonStyle(.borderedProminent)
                    Button { model.noteSyncRequested(); onSync() } label: {
                        Label("同步", systemImage: "arrow.clockwise")
                    }.disabled(!model.canRequestSync)
                } else {
                    Button("打开统计窗口", action: onOpen)
                }
                Spacer()
                Menu {
                    Button("设置与浏览器连接…", action: onSetup)
                    Divider()
                    Button("退出消息统计", action: onQuit)
                } label: {
                    Image(systemName: "ellipsis.circle").font(.system(size: 15))
                }.menuStyle(.borderlessButton).fixedSize().help("更多选项").accessibilityLabel("更多选项")
            }.padding(.horizontal, 15).padding(.vertical, 10)
        }
        .frame(width: 326)
        .background(.regularMaterial)
        .tint(StatsFormat.accent)
        .environment(\.locale, Locale(identifier: "zh_CN"))
        .onAppear { model.reload() }
    }

    private var summary: some View {
        Group {
            if model.hasIncompleteHistory {
                Text(model.coverageWarning)
                    .font(.subheadline.weight(.semibold)).foregroundStyle(StatsFormat.accent)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 18).padding(.top, 12)
            }
            HStack(alignment: .bottom, spacing: 12) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("今天已同步").font(.subheadline).foregroundStyle(.secondary)
                    Text(StatsFormat.number(model.report.today))
                        .font(.system(size: 44, weight: .semibold, design: .rounded)).monospacedDigit()
                        .lineLimit(1).minimumScaleFactor(0.5)
                        .foregroundStyle(StatsFormat.accent)
                }.frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .trailing, spacing: 3) {
                    WeekBars(days: Array(model.report.days.suffix(7)))
                        .frame(width: 102, height: 36)
                    Text("近 7 天已同步").font(.caption2).foregroundStyle(.secondary)
                }.padding(.bottom, 5)
            }.padding(.horizontal, 18).padding(.top, 17)

            HStack(alignment: .top, spacing: 7) {
                compactMetric("昨天", model.report.yesterday)
                compactMetric("近 7 天", model.report.week)
                compactMetric("近 30 天", model.report.month)
                compactMetric("已同步总计", model.report.all)
            }.padding(.vertical, 11).padding(.horizontal, 13)
                .background(RoundedRectangle(cornerRadius: 10).fill(.quaternary.opacity(0.55)))
                .padding(.horizontal, 14).padding(.top, 9)

            VStack(alignment: .leading, spacing: 3) {
                Text(model.statusLabel).font(.caption.weight(.semibold))
                Text(model.statusDetail)
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    .lineLimit(3)
                if let scope = model.selected?.scope {
                    Text("本地工作区  " + scope.prefix(8)).font(.caption2).foregroundStyle(.tertiary)
                }
            }.padding(.horizontal, 18).padding(.vertical, 13)
        }
    }

    private func compactMetric(_ title: String, _ count: Int) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(StatsFormat.number(count))
                .font(.system(size: 17, weight: .semibold, design: .rounded))
                .monospacedDigit().lineLimit(1).minimumScaleFactor(0.53)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct WeekBars: View {
    let days: [DayCount]

    var body: some View {
        let maximum = max(1, days.map(\.count).max() ?? 1)
        GeometryReader { geometry in
            HStack(alignment: .bottom, spacing: 4) {
                ForEach(days) { day in
                    RoundedRectangle(cornerRadius: 2)
                        .fill(StatsFormat.accent.opacity(day.id == days.last?.id ? 1 : 0.4))
                        .frame(height: day.count == 0 ? 0 : max(1, geometry.size.height * CGFloat(day.count) / CGFloat(maximum)))
                        .frame(maxHeight: .infinity, alignment: .bottom)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("每日已同步消息数")
        .accessibilityValue(days.map { StatsFormat.date($0.date, "M月d日") + " " + StatsFormat.number($0.count) + " 条" }.joined(separator: "，"))
    }
}
