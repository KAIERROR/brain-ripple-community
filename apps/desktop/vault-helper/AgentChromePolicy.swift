import Darwin
import Foundation

/// The settings that an organization can put on every Chrome of this Mac. Some of them can send pages around the Agent's
/// way out, and those that come from Google's cloud are not in these files. So the browser does not start when a proxy or
/// a sign-up for Google's cloud is set here, or when a file that is there cannot be read.
enum AgentChromePolicy {
    /// Chrome's and Chrome for Testing's.
    static let domains = ["com.google.Chrome", "com.google.chrome.for.testing"]
    /// ProxyMode, ProxyServer, ProxyPacUrl, ProxyBypassList, ProxySettings, ProxyServerMode, and whatever comes next with that name.
    static let refused = ["Proxy"]
    /// Settings that Chrome takes from Google's cloud.
    static let cloud = ["CloudManagementEnrollmentToken", "MachineLevelUserCloudPolicyEnrollmentToken"]

    static var places: [URL] {
        let managed = URL(fileURLWithPath: "/Library/Managed Preferences", isDirectory: true)
        return [managed, managed.appendingPathComponent(NSUserName(), isDirectory: true)].flatMap { folder in
            domains.map { folder.appendingPathComponent($0 + ".plist") }
        }
    }
    static let token = URL(fileURLWithPath: "/Library/Google/Chrome/CloudManagementEnrollmentToken")

    static func allows(places: [URL] = places, token: URL = token) -> Bool {
        guard isMissing(token) else { return false }
        return places.allSatisfy { place in
            if isMissing(place) { return true }
            guard let data = try? Data(contentsOf: place),
                  let settings = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return false }
            return !settings.keys.contains { key in refused.contains { key.hasPrefix($0) } || cloud.contains(key) }
        }
    }

    /// Not there at all; any other answer, also one that cannot be read, is not.
    private static func isMissing(_ place: URL) -> Bool {
        var info = stat()
        return lstat(place.path, &info) != 0 && errno == ENOENT
    }
}
