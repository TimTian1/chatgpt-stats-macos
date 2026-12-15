import AppKit
import Darwin
import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class AppController: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let model = StatsModel()
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var dashboard: NSWindow?
    private var setup: NSWindow?
    private var refreshTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApplication.shared.setActivationPolicy(.accessory)
        configureMenu()
        do {
            try BridgeInstall.prepare()
        } catch {
            // The browser connection window provides a visible retry and explanation.
        }
        refresh()
        let timer = Timer(timeInterval: 4, target: self, selector: #selector(refresh), userInfo: nil, repeats: true)
        RunLoop.main.add(timer, forMode: .common)
        refreshTimer = timer
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(refresh),
            name: NSWorkspace.didWakeNotification, object: nil
        )
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showDashboard()
        return false
    }

    private func configureMenu() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let symbol = NSImage(systemSymbolName: "chart.bar.xaxis", accessibilityDescription: "ChatGPT 消息统计")
        let config = NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
        item.button?.image = symbol?.withSymbolConfiguration(config)
        item.button?.image?.isTemplate = true
        item.button?.imagePosition = .imageLeading
        item.button?.target = self
        item.button?.action = #selector(toggleMenu)
        item.button?.toolTip = "ChatGPT 消息统计"
        statusItem = item

        let panel = NSPopover()
        panel.behavior = .transient
        panel.animates = true
        panel.contentViewController = NSHostingController(rootView: StatsMenuView(
            model: model,
            onOpen: { [weak self] in self?.showDashboard() },
            onSync: { [weak self] in self?.enqueue("sync") },
            onQuit: { NSApplication.shared.terminate(nil) },
            onSetup: { [weak self] in self?.showSetup() }
        ))
        popover = panel
    }

    @objc private func refresh() {
        model.reload()
        guard let button = statusItem?.button else { return }
        if let count = model.todayCount {
            button.title = count.formatted() + (model.hasIncompleteHistory ? "…" : "")
            button.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
            let caption = "今天已同步 \(count) 条" + (model.hasIncompleteHistory ? "，历史覆盖尚未完整核实" : "")
            button.toolTip = caption
            button.setAccessibilityLabel("ChatGPT 消息统计，" + caption)
        } else {
            button.title = ""
            button.setAccessibilityLabel("ChatGPT 消息统计")
        }
    }

    @objc private func toggleMenu() {
        if popover.isShown {
            popover.performClose(nil)
        } else if let button = statusItem.button {
            refresh()
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        }
    }

    private func makeWindow<V: View>(_ view: V, title: String, size: NSSize, resizable: Bool) -> NSWindow {
        let style: NSWindow.StyleMask = resizable ? [.titled, .closable, .miniaturizable, .resizable] : [.titled, .closable]
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: style,
                              backing: .buffered, defer: false)
        window.contentViewController = NSHostingController(rootView: view)
        window.title = title
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.center()
        return window
    }

    private func activateApp() {
        if #available(macOS 14.0, *) { NSApplication.shared.activate() }
        else { NSApplication.shared.activate(ignoringOtherApps: true) }
    }

    private func display(_ window: NSWindow) {
        popover.performClose(nil)
        activateApp()
        window.makeKeyAndOrderFront(nil)
    }

    private func showDashboard() {
        refresh()
        if dashboard == nil {
            let view = StatsDashboardView(
                model: model,
                onSync: { [weak self] in self?.enqueue("sync") },
                onExportJSON: { [weak self] in self?.export(.json) },
                onExportCSV: { [weak self] in self?.export(.csv) },
                onFullSync: { [weak self] in self?.enqueue("full") },
                onSetup: { [weak self] in self?.showSetup() }
            )
            let created = makeWindow(view, title: "ChatGPT 消息统计", size: NSSize(width: 1080, height: 760), resizable: true)
            created.contentMinSize = NSSize(width: 700, height: 510)
            created.setFrameAutosaveName("ChatGPT Stats Dashboard")
            dashboard = created
        }
        if let dashboard { display(dashboard) }
    }

    private func showSetup() {
        if setup == nil {
            let view = BridgeSetupView(onReveal: { [weak self] in self?.revealExtension() },
                                       onChrome: { [weak self] in self?.openChromeSettings() },
                                       onRepair: { [weak self] in self?.repair() ?? "" })
            setup = makeWindow(view, title: "浏览器连接", size: NSSize(width: 540, height: 465), resizable: false)
        }
        if let setup { display(setup) }
    }

    private func revealExtension() {
        do {
            let url = try BridgeInstall.prepare()
            NSWorkspace.shared.activateFileViewerSelecting([url])
        } catch {
            alert("无法准备配套扩展", detail: "请把应用放入「应用程序」，重新打开后再尝试。")
        }
    }

    private func openChromeSettings() {
        guard let chrome = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome"),
              let extensions = URL(string: "chrome://extensions/") else {
            alert("未找到 Google Chrome", detail: "安装 Chrome 后，可从浏览器的扩展管理页加载配套扩展。")
            return
        }
        NSWorkspace.shared.open([extensions], withApplicationAt: chrome, configuration: .init()) { _, error in
            if error != nil { Task { @MainActor in self.alert("无法打开 Chrome", detail: "请在 Chrome 地址栏打开 chrome://extensions。") } }
        }
    }

    private func repair() -> String {
        do {
            try BridgeInstall.prepare()
            return "本地连接已就绪。若刚更新配套扩展，请在 Chrome 扩展管理页点重新加载。"
        } catch { return "无法写入 Chrome 连接配置。请确认已从「应用程序」打开此应用。" }
    }

    private func enqueue(_ kind: String) {
        do {
            try BridgeInstall.prepare()
            _ = try StatsFiles.enqueueCommand(kind: kind)
        } catch {
            alert("无法请求同步", detail: "请打开「浏览器连接」重新连接后再试。")
        }
    }

    private func export(_ format: StatsExport.Format) {
        guard let snapshot = model.selected else { return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "ChatGPT 消息统计.\(format.rawValue)"
        panel.allowedContentTypes = [format == .json ? .json : .commaSeparatedText]
        let apply: (NSApplication.ModalResponse) -> Void = { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            do { try StatsExport.data(format, items: snapshot.messages).write(to: url, options: .atomic) }
            catch { self?.alert("导出失败", detail: "请检查目标文件夹的写入权限。") }
        }
        if let dashboard, dashboard.isVisible { panel.beginSheetModal(for: dashboard, completionHandler: apply) }
        else { panel.begin(completionHandler: apply) }
    }

    private func alert(_ title: String, detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        if let window = NSApplication.shared.keyWindow {
            alert.beginSheetModal(for: window)
        } else {
            activateApp()
            alert.runModal()
        }
    }
}

