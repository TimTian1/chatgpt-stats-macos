import AppKit
import Foundation

enum BridgeInstall {
    static let name = "com.timtian1.chatgptstats"
    static let extensionID = "cobodbkcggbeeckejomloamffkpodcnd"
    static let origin = "chrome-extension://\(extensionID)/"
    static var chromeDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Google/Chrome", isDirectory: true)
    }
    static var companion: URL {
        StatsFiles.root.appendingPathComponent("Chrome Companion", isDirectory: true)
    }

    private struct HostManifest: Codable, Equatable {
        let name: String
        let description: String
        let path: String
        let type: String
        let allowed_origins: [String]
    }

    @discardableResult
    static func prepare(
        from bundle: Bundle = .main,
        chromeRoot: URL = chromeDirectory,
        companionDirectory: URL = companion
    ) throws -> URL {
        let fileManager = FileManager.default
        guard let source = bundle.resourceURL?.appendingPathComponent("Extension", isDirectory: true),
              let executable = bundle.executableURL?.resolvingSymlinksInPath(),
              fileManager.isExecutableFile(atPath: executable.path) else {
            throw CocoaError(.fileNoSuchFile)
        }
        let manifest = try Data(contentsOf: source.appendingPathComponent("manifest.json"))
        try StatsFiles.ensureDirectory(companionDirectory.deletingLastPathComponent())
        let current = try? Data(contentsOf: companionDirectory.appendingPathComponent("manifest.json"))
        if current != manifest {
            let parent = companionDirectory.deletingLastPathComponent()
            let staged = parent.appendingPathComponent(".extension-\(UUID().uuidString)", isDirectory: true)
            defer { try? fileManager.removeItem(at: staged) }
            try fileManager.copyItem(at: source, to: staged)
            try StatsFiles.ensureDirectory(staged)
            if fileManager.fileExists(atPath: companionDirectory.path) {
                _ = try fileManager.replaceItemAt(companionDirectory, withItemAt: staged,
                                                  backupItemName: nil, options: [.usingNewMetadataOnly])
            } else {
                try fileManager.moveItem(at: staged, to: companionDirectory)
            }
        }

        let hosts = chromeRoot.appendingPathComponent("NativeMessagingHosts", isDirectory: true)
        // Chrome owns the containing directory and its permissions.
        try fileManager.createDirectory(at: hosts, withIntermediateDirectories: true)
        let target = hosts.appendingPathComponent(name + ".json")
        let definition = HostManifest(name: name, description: "ChatGPT Message Stats",
                                      path: executable.path, type: "stdio", allowed_origins: [origin])
        if try StatsFiles.readIfPresent(HostManifest.self, from: target) != definition {
            try StatsFiles.publish(definition, to: target)
        }
        return companionDirectory
    }
}
