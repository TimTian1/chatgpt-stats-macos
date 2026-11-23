import Darwin
import Foundation

@main
struct HostTestMain {
    static func main() {
        guard let directory = ProcessInfo.processInfo.environment["STATS_TEST_NATIVE_ROOT"],
              URL(fileURLWithPath: directory).lastPathComponent == "native-test-statistics" else { exit(2) }
        exit(NativeHost.run(allowedExtensionID: "cobodbkcggbeeckejomloamffkpodcnd",
                            at: URL(fileURLWithPath: directory, isDirectory: true)))
    }
}