@main
struct StatsApplication {
    @MainActor static func main() {
        if CommandLine.arguments.dropFirst().contains(where: { $0.hasPrefix("chrome-extension://") }) {
            exit(NativeHost.run(allowedExtensionID: BridgeInstall.extensionID))
        }

        if CommandLine.arguments.dropFirst().contains("--prepare-browser-bridge") {
            do {
                print(try BridgeInstall.prepare().path)
                exit(0)
            } catch {
                fputs("Could not prepare the browser connection.\n", stderr)
                exit(1)
            }
        }

        if let command = CommandLine.arguments.dropFirst().first {
            switch command {
            case "--sync", "--full-sync":
                do {
                    _ = try BridgeInstall.prepare()
                    _ = try StatsFiles.enqueueCommand(kind: command == "--full-sync" ? "full" : "sync")
                    print("Sync requested.")
                    exit(0)
                } catch {
                    fputs("Could not queue the sync request.\n", stderr)
                    exit(1)
                }
            case "--status":
                do {
                    let snapshot = try StatsFiles.loadSnapshots().first
                    let diagnostic = try StatsFiles.loadDiagnostic()
                    var result: [String: Any] = [
                        "hasSnapshot": snapshot != nil,
                        "historyCount": snapshot?.messages.count ?? 0,
                        "phase": snapshot?.state.phase ?? "waiting"
                    ]
                    result["diagnostic"] = diagnostic?.code
                    if let snapshot {
                        result["today"] = StatsReport(snapshot.messages).today
                        result["lastSuccessAt"] = snapshot.state.lastSuccessAt
                        result["lastFullAt"] = snapshot.state.lastFullAt
                        result["projectCoverage"] = snapshot.state.lastCoverage?.projects
                        if let progress = snapshot.state.progress {
                            result["currentList"] = progress.list
                            result["coveredConversations"] = progress.processed
                            result["listedConversations"] = progress.total
                        }
                    }
                    let report = try JSONSerialization.data(withJSONObject: result, options: .sortedKeys)
                    print(String(decoding: report, as: UTF8.self))
                    exit(0)
                } catch {
                    fputs("Could not read local sync status.\n", stderr)
                    exit(1)
                }
            default:
                break
            }
        }
        let app = NSApplication.shared
        let controller = AppController()
        app.delegate = controller
        app.run()
    }
}
